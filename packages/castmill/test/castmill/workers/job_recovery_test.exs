defmodule Castmill.Workers.JobRecoveryTest do
  use Castmill.DataCase, async: false

  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import ExUnit.CaptureLog

  alias Castmill.Resources
  alias Castmill.Resources.Media
  alias Castmill.Workers.{Helpers, JobRecovery}

  setup do
    organization = organization_fixture(%{network_id: network_fixture().id})

    on_exit(fn ->
      File.rm_rf(Path.join([Helpers.static_dir(), "medias", organization.id]))
    end)

    %{organization: organization}
  end

  defp uploading_media(organization, opts) do
    {:ok, media} =
      Resources.create_media(
        %{
          name: "image",
          mimetype: "image/png",
          organization_id: organization.id,
          status: :uploading
        },
        [reserve_storage: 1024] ++ opts
      )

    media
  end

  test "transcodes a stuck upload again from its recorded staged input", %{
    organization: organization
  } do
    path = Path.join(System.tmp_dir!(), "job_recovery_#{Ecto.UUID.generate()}.png")
    Image.new!(32, 32, color: :blue) |> Image.write!(path)
    on_exit(fn -> File.rm(path) end)

    media = uploading_media(organization, upload_uri: "file://" <> path)
    assert Repo.get!(Media, media.id).upload_uri == "file://" <> path

    assert %{found: 1, enqueued: 1, errors: 0} = JobRecovery.recover_stuck_media()
    assert Repo.get!(Media, media.id).status == :ready
  end

  test "reports a stuck upload without a recorded input as an error", %{
    organization: organization
  } do
    media = uploading_media(organization, [])

    capture_log(fn ->
      assert %{found: 1, enqueued: 0, errors: 1} = JobRecovery.recover_stuck_media()
    end)

    assert Repo.get!(Media, media.id).status == :uploading
  end

  test "deletes the staged input of an upload it fails for an expired reservation", %{
    organization: organization
  } do
    path = Path.join(System.tmp_dir!(), "job_recovery_#{Ecto.UUID.generate()}.png")
    File.write!(path, "staged")
    on_exit(fn -> File.rm(path) end)

    media = uploading_media(organization, upload_uri: "file://" <> path)
    past = DateTime.utc_now() |> DateTime.add(-60, :second) |> DateTime.truncate(:second)
    Repo.update_all(from(m in Media, where: m.id == ^media.id), set: [reserved_until: past])

    capture_log(fn ->
      assert %{found: 0, expired: 1} = JobRecovery.recover_stuck_media()
    end)

    assert Repo.get!(Media, media.id).status == :failed
    refute File.exists?(path)
  end

  test "broadcasts the failure of an upload it fails for an expired reservation", %{
    organization: organization
  } do
    media = uploading_media(organization, upload_uri: "file:///staged.png")
    past = DateTime.utc_now() |> DateTime.add(-60, :second) |> DateTime.truncate(:second)
    Repo.update_all(from(m in Media, where: m.id == ^media.id), set: [reserved_until: past])
    Phoenix.PubSub.subscribe(Castmill.PubSub, "resource:media:#{media.id}")

    capture_log(fn -> assert %{expired: 1} = JobRecovery.recover_stuck_media() end)

    # Only the status fields: never the staged input.
    assert_received payload

    assert payload == %{
             status: :failed,
             status_message: Repo.get!(Media, media.id).status_message,
             files: nil,
             size: nil
           }
  end

  test "the daily maintenance job fails uploads whose reservation lapsed", %{
    organization: organization
  } do
    media = uploading_media(organization, [])
    past = DateTime.utc_now() |> DateTime.add(-60, :second) |> DateTime.truncate(:second)

    Repo.update_all(from(m in Media, where: m.id == ^media.id),
      set: [status: :transcoding, status_message: "50", reserved_until: past]
    )

    capture_log(fn ->
      assert :ok =
               Castmill.Workers.FeedMediaCleanup.process(
                 BullMQ.Job.new("maintenance", "feed_media_cleanup", %{})
               )
    end)

    assert Repo.get!(Media, media.id).status == :failed
  end

  # Runs on real connections: the recovery must wait on, and then respect, a
  # reservation renewed by a transaction that commits while it runs.
  test "does not fail an upload whose reservation is renewed while recovery waits" do
    alias Ecto.Adapters.SQL.Sandbox

    past = DateTime.utc_now() |> DateTime.add(-60, :second) |> DateTime.truncate(:second)

    organization = Sandbox.unboxed_run(Repo, fn -> organization_fixture() end)

    on_exit(fn ->
      Sandbox.unboxed_run(Repo, fn ->
        Repo.delete_all(from(m in Media, where: m.organization_id == ^organization.id))
        Repo.delete!(organization)
        Repo.delete!(%Castmill.Networks.Network{id: organization.network_id})
      end)
    end)

    media =
      Sandbox.unboxed_run(Repo, fn ->
        media = uploading_media(organization, [])
        Repo.update_all(from(m in Media, where: m.id == ^media.id), set: [reserved_until: past])
        media
      end)

    test_pid = self()

    renewer =
      Task.async(fn ->
        Sandbox.unboxed_run(Repo, fn ->
          Repo.transaction(fn ->
            Repo.update_all(from(m in Media, where: m.id == ^media.id),
              set: [reserved_until: Castmill.Quotas.upload_reservation_expiry()]
            )

            send(test_pid, :renewed)
            receive do: (:commit -> :ok)
          end)
        end)
      end)

    assert_receive :renewed, 5_000

    recovery =
      Task.async(fn ->
        Sandbox.unboxed_run(Repo, fn ->
          capture_log(fn -> send(test_pid, {:result, JobRecovery.recover_stuck_media()}) end)
        end)
      end)

    wait_until_blocked_on_lock()
    send(renewer.pid, :commit)
    Task.await(renewer)
    Task.await(recovery)

    assert_receive {:result, %{expired: 0}}, 5_000
    assert Sandbox.unboxed_run(Repo, fn -> Repo.get!(Media, media.id).status end) == :uploading
  end

  defp wait_until_blocked_on_lock(attempts \\ 100) do
    %{rows: [[waiting]]} =
      Repo.query!(
        "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0"
      )

    cond do
      waiting > 0 -> :ok
      attempts == 0 -> flunk("recovery never waited on the renewed row")
      true -> Process.sleep(20) && wait_until_blocked_on_lock(attempts - 1)
    end
  end
end

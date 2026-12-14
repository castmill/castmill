defmodule Castmill.StorageCleanupsLockingTest do
  @moduledoc """
  A transcoder renews its media's upload reservation under the storage quota
  lock, so cleaning up the media's outputs serializes with an in-flight
  renewal instead of reading the reservation it is about to replace. Runs
  outside the SQL sandbox so the sessions see each other's data and locks; it
  deletes what it creates.
  """
  use ExUnit.Case, async: false

  import Ecto.Query
  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures

  alias Castmill.{Quotas, Repo, StorageCleanups}
  alias Castmill.Resources.Media
  alias Castmill.StorageCleanups.StorageCleanup
  alias Ecto.Adapters.SQL.Sandbox

  setup do
    :ok = Sandbox.checkout(Repo, sandbox: false)

    network = network_fixture()

    organization =
      organization_fixture(%{
        network: network,
        name: "Cleanup locking #{System.unique_integer([:positive])}"
      })

    on_exit(fn ->
      :ok = Sandbox.checkout(Repo, sandbox: false)

      Repo.delete_all(
        from(c in StorageCleanup,
          where: fragment("?->>'organization_id' = ?", c.data, ^organization.id)
        )
      )

      Repo.delete_all(from(m in Media, where: m.organization_id == ^organization.id))

      Repo.delete_all(
        from(o in Castmill.Organizations.Organization, where: o.id == ^organization.id)
      )

      Repo.update_all(from(n in Castmill.Networks.Network, where: n.id == ^network.id),
        set: [default_plan_id: nil]
      )

      Repo.delete_all(from(p in Castmill.Quotas.Plan, where: p.network_id == ^network.id))
      Repo.delete_all(from(n in Castmill.Networks.Network, where: n.id == ^network.id))
    end)

    %{organization: organization}
  end

  defp await_lock_waiters(count, attempts \\ 100) do
    %{rows: [[waiting]]} = Repo.query!("SELECT count(*) FROM pg_locks WHERE NOT granted")

    cond do
      waiting >= count -> :ok
      attempts == 0 -> flunk("Expected #{count} sessions waiting for a lock, got #{waiting}")
      true -> Process.sleep(20) && await_lock_waiters(count, attempts - 1)
    end
  end

  test "an output is kept while a renewal of its media's reservation is committing", %{
    organization: organization
  } do
    test_pid = self()
    past = DateTime.utc_now() |> DateTime.add(-60) |> DateTime.truncate(:second)

    media =
      Repo.insert!(%Media{
        name: "Transcoding",
        mimetype: "video/mp4",
        status: :transcoding,
        reserved_until: past,
        organization_id: organization.id
      })

    dir = Path.join([Application.app_dir(:castmill), "priv", "static", "medias", organization.id])
    path = Path.join(dir, "output.mp4")
    File.mkdir_p!(dir)
    File.write!(path, "output")
    on_exit(fn -> File.rm_rf(dir) end)

    [cleanup_id] =
      StorageCleanups.record([
        {"file",
         %{
           "uri" => "http://localhost/medias/#{organization.id}/output.mp4",
           "organization_id" => organization.id,
           "media_id" => media.id
         }}
      ])

    # A progress update that renewed the reservation before it expired and
    # has not committed yet (`Resources.update_media_transcode/2`).
    renewal =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)

        Repo.transaction(fn ->
          :ok = Quotas.lock_storage(organization.id)

          Repo.update_all(from(m in Media, where: m.id == ^media.id),
            set: [reserved_until: Quotas.upload_reservation_expiry()]
          )

          send(test_pid, :renewed)
          receive do: (:finish -> :ok)
        end)
      end)

    assert_receive :renewed, 5_000

    cleanup =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        StorageCleanups.run([cleanup_id])
      end)

    await_lock_waiters(1)
    send(renewal.pid, :finish)

    assert {:ok, :ok} = Task.await(renewal, 10_000)
    assert %{done: 0, failed: 0} = Task.await(cleanup, 10_000)
    assert File.exists?(path)
    assert Repo.get(StorageCleanup, cleanup_id)
  end
end

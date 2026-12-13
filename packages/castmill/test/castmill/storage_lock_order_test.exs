defmodule Castmill.StorageLockOrderTest do
  @moduledoc """
  Storage writers (`Castmill.Quotas.lock_storage/1`) lock their organization
  before the rows they write, as its deletion does, so the two serialize
  instead of deadlocking. Runs outside the SQL sandbox so the sessions see
  each other's data; it deletes what it creates.
  """
  use ExUnit.Case, async: false

  import Ecto.Query
  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures

  alias Castmill.{Quotas, Repo}
  alias Ecto.Adapters.SQL.Sandbox

  setup do
    :ok = Sandbox.checkout(Repo, sandbox: false)

    network = network_fixture()
    organization = organization_fixture(%{network: network})

    on_exit(fn ->
      :ok = Sandbox.checkout(Repo, sandbox: false)

      Repo.delete_all(
        from(o in Castmill.Organizations.Organization, where: o.id == ^organization.id)
      )

      # The network's default plan refers to it.
      Repo.update_all(from(n in Castmill.Networks.Network, where: n.id == ^network.id),
        set: [default_plan_id: nil]
      )

      Repo.delete_all(from(p in Castmill.Quotas.Plan, where: p.network_id == ^network.id))
      Repo.delete_all(from(n in Castmill.Networks.Network, where: n.id == ^network.id))
    end)

    %{organization: organization}
  end

  test "the storage lock holds the organization until the writer commits", %{
    organization: organization
  } do
    test_pid = self()

    writer =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)

        Repo.transaction(fn ->
          Quotas.lock_storage(organization.id)
          send(test_pid, :storage_locked)
          receive do: (:finish -> :ok)
        end)
      end)

    assert_receive :storage_locked

    # The deletion's lock on the organization must wait for the writer.
    assert {:error, %Postgrex.Error{postgres: %{code: :lock_not_available}}} =
             Repo.transaction(fn ->
               Repo.query(
                 "SELECT id FROM organizations WHERE id = $1 FOR UPDATE NOWAIT",
                 [Ecto.UUID.dump!(organization.id)]
               )
               |> case do
                 {:ok, _} -> :locked
                 {:error, error} -> Repo.rollback(error)
               end
             end)

    send(writer.pid, :finish)
    assert {:ok, :ok} = Task.await(writer)
  end

  test "a transcode completion waits for the organization before locking its media", %{
    organization: organization
  } do
    {:ok, media} =
      Castmill.Resources.create_media(
        %{
          name: "Upload",
          organization_id: organization.id,
          mimetype: "image/png",
          status: :uploading
        },
        reserve_storage: 1_000
      )

    # Another session locks the organization, as its deletion does first.
    {:ok, holder} =
      Repo.config()
      |> Keyword.take([:hostname, :port, :username, :password, :database])
      |> Postgrex.start_link()

    Postgrex.query!(holder, "BEGIN", [])

    Postgrex.query!(holder, "SELECT id FROM organizations WHERE id = $1 FOR UPDATE", [
      Ecto.UUID.dump!(organization.id)
    ])

    completion =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        Castmill.Resources.complete_media_transcode(media.id, organization.id, %{})
      end)

    await_lock_waiters(1)

    # The completion has not locked the media yet, so the deletion can go on
    # to remove it (cascade) without deadlocking.
    Postgrex.query!(holder, "SELECT id FROM medias WHERE id = $1 FOR UPDATE NOWAIT", [media.id])

    Postgrex.query!(holder, "DELETE FROM organizations WHERE id = $1", [
      Ecto.UUID.dump!(organization.id)
    ])

    Postgrex.query!(holder, "COMMIT", [])

    # A media gone with its organization is a rejected completion.
    assert Task.await(completion, 10_000) == {:error, :not_transcoding}
  end

  defp await_lock_waiters(count, attempts \\ 100) do
    %{rows: [[waiting]]} = Repo.query!("SELECT count(*) FROM pg_locks WHERE NOT granted")

    cond do
      waiting >= count -> :ok
      attempts == 0 -> flunk("Expected #{count} sessions waiting for a lock, got #{waiting}")
      true -> Process.sleep(20) && await_lock_waiters(count, attempts - 1)
    end
  end
end

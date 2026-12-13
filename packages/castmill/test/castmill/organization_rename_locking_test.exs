defmodule Castmill.OrganizationRenameLockingTest do
  @moduledoc """
  Two organizations renamed to each other's names at the same time must not
  deadlock: one gets the name-taken error instead. Runs outside the SQL
  sandbox so the sessions see each other's data; it deletes what it creates.
  """
  use ExUnit.Case, async: false

  import Ecto.Query
  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures

  alias Castmill.{Organizations, Repo}
  alias Castmill.Organizations.Organization
  alias Ecto.Adapters.SQL.Sandbox

  setup do
    :ok = Sandbox.checkout(Repo, sandbox: false)

    network = network_fixture()
    suffix = System.unique_integer([:positive])
    org_a = organization_fixture(%{network: network, name: "Rename A #{suffix}"})
    org_b = organization_fixture(%{network: network, name: "Rename B #{suffix}"})

    on_exit(fn ->
      :ok = Sandbox.checkout(Repo, sandbox: false)
      Repo.delete_all(from(o in Organization, where: o.network_id == ^network.id))

      # The network's default plan refers to it.
      Repo.update_all(from(n in Castmill.Networks.Network, where: n.id == ^network.id),
        set: [default_plan_id: nil]
      )

      Repo.delete_all(from(p in Castmill.Quotas.Plan, where: p.network_id == ^network.id))
      Repo.delete_all(from(n in Castmill.Networks.Network, where: n.id == ^network.id))
    end)

    %{org_a: org_a, org_b: org_b}
  end

  defp await_lock_waiters(count, attempts \\ 100) do
    %{rows: [[waiting]]} = Repo.query!("SELECT count(*) FROM pg_locks WHERE NOT granted")

    cond do
      waiting >= count -> :ok
      attempts == 0 -> flunk("Expected #{count} sessions waiting for a lock, got #{waiting}")
      true -> Process.sleep(20) && await_lock_waiters(count, attempts - 1)
    end
  end

  test "renaming two organizations to each other's names does not deadlock", %{
    org_a: org_a,
    org_b: org_b
  } do
    # Another session holds both organizations so the renames start waiting
    # together and are released at the same moment.
    {:ok, holder} =
      Repo.config()
      |> Keyword.take([:hostname, :port, :username, :password, :database])
      |> Postgrex.start_link()

    Postgrex.query!(holder, "BEGIN", [])

    Postgrex.query!(holder, "SELECT id FROM organizations WHERE id = ANY($1) FOR UPDATE", [
      [Ecto.UUID.dump!(org_a.id), Ecto.UUID.dump!(org_b.id)]
    ])

    rename = fn organization, name ->
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        Organizations.update_organization(organization, %{name: name})
      end)
    end

    renames = [rename.(org_a, org_b.name), rename.(org_b, org_a.name)]

    await_lock_waiters(2)
    Postgrex.query!(holder, "COMMIT", [])
    GenServer.stop(holder)

    results = Task.await_many(renames, 10_000)

    # Both fail because each name is still taken by the other organization,
    # but as validation errors, not as an aborted (deadlocked) transaction.
    assert [{:error, %Ecto.Changeset{} = first}, {:error, %Ecto.Changeset{} = second}] = results
    assert {"has already been taken", _} = first.errors[:name]
    assert {"has already been taken", _} = second.errors[:name]

    assert Repo.get!(Organization, org_a.id).name == org_a.name
    assert Repo.get!(Organization, org_b.id).name == org_b.name
  end
end

defmodule Castmill.OrganizationHierarchyLockingTest do
  @moduledoc """
  Organizations moved under each other at the same time must not deadlock
  and must not form a loop: one move wins, the other is refused. Runs
  outside the SQL sandbox so the sessions see each other's data; it deletes
  what it creates.
  """
  use ExUnit.Case, async: false

  import Ecto.Query
  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.LockingHelpers

  alias Castmill.{Organizations, Repo}
  alias Castmill.Organizations.Organization
  alias Ecto.Adapters.SQL.Sandbox

  setup do
    :ok = Sandbox.checkout(Repo, sandbox: false)

    network = network_fixture()
    suffix = System.unique_integer([:positive])
    org_a = organization_fixture(%{network: network, name: "Hierarchy A #{suffix}"})
    org_b = organization_fixture(%{network: network, name: "Hierarchy B #{suffix}"})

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

  test "moving two organizations under each other does not deadlock or loop", %{
    org_a: org_a,
    org_b: org_b
  } do
    {:ok, holder} =
      Repo.config()
      |> Keyword.take([:hostname, :port, :username, :password, :database])
      |> Postgrex.start_link()

    Postgrex.query!(holder, "BEGIN", [])

    Postgrex.query!(holder, "SELECT id FROM organizations WHERE id = ANY($1) FOR UPDATE", [
      [Ecto.UUID.dump!(org_a.id), Ecto.UUID.dump!(org_b.id)]
    ])

    move = fn organization, parent ->
      session_async(fn ->
        try do
          Organizations.update_organization(organization, %{organization_id: parent.id})
        rescue
          e -> {:raised, Exception.message(e)}
        end
      end)
    end

    moves = [move.(org_a, org_b), move.(org_b, org_a)]
    await_waiting(moves)
    Postgrex.query!(holder, "COMMIT", [])
    GenServer.stop(holder)
    results = Task.await_many(moves, 10_000)

    assert Enum.count(results, &match?({:ok, %Organization{}}, &1)) == 1

    assert [{:error, %Ecto.Changeset{} = changeset}] =
             Enum.filter(results, &match?({:error, _}, &1))

    assert {"cannot be the organization itself or one of its sub-organizations", _} =
             changeset.errors[:organization_id]

    parents =
      Repo.all(
        from(o in Organization,
          where: o.id in ^[org_a.id, org_b.id],
          select: o.organization_id
        )
      )

    assert Enum.count(parents, &is_nil/1) == 1
  end
end

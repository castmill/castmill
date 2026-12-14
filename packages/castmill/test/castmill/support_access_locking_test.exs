defmodule Castmill.SupportAccessLockingTest do
  @moduledoc """
  Ending a support grant and accepting an invitation that replaces its
  expired membership are serialized across separate database sessions. Runs
  outside the SQL sandbox so the sessions see each other's data; it deletes
  what it creates.
  """
  use ExUnit.Case, async: false

  import Ecto.Query
  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.TeamsFixtures

  alias Castmill.{Organizations, Repo, SupportAccess, Teams}
  alias Castmill.Organizations.OrganizationsUsers
  alias Castmill.SupportAccess.SupportGrant
  alias Ecto.Adapters.SQL.Sandbox

  setup do
    :ok = Sandbox.checkout(Repo, sandbox: false)

    network = network_fixture()

    organization =
      organization_fixture(%{
        network: network,
        name: "Support locking #{System.unique_integer([:positive])}"
      })

    customer = user_fixture(%{network_id: network.id})
    {:ok, _} = Organizations.add_user(organization.id, customer.id, :admin)
    manager = user_fixture(%{network_id: network.id, network_role: :manager})

    on_exit(fn ->
      :ok = Sandbox.checkout(Repo, sandbox: false)

      Repo.delete_all(
        from(o in Castmill.Organizations.Organization, where: o.network_id == ^network.id)
      )

      # Before the users: a grant left active by a failed test cannot lose
      # its user.
      Repo.delete_all(from(g in SupportGrant, where: g.network_id == ^network.id))

      Repo.delete_all(
        from(u in Castmill.Accounts.User, where: u.id in ^[customer.id, manager.id])
      )

      # The grant's notification emails.
      Repo.delete_all(
        from(d in Castmill.Notifications.NotificationEmailDelivery,
          where: d.recipient_email in ^[customer.email, manager.email]
        )
      )

      Repo.update_all(from(n in Castmill.Networks.Network, where: n.id == ^network.id),
        set: [default_plan_id: nil]
      )

      Repo.delete_all(from(p in Castmill.Quotas.Plan, where: p.network_id == ^network.id))
      # Its grants and their events go with it.
      Repo.delete_all(from(n in Castmill.Networks.Network, where: n.id == ^network.id))
    end)

    %{organization: organization, manager: manager, network: network}
  end

  defp in_own_session(fun) do
    Task.async(fn ->
      :ok = Sandbox.checkout(Repo, sandbox: false)
      fun.()
    end)
  end

  defp await_lock_waiters(count, attempts \\ 100) do
    %{rows: [[waiting]]} = Repo.query!("SELECT count(*) FROM pg_locks WHERE NOT granted")

    cond do
      waiting >= count -> :ok
      attempts == 0 -> flunk("Expected #{count} sessions waiting for a lock, got #{waiting}")
      true -> Process.sleep(20) && await_lock_waiters(count, attempts - 1)
    end
  end

  test "ending a stale grant while an invitation replaces its membership keeps the new access",
       %{organization: org, manager: manager} do
    {:ok, grant} = SupportAccess.grant(org, manager, actor_id: manager.id)
    past = DateTime.utc_now() |> DateTime.add(-60) |> DateTime.truncate(:second)
    from(g in SupportGrant, where: g.id == ^grant.id) |> Repo.update_all(set: [expires_at: past])

    from(ou in OrganizationsUsers, where: ou.support_grant_id == ^grant.id)
    |> Repo.update_all(set: [expires_at: past])

    team = team_fixture(%{organization_id: org.id, name: "Ops"})
    {:ok, token} = Organizations.invite_user(org.id, manager.email, :editor)
    parent = self()

    # The acceptance replaces the expired membership and gives a team, and
    # waits before committing.
    acceptance =
      in_own_session(fn ->
        Repo.transaction(fn ->
          {:ok, _} = Organizations.accept_invitation(token, manager.id)
          {:ok, _} = Teams.add_user_to_team(team.id, manager.id, :member)
          send(parent, :accepted)
          receive do: (:commit -> :ok)
        end)
      end)

    assert_receive :accepted, 5_000

    ending = in_own_session(fn -> SupportAccess.end_grant(grant, :expired, nil) end)
    await_lock_waiters(1)
    send(acceptance.pid, :commit)

    assert {:ok, _} = Task.await(acceptance, 5_000)
    assert {:ok, %{status: "ended"}} = Task.await(ending, 5_000)

    assert Organizations.get_user_role(org.id, manager.id) == :editor

    assert Repo.exists?(
             from(tu in Castmill.Teams.TeamsUsers,
               where: tu.team_id == ^team.id and tu.user_id == ^manager.id
             )
           )
  end

  test "a role change waiting for a grant's staff check does not deadlock with the grant",
       %{organization: org, manager: manager, network: network} do
    parent = self()

    # The grant holds the manager's network membership (FOR SHARE) and
    # waits before inserting the grant, which references the network.
    granting =
      in_own_session(fn ->
        Repo.transaction(fn ->
          Castmill.Networks.lock_network_role(manager.id, network.id)
          send(parent, :checked)
          receive do: (:continue -> :ok)
          SupportAccess.grant_in_transaction(org, manager, actor_id: manager.id)
        end)
      end)

    assert_receive :checked, 5_000

    # The demotion locks the network, then waits for the membership.
    demotion =
      in_own_session(fn ->
        Castmill.Networks.set_network_role(manager.id, network.id, :member)
      end)

    await_lock_waiters(1)
    send(granting.pid, :continue)

    assert {:ok, {grant, []}} = Task.await(granting, 5_000)
    assert {:ok, %{role: :member}} = Task.await(demotion, 5_000)

    # The demotion committed after the grant and ended it.
    assert %{status: "ended", end_reason: "staff_removed"} = Repo.get!(SupportGrant, grant.id)
    assert Organizations.get_organizations_user(org.id, manager.id) == nil
  end
end

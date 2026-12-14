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
  import Castmill.LockingHelpers

  alias Castmill.{Organizations, Repo, SupportAccess, Teams}
  alias Castmill.Organizations.OrganizationsUsers
  alias Castmill.SupportAccess.{SupportGrant, SupportGrantEvent}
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
    co_admin = user_fixture(%{network_id: network.id})

    staff_admins =
      for _ <- 1..2, do: user_fixture(%{network_id: network.id, network_role: :admin})

    users = [customer, manager, co_admin | staff_admins]

    on_exit(fn ->
      :ok = Sandbox.checkout(Repo, sandbox: false)

      Repo.delete_all(
        from(o in Castmill.Organizations.Organization, where: o.network_id == ^network.id)
      )

      # Before the users: a grant left active by a failed test cannot lose
      # its user.
      Repo.delete_all(from(g in SupportGrant, where: g.network_id == ^network.id))

      Repo.delete_all(from(u in Castmill.Accounts.User, where: u.id in ^Enum.map(users, & &1.id)))

      # The grant's notification emails.
      Repo.delete_all(
        from(d in Castmill.Notifications.NotificationEmailDelivery,
          where: d.recipient_email in ^Enum.map(users, & &1.email)
        )
      )

      Repo.update_all(from(n in Castmill.Networks.Network, where: n.id == ^network.id),
        set: [default_plan_id: nil]
      )

      Repo.delete_all(from(p in Castmill.Quotas.Plan, where: p.network_id == ^network.id))
      # Its grants and their events go with it.
      Repo.delete_all(from(n in Castmill.Networks.Network, where: n.id == ^network.id))
    end)

    %{
      organization: organization,
      manager: manager,
      network: network,
      customer: customer,
      co_admin: co_admin,
      staff_admin: hd(staff_admins)
    }
  end

  # Waits until `task` waits for a lock or has finished.
  defp await_blocked_or_done(task, attempts \\ 250) do
    cond do
      waiting?(task) or not Process.alive?(task.pid) ->
        :ok

      attempts == 0 ->
        flunk("Expected the task to finish or wait for a lock")

      true ->
        Process.sleep(20)
        await_blocked_or_done(task, attempts - 1)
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
      session_async(fn ->
        Repo.transaction(fn ->
          {:ok, _} = Organizations.accept_invitation(token, manager.id)
          {:ok, _} = Teams.add_user_to_team(team.id, manager.id, :member)
          send(parent, :accepted)
          receive do: (:commit -> :ok)
        end)
      end)

    assert_receive :accepted, 5_000

    ending = session_async(fn -> SupportAccess.end_grant(grant, :expired, nil) end)
    await_waiting(ending)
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

  # Grant writers (extend, end, the sweeper) lock the grant and then insert
  # its audit event, which references the organization: the deletion locks
  # the organization's grants before its row, so it waits for the writer
  # instead of deadlocking with it.
  test "deleting the organization while a grant writer holds a grant does not deadlock",
       %{organization: org, manager: manager} do
    {:ok, grant} = SupportAccess.grant(org, manager, actor_id: manager.id)
    parent = self()

    writing =
      session_async(fn ->
        Repo.transaction(fn ->
          Repo.one!(from(g in SupportGrant, where: g.id == ^grant.id, lock: "FOR UPDATE"))
          send(parent, :held)
          receive do: (:continue -> :ok)

          %SupportGrantEvent{}
          |> SupportGrantEvent.changeset(%{
            grant_id: grant.id,
            organization_id: org.id,
            actor_type: "system",
            event: "extended"
          })
          |> Repo.insert!()
        end)
      end)

    assert_receive :held, 5_000
    deleting = session_async(fn -> Organizations.delete_organization(org) end)
    await_waiting(deleting)
    send(writing.pid, :continue)

    assert {:ok, _} = Task.await(writing, 5_000)
    assert {:ok, _} = Task.await(deleting, 5_000)

    assert %{status: "ended", end_reason: "cancelled", organization_id: nil} =
             Repo.get!(SupportGrant, grant.id)
  end

  # Network deletion locks its organizations' grants before the organization
  # rows too, so it waits for a grant writer instead of deadlocking with it.
  test "deleting the network while a grant writer holds a grant does not deadlock",
       %{organization: org, manager: manager, network: network} do
    {:ok, grant} = SupportAccess.grant(org, manager, actor_id: manager.id)

    # The network's default plan refers to it; it is not deleted with it.
    Repo.update_all(from(n in Castmill.Networks.Network, where: n.id == ^network.id),
      set: [default_plan_id: nil]
    )

    Repo.delete_all(from(p in Castmill.Quotas.Plan, where: p.network_id == ^network.id))
    parent = self()

    writing =
      session_async(fn ->
        Repo.transaction(fn ->
          Repo.one!(from(g in SupportGrant, where: g.id == ^grant.id, lock: "FOR UPDATE"))
          send(parent, :held)
          receive do: (:continue -> :ok)

          %SupportGrantEvent{}
          |> SupportGrantEvent.changeset(%{
            grant_id: grant.id,
            organization_id: org.id,
            actor_type: "system",
            event: "extended"
          })
          |> Repo.insert!()
        end)
      end)

    assert_receive :held, 5_000

    deleting =
      session_async(fn ->
        network.id |> Castmill.Networks.get_network() |> Castmill.Networks.delete_network()
      end)

    await_waiting(deleting)
    send(writing.pid, :continue)

    assert {:ok, _} = Task.await(writing, 5_000)
    assert {:ok, _} = Task.await(deleting, 5_000)
    refute Repo.get(SupportGrant, grant.id)
  end

  # A network the test moves the organization to, deleted (with what moved
  # into it) before the setup's cleanup runs.
  defp other_network! do
    other = network_fixture()

    on_exit(fn ->
      :ok = Sandbox.checkout(Repo, sandbox: false)

      Repo.delete_all(
        from(o in Castmill.Organizations.Organization, where: o.network_id == ^other.id)
      )

      Repo.update_all(from(n in Castmill.Networks.Network, where: n.id == ^other.id),
        set: [default_plan_id: nil]
      )

      Repo.delete_all(from(p in Castmill.Quotas.Plan, where: p.network_id == ^other.id))
      Repo.delete_all(from(n in Castmill.Networks.Network, where: n.id == ^other.id))
      Sandbox.checkin(Repo)
    end)

    other
  end

  # Moving the organization locks its grants before its row, as deletion
  # does, so it waits for a grant writer instead of deadlocking with it, and
  # ends the grant once the writer commits.
  test "moving the organization while a grant writer holds a grant does not deadlock",
       %{organization: org, manager: manager} do
    {:ok, grant} = SupportAccess.grant(org, manager, actor_id: manager.id)
    other = other_network!()
    parent = self()

    writing =
      session_async(fn ->
        Repo.transaction(fn ->
          Repo.one!(from(g in SupportGrant, where: g.id == ^grant.id, lock: "FOR UPDATE"))
          send(parent, :held)
          receive do: (:continue -> :ok)

          %SupportGrantEvent{}
          |> SupportGrantEvent.changeset(%{
            grant_id: grant.id,
            organization_id: org.id,
            actor_type: "system",
            event: "extended"
          })
          |> Repo.insert!()
        end)
      end)

    assert_receive :held, 5_000

    moving =
      session_async(fn -> Organizations.update_organization(org, %{network_id: other.id}) end)

    await_waiting(moving)
    send(writing.pid, :continue)

    assert {:ok, _} = Task.await(writing, 5_000)
    assert {:ok, %{network_id: network_id}} = Task.await(moving, 5_000)
    assert network_id == other.id

    assert %{status: "ended", end_reason: "network_changed"} = Repo.get!(SupportGrant, grant.id)
    assert Organizations.get_user_role(org.id, manager.id) == nil
  end

  # Grant creation reads the organization's network under its row lock,
  # which a move holds until it commits: a grant from the organization as
  # loaded before the move (the former network's staff) is refused.
  test "a grant made while the organization moves to another network is refused",
       %{organization: org, manager: manager} do
    other = other_network!()
    parent = self()

    moving =
      session_async(fn ->
        Repo.transaction(fn ->
          {:ok, _} = Organizations.update_organization(org, %{network_id: other.id})
          send(parent, :moved)
          receive do: (:commit -> :ok)
        end)
      end)

    assert_receive :moved, 5_000

    granting = session_async(fn -> SupportAccess.grant(org, manager, actor_id: manager.id) end)
    await_waiting(granting)
    send(moving.pid, :commit)

    assert {:ok, _} = Task.await(moving, 5_000)
    assert {:error, :not_staff} = Task.await(granting, 5_000)
    refute Repo.exists?(from(g in SupportGrant, where: g.organization_id == ^org.id))
    assert Organizations.get_user_role(org.id, manager.id) == nil
  end

  # Ending access deletes the user's pending team invitations before their
  # team memberships: an acceptance in flight either finds its invitation
  # gone or has its team membership deleted after it commits.
  test "a team invitation accepted while the grant ends leaves no team membership",
       %{organization: org, manager: manager} do
    {:ok, grant} = SupportAccess.grant(org, manager, actor_id: manager.id)
    team = team_fixture(%{organization_id: org.id, name: "Ops"})
    {:ok, token} = Teams.add_invitation_to_team(org.id, team.id, manager.email)
    parent = self()

    acceptance =
      session_async(fn ->
        Repo.transaction(fn ->
          {:ok, _} = Teams.accept_invitation(token, manager.id)
          send(parent, :accepted)
          receive do: (:commit -> :ok)
        end)
      end)

    assert_receive :accepted, 5_000
    ending = session_async(fn -> SupportAccess.end_grant(grant, :revoked, nil) end)
    await_waiting(ending)
    send(acceptance.pid, :commit)

    assert {:ok, _} = Task.await(acceptance, 5_000)
    assert {:ok, %{status: "ended"}} = Task.await(ending, 5_000)

    refute Repo.exists?(
             from(tu in Castmill.Teams.TeamsUsers,
               where: tu.team_id == ^team.id and tu.user_id == ^manager.id
             )
           )
  end

  # Issuing a team invitation locks the inviter's membership (FOR SHARE) and
  # checks their role again: ending the grant waits for it before reading its
  # end time, and then revokes the invitation the support person sent
  # themselves, even one written well after ending started.
  test "a team invitation issued while the grant ends is revoked with it",
       %{organization: org, manager: manager} do
    {:ok, grant} = SupportAccess.grant(org, manager, actor_id: manager.id)
    team = team_fixture(%{organization_id: org.id, name: "Ops"})
    parent = self()

    inviting =
      session_async(fn ->
        Repo.transaction(fn ->
          true = Organizations.lock_role_in?(org.id, manager.id, [:manager])
          send(parent, :locked)
          receive do: (:continue -> :ok)
          # Past the second the grant would have ended in, had it not waited.
          Process.sleep(1_100)

          {:ok, token} =
            Teams.add_invitation_to_team(org.id, team.id, manager.email, :member,
              invited_by: manager.id
            )

          token
        end)
      end)

    assert_receive :locked, 5_000
    ending = session_async(fn -> SupportAccess.end_grant(grant, :revoked, nil) end)
    await_waiting(ending)
    send(inviting.pid, :continue)

    assert {:ok, token} = Task.await(inviting, 5_000)
    assert {:ok, %{status: "ended"}} = Task.await(ending, 5_000)
    refute Repo.exists?(from(i in Teams.Invitation, where: i.token == ^token))
  end

  defp db_now do
    %{rows: [[now]]} = Repo.query!("SELECT statement_timestamp()")
    now
  end

  defp await_db_time_past(%DateTime{} = deadline, attempts \\ 200) do
    cond do
      DateTime.compare(db_now(), deadline) == :gt ->
        :ok

      attempts == 0 ->
        flunk("The database clock did not pass #{deadline}")

      true ->
        Process.sleep(20)
        await_db_time_past(deadline, attempts - 1)
    end
  end

  # The inviter's membership is checked, then expires while the invitation
  # is being written (here: the insert waits for another uncommitted
  # invitation to the same address). Once written, it is refused.
  test "a team invitation written after the inviter's membership expired is refused",
       %{organization: org, manager: manager} do
    {:ok, grant} = SupportAccess.grant(org, manager, actor_id: manager.id)
    team = team_fixture(%{organization_id: org.id, name: "Ops"})
    parent = self()

    blocker =
      session_async(fn ->
        Repo.transaction(fn ->
          Repo.insert!(%Teams.Invitation{
            team_id: team.id,
            email: manager.email,
            token: "blocker-#{System.unique_integer([:positive])}"
          })

          send(parent, :inserted)
          receive do: (:rollback -> Repo.rollback(:done))
        end)
      end)

    assert_receive :inserted, 5_000

    expires_at = db_now() |> DateTime.add(2) |> DateTime.truncate(:second)

    from(ou in OrganizationsUsers, where: ou.support_grant_id == ^grant.id)
    |> Repo.update_all(set: [expires_at: expires_at])

    inviting =
      session_async(fn ->
        Teams.add_invitation_to_team(org.id, team.id, manager.email, :member,
          invited_by: manager.id
        )
      end)

    await_waiting(inviting)
    await_db_time_past(expires_at)
    send(blocker.pid, :rollback)

    assert {:error, :done} = Task.await(blocker, 5_000)
    assert {:error, :unauthorized} = Task.await(inviting, 5_000)
    refute Repo.exists?(from(i in Teams.Invitation, where: i.team_id == ^team.id))
  end

  # Holds `schema`'s row for `token` locked in another session while
  # `accept` waits for it past the invitation's expiry: it is then refused.
  defp assert_accepting_expires_while_waiting(schema, token, accept) do
    parent = self()
    expires_at = db_now() |> DateTime.add(2) |> DateTime.truncate(:second)
    from(i in schema, where: i.token == ^token) |> Repo.update_all(set: [expires_at: expires_at])

    blocker =
      session_async(fn ->
        Repo.transaction(fn ->
          Repo.one!(from(i in schema, where: i.token == ^token, lock: "FOR UPDATE"))
          send(parent, :locked)
          receive do: (:release -> :ok)
        end)
      end)

    assert_receive :locked, 5_000
    accepting = session_async(accept)
    await_waiting(accepting)
    await_db_time_past(expires_at)
    send(blocker.pid, :release)

    assert {:ok, _} = Task.await(blocker, 5_000)
    assert {:error, _} = Task.await(accepting, 5_000)
    assert %{status: "invited"} = Repo.one!(from(i in schema, where: i.token == ^token))
  end

  test "a team invitation that expires while its acceptance waits for a lock is refused",
       %{organization: org, co_admin: co_admin} do
    team = team_fixture(%{organization_id: org.id, name: "Ops"})
    {:ok, token} = Teams.add_invitation_to_team(org.id, team.id, co_admin.email)

    assert_accepting_expires_while_waiting(Teams.Invitation, token, fn ->
      Teams.accept_invitation(token, co_admin.id)
    end)

    refute Repo.exists?(
             from(tu in Castmill.Teams.TeamsUsers,
               where: tu.team_id == ^team.id and tu.user_id == ^co_admin.id
             )
           )
  end

  test "a team invitation accepted while its team is deleted does not deadlock",
       %{organization: org, co_admin: co_admin} do
    team = team_fixture(%{organization_id: org.id, name: "Doomed"})
    {:ok, token} = Teams.add_invitation_to_team(org.id, team.id, co_admin.email)
    parent = self()

    deleting =
      session_async(fn ->
        Repo.transaction(fn ->
          # What Teams.delete_team/1 locks first, before its cascade reaches
          # the team's invitations.
          Repo.one!(from(t in Teams.Team, where: t.id == ^team.id, lock: "FOR UPDATE"))
          send(parent, :locked)
          receive do: (:continue -> :ok)
          {:ok, _} = Teams.delete_team(team)
        end)
      end)

    assert_receive :locked, 5_000
    accepting = session_async(fn -> Teams.accept_invitation(token, co_admin.id) end)
    await_waiting(accepting)
    send(deleting.pid, :continue)

    assert {:ok, _} = Task.await(deleting, 5_000)
    assert {:error, "Invalid token"} = Task.await(accepting, 5_000)
    refute Repo.exists?(from(tu in Castmill.Teams.TeamsUsers, where: tu.team_id == ^team.id))
  end

  test "an organization invitation that expires while its acceptance waits for a lock is refused",
       %{organization: org, co_admin: co_admin} do
    {:ok, token} = Organizations.invite_user(org.id, co_admin.email, :member)

    assert_accepting_expires_while_waiting(
      Castmill.Organizations.OrganizationsInvitation,
      token,
      fn -> Organizations.accept_invitation(token, co_admin.id) end
    )

    refute Organizations.get_organizations_user(org.id, co_admin.id)
  end

  defp invite_as_staff(org, staff, email) do
    Organizations.invite_user(
      org.id,
      email,
      :admin,
      nil,
      SupportAccess.onboard_invite_opts(
        staff.id,
        org,
        Castmill.Networks.network_role(staff.id, org.network_id)
      )
    )
  end

  # A manager onboarding through a grant: the grant ends while the
  # invitation is written. The final check waits for the end and refuses it.
  test "an organization invitation from a manager whose grant ends meanwhile is refused",
       %{organization: org, manager: manager} do
    {:ok, grant} = SupportAccess.grant(org, manager, actor_id: nil)
    assert SupportAccess.can_onboard?(manager.id, org)
    parent = self()

    ending =
      session_async(fn ->
        Repo.transaction(fn ->
          SupportAccess.end_grant_in_transaction(grant, :revoked, nil)
          send(parent, :ended)
          receive do: (:commit -> :ok)
        end)
      end)

    assert_receive :ended, 5_000
    inviting = session_async(fn -> invite_as_staff(org, manager, "new-admin@example.com") end)
    await_waiting(inviting)
    send(ending.pid, :commit)

    assert {:ok, _} = Task.await(ending, 5_000)
    assert {:error, :unauthorized} = Task.await(inviting, 5_000)

    refute Repo.exists?(
             from(i in Castmill.Organizations.OrganizationsInvitation,
               where: i.organization_id == ^org.id and i.email == "new-admin@example.com"
             )
           )
  end

  # A manager who created the organization as onboarding support is demoted
  # while the invitation is written: the check waits for the demotion.
  test "an organization invitation from a manager demoted meanwhile is refused",
       %{organization: org, manager: manager, network: network} do
    {:ok, _grant} = SupportAccess.grant(org, manager, actor_id: manager.id, origin: :onboarding)
    parent = self()

    demoting =
      session_async(fn ->
        Repo.transaction(fn ->
          {:ok, _} = Castmill.Networks.set_network_role(manager.id, network.id, :member)
          send(parent, :demoted)
          receive do: (:commit -> :ok)
        end)
      end)

    assert_receive :demoted, 5_000
    inviting = session_async(fn -> invite_as_staff(org, manager, "new-admin@example.com") end)
    await_waiting(inviting)
    send(demoting.pid, :commit)

    assert {:ok, _} = Task.await(demoting, 5_000)
    assert {:error, :unauthorized} = Task.await(inviting, 5_000)

    refute Repo.exists?(
             from(i in Castmill.Organizations.OrganizationsInvitation,
               where: i.organization_id == ^org.id and i.email == "new-admin@example.com"
             )
           )
  end

  # A network admin onboarding through a grant is demoted to manager while
  # the invitation waits for their network membership: the network
  # dashboard allowed it (invitee, returned link) for an admin, so it is
  # refused although a manager with a grant may invite too.
  test "an organization invitation from an admin demoted to manager meanwhile is refused",
       %{organization: org, network: network, staff_admin: staff_admin} do
    {:ok, _grant} = SupportAccess.grant(org, staff_admin, actor_id: staff_admin.id)
    parent = self()

    demoting =
      session_async(fn ->
        Repo.transaction(fn ->
          {:ok, _} = Castmill.Networks.set_network_role(staff_admin.id, network.id, :manager)
          send(parent, :demoted)
          receive do: (:commit -> :ok)
        end)
      end)

    assert_receive :demoted, 5_000

    inviting =
      session_async(fn -> invite_as_staff(org, staff_admin, "new-admin@example.com") end)

    await_waiting(inviting)
    send(demoting.pid, :commit)

    assert {:ok, _} = Task.await(demoting, 5_000)
    assert {:error, :unauthorized} = Task.await(inviting, 5_000)

    refute Repo.exists?(
             from(i in Castmill.Organizations.OrganizationsInvitation,
               where: i.organization_id == ^org.id and i.email == "new-admin@example.com"
             )
           )
  end

  # A manager onboarding through a grant deletes an invitation from the
  # network dashboard while the grant is revoked: the deletion checks the
  # grant again under the invitation's lock, waits for the revocation and is
  # refused.
  test "an invitation deleted by a manager whose grant is revoked meanwhile is kept",
       %{organization: org, manager: manager, network: network} do
    {:ok, _} = Organizations.invite_user(org.id, "pending@example.com", :member)

    invitation =
      Repo.get_by!(Castmill.Organizations.OrganizationsInvitation,
        organization_id: org.id,
        email: "pending@example.com"
      )

    {:ok, grant} = SupportAccess.grant(org, manager, actor_id: nil)
    parent = self()

    revoking =
      session_async(fn ->
        Repo.transaction(fn ->
          SupportAccess.end_grant_in_transaction(grant, :revoked, nil)
          send(parent, :revoked)
          receive do: (:commit -> :ok)
        end)
      end)

    assert_receive :revoked, 5_000

    deleting =
      session_async(fn ->
        Organizations.delete_invitation_for_network(
          invitation.id,
          network.id,
          SupportAccess.onboard_opts(manager.id, network.id, :manager)
        )
      end)

    await_waiting(deleting)
    send(revoking.pid, :commit)

    assert {:ok, _} = Task.await(revoking, 5_000)
    assert {:error, :forbidden} = Task.await(deleting, 5_000)
    assert Repo.get_by(Castmill.Organizations.OrganizationsInvitation, id: invitation.id)
  end

  # A network admin rejoining permanently over their expired, unswept
  # support membership while the organization is deleted: the join locks
  # the organization before the membership it replaces, as the deletion
  # locks the organization before ending the grant's membership, so one
  # waits for the other instead of deadlocking.
  test "a permanent rejoin over an expired support membership while the organization is deleted does not deadlock",
       %{organization: org, network: network, staff_admin: staff_admin} do
    {:ok, grant} = SupportAccess.grant(org, staff_admin, actor_id: staff_admin.id)
    past = DateTime.utc_now() |> DateTime.add(-60) |> DateTime.truncate(:second)
    from(g in SupportGrant, where: g.id == ^grant.id) |> Repo.update_all(set: [expires_at: past])

    from(ou in OrganizationsUsers, where: ou.support_grant_id == ^grant.id)
    |> Repo.update_all(set: [expires_at: past])

    parent = self()

    # The deletion holds the organization row while the join starts.
    deleting =
      session_async(fn ->
        Repo.transaction(fn ->
          Repo.one!(
            from(o in Castmill.Organizations.Organization,
              where: o.id == ^org.id,
              lock: "FOR UPDATE"
            )
          )

          send(parent, :held)
          receive do: (:continue -> :ok)
          Organizations.remove_organization(org)
        end)
      end)

    assert_receive :held, 5_000

    joining =
      session_async(fn ->
        SupportAccess.staff_join(org, staff_admin, network.id, :admin, :permanent)
      end)

    await_waiting(joining)
    send(deleting.pid, :continue)

    assert {:ok, %{deleted: _}} = Task.await(deleting, 5_000)
    assert {:error, :not_found} = Task.await(joining, 5_000)

    assert %{status: "ended", end_reason: "cancelled"} = Repo.get!(SupportGrant, grant.id)
  end

  # A network admin joining (or creating an organization and joining it)
  # permanently is demoted to manager while the join waits for their network
  # membership: the permanent membership (and the admin-only attributes)
  # followed from the admin role, so it is refused.
  defp staff_join_after_demotion(network, staff_admin, organization) do
    parent = self()

    demoting =
      session_async(fn ->
        Repo.transaction(fn ->
          {:ok, _} = Castmill.Networks.set_network_role(staff_admin.id, network.id, :manager)
          send(parent, :demoted)
          receive do: (:commit -> :ok)
        end)
      end)

    assert_receive :demoted, 5_000

    joining =
      session_async(fn ->
        SupportAccess.staff_join(organization, staff_admin, network.id, :admin, :permanent)
      end)

    await_waiting(joining)
    send(demoting.pid, :commit)

    assert {:ok, _} = Task.await(demoting, 5_000)
    Task.await(joining, 5_000)
  end

  test "a permanent join by a network admin demoted meanwhile is refused",
       %{organization: org, network: network, staff_admin: staff_admin} do
    assert {:error, :not_admin} = staff_join_after_demotion(network, staff_admin, org)
    assert Organizations.get_organizations_user(org.id, staff_admin.id) == nil
  end

  test "an organization created by a network admin demoted meanwhile is not created",
       %{network: network, staff_admin: staff_admin} do
    name = "Created while demoted #{System.unique_integer([:positive])}"

    create = fn ->
      Organizations.create_organization(%{name: name, network_id: network.id})
    end

    assert {:error, :not_admin} = staff_join_after_demotion(network, staff_admin, create)
    refute Repo.exists?(from(o in Castmill.Organizations.Organization, where: o.name == ^name))
  end

  # The dashboard checks the caller's right before a write and again under
  # the write's locks (`authorize: true`): a caller demoted while the write
  # waits for its locks is refused, and the grant is left as it was.
  defp support_write(:convert, grant, actor_id),
    do: SupportAccess.convert(grant, "admin", actor_id, authorize: true)

  defp support_write(:extend, grant, actor_id),
    do: SupportAccess.extend(grant, 1, actor_id, authorize: true)

  defp support_write(:end, grant, actor_id),
    do: SupportAccess.end_grant(grant, :revoked, actor_id, authorize: true)

  # "Remove member" on a support member ends the grant with the same recheck.
  defp support_write(:remove, grant, actor_id),
    do: Organizations.remove_user(grant.organization_id, grant.user_id, actor_id: actor_id)

  defp assert_refused_after_demotion(grant, actor_id, action, demote) do
    right = if action == :remove, do: :end, else: action
    refute match?({:error, _}, SupportAccess.authorize(grant, actor_id, right))
    parent = self()

    demoting =
      session_async(fn ->
        Repo.transaction(fn ->
          {:ok, _} = demote.()
          send(parent, :demoted)
          receive do: (:commit -> :ok)
        end)
      end)

    assert_receive :demoted, 5_000
    writing = session_async(fn -> support_write(action, grant, actor_id) end)
    await_blocked_or_done(writing)
    send(demoting.pid, :commit)

    assert {:ok, _} = Task.await(demoting, 5_000)
    assert {:error, :forbidden} = Task.await(writing, 5_000)

    expires_at = grant.expires_at
    assert %{status: "active", expires_at: ^expires_at} = Repo.get!(SupportGrant, grant.id)
    assert Organizations.get_user_role(grant.organization_id, grant.user_id) == :manager
  end

  for action <- [:convert, :extend, :end, :remove] do
    test "#{action} by an organization admin demoted meanwhile is refused",
         %{organization: org, manager: manager, customer: customer, co_admin: co_admin} do
      {:ok, grant} = SupportAccess.grant(org, manager, actor_id: manager.id)
      {:ok, _} = Organizations.add_user(org.id, co_admin.id, :admin)

      assert_refused_after_demotion(grant, customer.id, unquote(action), fn ->
        Organizations.update_role(org.id, customer.id, :editor, broadcast: false)
      end)
    end
  end

  for action <- [:end, :remove] do
    test "#{action} by a network admin demoted meanwhile is refused",
         %{organization: org, manager: manager, network: network, staff_admin: staff_admin} do
      {:ok, grant} = SupportAccess.grant(org, manager, actor_id: manager.id)

      assert_refused_after_demotion(grant, staff_admin.id, unquote(action), fn ->
        Castmill.Networks.set_network_role(staff_admin.id, network.id, :manager)
      end)
    end
  end

  # A team created by a member whose access ends meanwhile: the creation
  # waits for the removal and creates nothing, so no team membership
  # outlives the organization membership.
  test "a team created while the creator's grant ends is not created",
       %{organization: org, manager: manager} do
    {:ok, grant} = SupportAccess.grant(org, manager, actor_id: manager.id)
    parent = self()

    ending =
      session_async(fn ->
        Repo.transaction(fn ->
          SupportAccess.end_grant_in_transaction(grant, :revoked, nil)
          send(parent, :ended)
          receive do: (:commit -> :ok)
        end)
      end)

    assert_receive :ended, 5_000

    creating =
      session_async(fn ->
        Teams.create_team(%{name: "Late", organization_id: org.id}, manager, authorize: true)
      end)

    await_waiting(creating)
    send(ending.pid, :commit)

    assert {:ok, _} = Task.await(ending, 5_000)
    assert {:error, :forbidden} = Task.await(creating, 5_000)
    assert Teams.list_teams(org.id) == []

    refute Repo.exists?(from(tu in Castmill.Teams.TeamsUsers, where: tu.user_id == ^manager.id))
  end

  # Team creation locks the creator's membership row only after its writes
  # (the lock order: the organization row, through the team's foreign key,
  # before organizations_users), so it cannot deadlock with an organization
  # deletion that locks the organization and then its memberships.
  test "a team created while its organization is being deleted does not deadlock",
       %{organization: org, customer: customer} do
    parent = self()

    deleting =
      session_async(fn ->
        Repo.transaction(fn ->
          Repo.one!(
            from(o in Castmill.Organizations.Organization,
              where: o.id == ^org.id,
              lock: "FOR UPDATE"
            )
          )

          send(parent, :locked)
          receive do: (:continue -> :ok)
          Repo.delete_all(from(ou in OrganizationsUsers, where: ou.organization_id == ^org.id))
        end)
      end)

    assert_receive :locked, 5_000

    creating =
      session_async(fn ->
        Teams.create_team(%{name: "Racing", organization_id: org.id}, customer, authorize: true)
      end)

    await_waiting(creating)
    send(deleting.pid, :continue)

    assert {:ok, _} = Task.await(deleting, 5_000)
    assert {:error, :forbidden} = Task.await(creating, 5_000)
    assert Teams.list_teams(org.id) == []
  end

  # The member's membership row is held (here by a team invitation from
  # them) until the grant has expired: converting waits for the row and then
  # finds the grant over instead of making the expired membership permanent.
  test "converting a grant that expires while waiting for its membership is refused",
       %{organization: org, manager: manager, customer: customer} do
    {:ok, grant} = SupportAccess.grant(org, manager, actor_id: manager.id)
    expires_at = db_now() |> DateTime.add(2) |> DateTime.truncate(:second)

    from(g in SupportGrant, where: g.id == ^grant.id)
    |> Repo.update_all(set: [expires_at: expires_at])

    from(ou in OrganizationsUsers, where: ou.support_grant_id == ^grant.id)
    |> Repo.update_all(set: [expires_at: expires_at])

    parent = self()

    holding =
      session_async(fn ->
        Repo.transaction(fn ->
          true = Organizations.lock_role_in?(org.id, manager.id, [:manager])
          send(parent, :locked)
          receive do: (:commit -> :ok)
        end)
      end)

    assert_receive :locked, 5_000
    converting = session_async(fn -> SupportAccess.convert(grant, "admin", customer.id) end)
    await_waiting(converting)
    await_db_time_past(expires_at)
    send(holding.pid, :commit)

    assert {:ok, _} = Task.await(holding, 5_000)
    assert {:error, :not_active} = Task.await(converting, 5_000)
    assert %{status: "active"} = Repo.get!(SupportGrant, grant.id)

    assert Repo.exists?(
             from(ou in OrganizationsUsers,
               where: ou.support_grant_id == ^grant.id and not is_nil(ou.expires_at)
             )
           )
  end

  # As for converting: extending waits for the membership row before it
  # reads the clock, so it finds the grant over instead of restoring an
  # expired membership.
  test "extending a grant that expires while waiting for its membership is refused",
       %{organization: org, manager: manager, customer: customer} do
    {:ok, grant} = SupportAccess.grant(org, manager, actor_id: manager.id)
    expires_at = db_now() |> DateTime.add(2) |> DateTime.truncate(:second)

    from(g in SupportGrant, where: g.id == ^grant.id)
    |> Repo.update_all(set: [expires_at: expires_at])

    from(ou in OrganizationsUsers, where: ou.support_grant_id == ^grant.id)
    |> Repo.update_all(set: [expires_at: expires_at])

    parent = self()

    holding =
      session_async(fn ->
        Repo.transaction(fn ->
          true = Organizations.lock_role_in?(org.id, manager.id, [:manager])
          send(parent, :locked)
          receive do: (:commit -> :ok)
        end)
      end)

    assert_receive :locked, 5_000
    extending = session_async(fn -> SupportAccess.extend(grant, 3, customer.id) end)
    await_waiting(extending)
    await_db_time_past(expires_at)
    send(holding.pid, :commit)

    assert {:ok, _} = Task.await(holding, 5_000)
    assert {:error, :not_active} = Task.await(extending, 5_000)
    assert %{expires_at: ^expires_at} = Repo.get!(SupportGrant, grant.id)

    assert [^expires_at] =
             Repo.all(
               from(ou in OrganizationsUsers,
                 where: ou.support_grant_id == ^grant.id,
                 select: ou.expires_at
               )
             )
  end

  # Account deletion's `DELETE FROM users` locks the users row, then its
  # cascade waits for the user's membership rows (here held by another
  # session, in a mode that still lets team creation lock it). Team creation
  # writes the creator's team membership (a foreign-key KEY SHARE lock on
  # the users row) before locking their organization membership, so it
  # waits for the deletion instead of holding the membership it needs.
  test "a team created while the creator's account is deleted does not deadlock",
       %{organization: org, co_admin: creator} do
    {:ok, _} = Organizations.add_user(org.id, creator.id, :manager)
    parent = self()

    holding =
      session_async(fn ->
        Repo.transaction(fn ->
          Repo.all(
            from(ou in OrganizationsUsers,
              where: ou.organization_id == ^org.id and ou.user_id == ^creator.id,
              lock: "FOR KEY SHARE"
            )
          )

          send(parent, :holding)
          receive do: (:release -> :ok)
        end)
      end)

    assert_receive :holding, 5_000

    deleting =
      session_async(fn ->
        rescue_db_error(fn -> Castmill.Accounts.delete_user(creator.id) end)
      end)

    await_waiting(deleting)

    creating =
      session_async(fn ->
        rescue_db_error(fn ->
          Teams.create_team(%{name: "Deleting creator", organization_id: org.id}, creator,
            authorize: true
          )
        end)
      end)

    await_waiting([deleting, creating])
    send(holding.pid, :release)

    assert {:ok, _} = Task.await(holding, 5_000)
    assert {:ok, _} = Task.await(deleting, 5_000)
    # The creator is gone: the team membership's foreign key fails.
    assert {:error, %Ecto.Changeset{}} = Task.await(creating, 5_000)
    assert Teams.list_teams(org.id) == []
  end

  # Ending the creator's grant locks its membership row before the
  # deletion's `DELETE FROM users`. Team creation takes the members lock the
  # deletion holds before it writes its team membership (a users row KEY
  # SHARE) and locks that membership, so it waits for the whole deletion
  # instead of each waiting for the other.
  test "a team created by a support member whose account is deleted does not deadlock",
       %{organization: org, manager: creator} do
    {:ok, grant} = SupportAccess.grant(org, creator, actor_id: nil)
    parent = self()

    # Holds the support membership so the deletion waits right before
    # ending the grant, and team creation queues behind it for that row.
    holding =
      session_async(fn ->
        Repo.transaction(fn ->
          Repo.all(
            from(ou in OrganizationsUsers,
              where: ou.support_grant_id == ^grant.id,
              lock: "FOR UPDATE"
            )
          )

          send(parent, :holding)
          receive do: (:release -> :ok)
        end)
      end)

    assert_receive :holding, 5_000

    deleting =
      session_async(fn ->
        rescue_db_error(fn -> Castmill.Accounts.delete_user(creator.id) end)
      end)

    await_waiting(deleting)

    creating =
      session_async(fn ->
        rescue_db_error(fn ->
          Teams.create_team(%{name: "Deleting support creator", organization_id: org.id}, creator,
            authorize: true
          )
        end)
      end)

    await_waiting([deleting, creating])
    send(holding.pid, :release)

    assert {:ok, _} = Task.await(holding, 5_000)
    assert {:ok, _} = Task.await(deleting, 5_000)
    assert {:error, %Ecto.Changeset{}} = Task.await(creating, 5_000)
    assert Teams.list_teams(org.id) == []
  end

  # Deleting the only member removes their organization: the deletion locks
  # the organization's grants (held here), then the organization row, and
  # the users row only at its `DELETE FROM users`. A resource insert takes
  # the organization KEY SHARE before the users KEY SHARE (`created_by_id`)
  # and team creation queues on the members lock, so neither deadlocks.
  test "writes by the only member while their account is deleted do not deadlock",
       %{organization: org, manager: manager, customer: customer} do
    {:ok, grant} = SupportAccess.grant(org, manager, actor_id: nil)
    parent = self()

    holding =
      session_async(fn ->
        Repo.transaction(fn ->
          Repo.all(from(g in SupportGrant, where: g.id == ^grant.id, lock: "FOR UPDATE"))
          send(parent, :holding)
          receive do: (:release -> :ok)
        end)
      end)

    assert_receive :holding, 5_000

    deleting =
      session_async(fn ->
        rescue_db_error(fn -> Castmill.Accounts.delete_user(customer.id) end)
      end)

    await_waiting(deleting)

    creating_playlist =
      session_async(fn ->
        rescue_db_error(fn ->
          Castmill.Resources.create_playlist(%{name: "Racing", organization_id: org.id},
            created_by_id: customer.id
          )
        end)
      end)

    await_blocked_or_done(creating_playlist)

    creating_team =
      session_async(fn ->
        rescue_db_error(fn ->
          Teams.create_team(%{name: "Racing", organization_id: org.id}, customer, authorize: true)
        end)
      end)

    await_waiting([deleting, creating_team])
    send(holding.pid, :release)

    assert {:ok, _} = Task.await(holding, 5_000)
    assert {:ok, _} = Task.await(deleting, 5_000)
    assert {:ok, _} = Task.await(creating_playlist, 5_000)
    # The organization went with its only member.
    assert {:error, %Ecto.Changeset{}} = Task.await(creating_team, 5_000)
    refute Repo.get(Castmill.Organizations.Organization, org.id)
  end

  # Account deletion locks the user's networks_users rows, then the members
  # locks of their organizations. A staff invite racing it takes them in the
  # same order, so both finish instead of one being killed as a deadlock.
  test "a staff invitation racing the inviter's account deletion does not deadlock",
       %{organization: org, manager: manager} do
    {:ok, _grant} = SupportAccess.grant(org, manager, actor_id: nil)
    parent = self()

    holding =
      session_async(fn ->
        Repo.transaction(fn ->
          Organizations.lock_members(org.id)
          send(parent, :holding)
          receive do: (:release -> :ok)
        end)
      end)

    assert_receive :holding, 5_000

    inviting =
      session_async(fn ->
        try do
          invite_as_staff(org, manager, "new-admin@example.com")
        rescue
          error in Postgrex.Error -> {:raised, error.postgres.code}
        end
      end)

    await_waiting(inviting)
    deleting = session_async(fn -> Castmill.Accounts.delete_user(manager.id) end)
    await_waiting([inviting, deleting])
    send(holding.pid, :release)

    assert {:ok, _} = Task.await(holding, 5_000)
    assert {:ok, _token} = Task.await(inviting, 5_000)
    assert {:ok, _} = Task.await(deleting, 5_000)
  end

  # The team invitation holds the inviter's membership row while it writes
  # the invitation; recording its sender must not also lock the inviter's
  # users row, which the account deletion locks before the membership.
  test "a team invitation racing the inviter's account deletion does not deadlock",
       %{organization: org, co_admin: inviter} do
    {:ok, _} = Organizations.add_user(org.id, inviter.id, :admin)
    team = team_fixture(%{organization_id: org.id, name: "Deleting inviter"})
    parent = self()

    # Pins the inviter between its membership lock and the insert.
    holding =
      session_async(fn ->
        Repo.transaction(fn ->
          Repo.one!(from(t in Teams.Team, where: t.id == ^team.id, lock: "FOR UPDATE"))
          send(parent, :holding)
          receive do: (:release -> :ok)
        end)
      end)

    assert_receive :holding, 5_000

    inviting =
      session_async(fn ->
        try do
          Teams.add_invitation_to_team(org.id, team.id, "teammate@example.com", :member,
            invited_by: inviter.id
          )
        rescue
          error in Postgrex.Error -> {:raised, error.postgres.code}
        end
      end)

    await_waiting(inviting)

    deleting =
      session_async(fn ->
        try do
          Castmill.Accounts.delete_user(inviter.id)
        rescue
          error in Postgrex.Error -> {:raised, error.postgres.code}
        end
      end)

    await_waiting([inviting, deleting])
    send(holding.pid, :release)

    assert {:ok, _} = Task.await(holding, 5_000)
    assert {:ok, _token} = Task.await(inviting, 5_000)
    assert {:ok, _} = Task.await(deleting, 5_000)
  end

  # Cleanup bounds the revoked window with the database clock, so the
  # invitation is stamped with it too, not with the app node's clock.
  test "team invitations are stamped with the database clock",
       %{organization: org, manager: manager} do
    {:ok, _grant} = SupportAccess.grant(org, manager, actor_id: manager.id)
    team = team_fixture(%{organization_id: org.id, name: "Clock"})
    before = Repo.db_now()

    assert {:ok, token} =
             Teams.add_invitation_to_team(org.id, team.id, "clock@example.com", :member,
               invited_by: manager.id
             )

    inserted_at =
      Repo.one!(from(i in Teams.Invitation, where: i.token == ^token, select: i.inserted_at))

    assert DateTime.compare(inserted_at, before) != :lt
    assert DateTime.compare(inserted_at, Repo.db_now()) != :gt
  end

  test "a team invitation issued while the grant ends after it is refused",
       %{organization: org, manager: manager} do
    {:ok, grant} = SupportAccess.grant(org, manager, actor_id: manager.id)
    team = team_fixture(%{organization_id: org.id, name: "Ops"})
    parent = self()

    ending =
      session_async(fn ->
        Repo.transaction(fn ->
          SupportAccess.end_grant_in_transaction(grant, :revoked, nil)
          send(parent, :ended)
          receive do: (:commit -> :ok)
        end)
      end)

    assert_receive :ended, 5_000

    inviting =
      session_async(fn ->
        Teams.add_invitation_to_team(org.id, team.id, manager.email, :member,
          invited_by: manager.id
        )
      end)

    await_waiting(inviting)
    send(ending.pid, :commit)

    assert {:ok, _} = Task.await(ending, 5_000)
    assert {:error, :unauthorized} = Task.await(inviting, 5_000)

    refute Repo.exists?(
             from(i in Teams.Invitation,
               where: i.team_id == ^team.id and i.email == ^manager.email
             )
           )
  end

  # An organization invitation to the support person sent before the grant
  # is accepted while the grant ends: the acceptance locks the invitation and
  # then replaces the membership, ending the grant locks the membership. Ending
  # it leaves organization invitations alone, so the two cannot deadlock.
  test "ending a grant while an earlier organization invitation is accepted does not deadlock",
       %{organization: org, manager: manager} do
    {:ok, token} = Organizations.invite_user(org.id, manager.email, :editor)
    {:ok, grant} = SupportAccess.grant(org, manager, actor_id: manager.id)
    parent = self()

    acceptance =
      session_async(fn ->
        Repo.transaction(fn ->
          # What Organizations.accept_invitation/2 locks, in its order.
          Organizations.lock_members(org.id)

          Repo.one!(
            from(i in Castmill.Organizations.OrganizationsInvitation,
              where: i.token == ^token,
              lock: "FOR UPDATE"
            )
          )

          send(parent, :held)
          receive do: (:continue -> :ok)
          Organizations.delete_membership(org.id, manager.id)
        end)
      end)

    assert_receive :held, 5_000
    ending = session_async(fn -> SupportAccess.end_grant(grant, :expired, nil) end)
    await_blocked_or_done(ending)
    send(acceptance.pid, :continue)

    assert {:ok, %{status: "ended"}} = Task.await(ending, 5_000)
    assert {:ok, _} = Task.await(acceptance, 5_000)

    assert Repo.exists?(
             from(i in Castmill.Organizations.OrganizationsInvitation,
               where: i.token == ^token and i.status == "invited"
             )
           )
  end

  test "a role change waiting for a grant's staff check does not deadlock with the grant",
       %{organization: org, manager: manager, network: network} do
    parent = self()

    # The grant holds the manager's network membership (FOR SHARE) and
    # waits before inserting the grant, which references the network.
    granting =
      session_async(fn ->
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
      session_async(fn ->
        Castmill.Networks.set_network_role(manager.id, network.id, :member)
      end)

    await_waiting(demotion)
    send(granting.pid, :continue)

    assert {:ok, {grant, []}} = Task.await(granting, 5_000)
    assert {:ok, %{role: :member}} = Task.await(demotion, 5_000)

    # The demotion committed after the grant and ended it.
    assert %{status: "ended", end_reason: "staff_removed"} = Repo.get!(SupportGrant, grant.id)
    assert Organizations.get_organizations_user(org.id, manager.id) == nil
  end

  # The actor's admin membership is checked under its lock: a removal of the
  # actor that commits while the change waits for the target's membership
  # refuses the change.
  test "a role change by an admin removed meanwhile is refused",
       %{manager: manager, network: network, staff_admin: actor} do
    # The rows are locked in id order: the target's first.
    assert membership_id(manager, network) < membership_id(actor, network)
    parent = self()

    holding =
      session_async(fn ->
        Repo.transaction(fn ->
          Castmill.Networks.lock_network_role(manager.id, network.id)
          send(parent, :held)
          receive do: (:continue -> :ok)
        end)
      end)

    assert_receive :held, 5_000

    promotion =
      session_async(fn ->
        Castmill.Networks.set_network_role(manager.id, network.id, :admin, actor.id)
      end)

    await_waiting(promotion)

    removal =
      session_async(fn -> Castmill.Networks.remove_user_from_network(actor.id, network.id) end)

    assert {:ok, _} = Task.await(removal, 5_000)
    send(holding.pid, :continue)

    assert {:ok, :ok} = Task.await(holding, 5_000)
    assert {:error, :actor_not_admin} = Task.await(promotion, 5_000)
    assert Castmill.Networks.network_role(manager.id, network.id) == :manager
  end

  # The dashboard's member role change re-checks the actor and the target's
  # membership under the members lock, which these writers hold.
  test "a member role change by an organization admin demoted meanwhile is refused",
       %{organization: org, customer: customer, co_admin: co_admin, staff_admin: member} do
    {:ok, _} = Organizations.add_user(org.id, co_admin.id, :admin)
    {:ok, _} = Organizations.add_user(org.id, member.id, :member)

    assert_role_change_refused(org, member, customer, :forbidden, fn ->
      Organizations.update_role(org.id, customer.id, :editor, broadcast: false)
    end)
  end

  test "a member role change for a member removed meanwhile does not add them back",
       %{organization: org, network: network, customer: customer, staff_admin: member} do
    {:ok, _} = Organizations.add_user(org.id, member.id, :member)
    # Not their last organization, which they could not be removed from.
    other = organization_fixture(%{network: network, name: "Other #{System.unique_integer()}"})
    {:ok, _} = Organizations.add_user(other.id, member.id, :member)

    assert_role_change_refused(org, member, customer, :not_found, fn ->
      Organizations.remove_user(org.id, member.id)
    end)

    refute Organizations.get_user_role(org.id, member.id)
  end

  # The expiry sweeper does not take the members lock: it skips locked rows.
  test "a member role change racing the expiry sweep does not make the membership permanent",
       %{organization: org, customer: actor, staff_admin: member} do
    {:ok, _} = Organizations.add_user(org.id, member.id, :member)
    expires_at = Repo.db_now() |> DateTime.add(2)

    from(ou in OrganizationsUsers,
      where: ou.organization_id == ^org.id and ou.user_id == ^member.id
    )
    |> Repo.update_all(set: [expires_at: expires_at])

    parent = self()

    # A writer holds the member's row while it expires, and the sweep then
    # deletes it in the same transaction.
    sweeping =
      session_async(fn ->
        Repo.transaction(fn ->
          :ok = Organizations.lock_membership(org.id, member.id, :update)
          send(parent, :locked)
          receive do: (:sweep -> :ok)
          SupportAccess.expire_due()
        end)
      end)

    assert_receive :locked, 5_000

    updating =
      session_async(fn ->
        Organizations.update_role(org.id, member.id, :editor, actor_id: actor.id)
      end)

    await_waiting(updating)
    await_db_time_past(expires_at)
    send(sweeping.pid, :sweep)

    assert {:ok, %{memberships: memberships}} = Task.await(sweeping, 5_000)
    assert memberships >= 1
    assert {:error, :not_found} = Task.await(updating, 5_000)

    # membership-scope: all (no row, expired or not, may be left)
    refute Repo.get_by(OrganizationsUsers, organization_id: org.id, user_id: member.id)
  end

  # The actor's role is checked before the wait for the target's row: a
  # temporary admin whose membership expires meanwhile changes nothing.
  test "a role change by an admin whose membership expires while it waits is refused",
       %{organization: org, co_admin: actor, staff_admin: member} do
    {:ok, _} = Organizations.add_user(org.id, member.id, :member)
    {:ok, _} = Organizations.add_user(org.id, actor.id, :admin)
    expires_at = Repo.db_now() |> DateTime.add(2)

    from(ou in OrganizationsUsers,
      where: ou.organization_id == ^org.id and ou.user_id == ^actor.id
    )
    |> Repo.update_all(set: [expires_at: expires_at])

    parent = self()

    holding =
      session_async(fn ->
        Repo.transaction(fn ->
          :ok = Organizations.lock_membership(org.id, member.id, :update)
          send(parent, :locked)
          receive do: (:release -> :ok)
        end)
      end)

    assert_receive :locked, 5_000

    updating =
      session_async(fn ->
        Organizations.update_role(org.id, member.id, :editor, actor_id: actor.id)
      end)

    await_waiting(updating)
    await_db_time_past(expires_at)
    send(holding.pid, :release)

    assert {:ok, :ok} = Task.await(holding, 5_000)
    assert {:error, :forbidden} = Task.await(updating, 5_000)
    assert Organizations.get_user_role(org.id, member.id) == :member
  end

  # The recheck looks only at the actor's expiry, not their role.
  test "a temporary admin can still demote themselves",
       %{organization: org, co_admin: actor} do
    {:ok, _} = Organizations.add_user(org.id, actor.id, :admin)

    from(ou in OrganizationsUsers,
      where: ou.organization_id == ^org.id and ou.user_id == ^actor.id
    )
    |> Repo.update_all(set: [expires_at: Repo.db_now() |> DateTime.add(3600)])

    assert {:ok, %OrganizationsUsers{role: :editor}} =
             Organizations.update_role(org.id, actor.id, :editor, actor_id: actor.id)

    assert Organizations.get_user_role(org.id, actor.id) == :editor
  end

  defp assert_role_change_refused(org, member, actor, reason, change) do
    parent = self()

    changing =
      session_async(fn ->
        Repo.transaction(fn ->
          {:ok, _} = change.()
          send(parent, :changed)
          receive do: (:commit -> :ok)
        end)
      end)

    assert_receive :changed, 5_000
    role_before = Organizations.get_user_role(org.id, member.id)

    updating =
      session_async(fn ->
        Organizations.update_role(org.id, member.id, :editor, actor_id: actor.id)
      end)

    await_blocked_or_done(updating)
    send(changing.pid, :commit)

    assert {:ok, :ok} = Task.await(changing, 5_000)
    assert {:error, ^reason} = Task.await(updating, 5_000)
    refute Organizations.get_user_role(org.id, member.id) == :editor
    assert role_before == :member
  end

  # A blocked user cannot be network staff: a block and a promotion of the
  # same user serialize on their networks_users row.
  test "promoting a user who is blocked meanwhile is refused",
       %{network: network, co_admin: user, staff_admin: actor} do
    parent = self()

    blocking =
      session_async(fn ->
        Repo.transaction(fn ->
          {:ok, _} = Castmill.Networks.block_user(user.id, network.id, actor.id, "Spam")
          send(parent, :blocked)
          receive do: (:commit -> :ok)
        end)
      end)

    assert_receive :blocked, 5_000

    promotion =
      session_async(fn ->
        Castmill.Networks.set_network_role(user.id, network.id, :manager, actor.id)
      end)

    await_waiting(promotion)
    send(blocking.pid, :commit)

    assert {:ok, :ok} = Task.await(blocking, 5_000)
    assert {:error, :blocked} = Task.await(promotion, 5_000)
    assert Castmill.Networks.network_role(user.id, network.id) == :member
  end

  test "blocking a user who is promoted meanwhile is refused",
       %{network: network, co_admin: user, staff_admin: actor} do
    parent = self()

    promoting =
      session_async(fn ->
        Repo.transaction(fn ->
          {:ok, _} = Castmill.Networks.set_network_role(user.id, network.id, :manager, actor.id)
          send(parent, :promoted)
          receive do: (:commit -> :ok)
        end)
      end)

    assert_receive :promoted, 5_000

    blocking =
      session_async(fn ->
        Castmill.Networks.block_user(user.id, network.id, actor.id, "Spam")
      end)

    await_waiting(blocking)
    send(promoting.pid, :commit)

    assert {:ok, :ok} = Task.await(promoting, 5_000)
    assert {:error, :staff} = Task.await(blocking, 5_000)
    assert is_nil(Repo.get!(Castmill.Accounts.User, user.id).blocked_at)
  end

  defp membership_id(user, network) do
    Repo.one!(
      from(nu in Castmill.Networks.NetworksUsers,
        where: nu.user_id == ^user.id and nu.network_id == ^network.id,
        select: nu.id
      )
    )
  end

  # Grant creation locks the organization before it deletes an expired
  # membership, as organization deletion locks the organization before its
  # memberships: one waits for the other instead of deadlocking.
  test "a grant replacing an expired membership while the organization is deleted does not deadlock",
       %{organization: org, manager: manager} do
    {:ok, _} = Organizations.add_user(org.id, manager.id, :editor)
    past = DateTime.utc_now() |> DateTime.add(-60) |> DateTime.truncate(:second)

    from(ou in OrganizationsUsers,
      where: ou.organization_id == ^org.id and ou.user_id == ^manager.id
    )
    |> Repo.update_all(set: [expires_at: past])

    parent = self()

    # The deletion holds the organization row while the grant starts.
    deleting =
      session_async(fn ->
        Repo.transaction(fn ->
          Repo.one!(
            from(o in Castmill.Organizations.Organization,
              where: o.id == ^org.id,
              lock: "FOR UPDATE"
            )
          )

          send(parent, :held)
          receive do: (:continue -> :ok)
          Organizations.remove_organization(org)
        end)
      end)

    assert_receive :held, 5_000
    granting = session_async(fn -> SupportAccess.grant(org, manager, actor_id: manager.id) end)
    await_waiting(granting)
    send(deleting.pid, :continue)

    assert {:ok, %{deleted: _}} = Task.await(deleting, 5_000)
    assert {:error, :not_found} = Task.await(granting, 5_000)
    refute Repo.exists?(from(g in SupportGrant, where: g.user_id == ^manager.id))
  end

  # Losing staff status and losing the grants commit together: while a grant
  # is held by another transaction, the change waits with the user still
  # staff instead of committing first and leaving a regular network member
  # with organization access.
  defp leave_staff(:demotion, user_id, network_id),
    do: Castmill.Networks.set_network_role(user_id, network_id, :member)

  defp leave_staff(:removal, user_id, network_id),
    do: Castmill.Networks.remove_user_from_network(user_id, network_id)

  for change <- [:demotion, :removal] do
    test "a #{change} from the network ends the user's grants in the same transaction",
         %{organization: org, manager: manager, network: network} do
      {:ok, grant} = SupportAccess.grant(org, manager, actor_id: manager.id)
      parent = self()

      holding =
        session_async(fn ->
          Repo.transaction(fn ->
            Repo.one!(from(g in SupportGrant, where: g.id == ^grant.id, lock: "FOR UPDATE"))
            send(parent, :held)
            receive do: (:release -> :ok)
          end)
        end)

      assert_receive :held, 5_000
      changing = session_async(fn -> leave_staff(unquote(change), manager.id, network.id) end)
      await_waiting(changing)

      assert Castmill.Networks.network_role(manager.id, network.id) == :manager
      send(holding.pid, :release)

      assert {:ok, _} = Task.await(holding, 5_000)
      assert {:ok, _} = Task.await(changing, 5_000)
      assert Castmill.Networks.network_role(manager.id, network.id) in [:member, nil]
      assert %{status: "ended", end_reason: "staff_removed"} = Repo.get!(SupportGrant, grant.id)
      assert Organizations.get_organizations_user(org.id, manager.id) == nil
    end

    # Deleting the account takes the user's network membership rows before
    # their grants, the order a staff change takes them in: with a grant
    # held, the deletion waits first and the staff change queues behind it
    # on the membership row instead of deadlocking on the grant.
    test "a #{change} racing the user's account deletion does not deadlock",
         %{organization: org, manager: manager, network: network} do
      {:ok, grant} = SupportAccess.grant(org, manager, actor_id: manager.id)
      parent = self()

      holding =
        session_async(fn ->
          Repo.transaction(fn ->
            Repo.one!(from(g in SupportGrant, where: g.id == ^grant.id, lock: "FOR UPDATE"))
            send(parent, :held)
            receive do: (:release -> :ok)
          end)
        end)

      assert_receive :held, 5_000
      deleting = session_async(fn -> Castmill.Accounts.delete_user(manager.id) end)
      await_waiting(deleting)
      changing = session_async(fn -> leave_staff(unquote(change), manager.id, network.id) end)
      await_waiting([deleting, changing])
      send(holding.pid, :release)

      assert {:ok, _} = Task.await(holding, 5_000)
      assert {:ok, _} = Task.await(deleting, 5_000)
      assert {:error, _} = Task.await(changing, 5_000)
      assert %{status: "ended", end_reason: "account_deleted"} = Repo.get!(SupportGrant, grant.id)
      assert Organizations.get_organizations_user(org.id, manager.id) == nil
    end
  end

  # The sweeper locks an expired membership and then revokes the team
  # invitations; removing the member must take the membership first too.
  test "removing an expired member while the sweeper deletes the membership does not deadlock",
       %{organization: org, manager: member, network: network} do
    other = organization_fixture(%{network: network, name: "Other #{System.unique_integer()}"})
    {:ok, _} = Organizations.add_user(org.id, member.id, :manager)
    {:ok, _} = Organizations.add_user(other.id, member.id, :member)

    membership =
      from(ou in OrganizationsUsers,
        where: ou.organization_id == ^org.id and ou.user_id == ^member.id
      )

    now = DateTime.utc_now() |> DateTime.truncate(:second)

    Repo.update_all(membership,
      set: [
        expires_at: DateTime.add(now, -60),
        inserted_at: now |> DateTime.add(-3600) |> DateTime.to_naive()
      ]
    )

    team = team_fixture(%{organization_id: org.id, name: "Ops"})
    {:ok, token} = Teams.add_invitation_to_team(org.id, team.id, member.email)

    from(i in Teams.Invitation, where: i.token == ^token)
    |> Repo.update_all(set: [inserted_at: now |> DateTime.add(-120) |> DateTime.to_naive()])

    parent = self()

    sweeper =
      session_async(fn ->
        rescue_db_error(fn ->
          Repo.transaction(fn ->
            membership |> lock("FOR UPDATE SKIP LOCKED") |> Repo.one!()
            send(parent, :locked)
            receive do: (:go -> :ok)

            Organizations.delete_membership(org.id, member.id,
              revoke_team_invitations_sent: :membership
            )
          end)
        end)
      end)

    assert_receive :locked, 5_000

    removal =
      session_async(fn ->
        rescue_db_error(fn -> Organizations.remove_user(org.id, member.id) end)
      end)

    await_waiting(removal)
    send(sweeper.pid, :go)

    assert {:ok, 1} = Task.await(sweeper, 10_000)
    assert {:ok, _} = Task.await(removal, 10_000)
    refute Repo.exists?(membership)
    assert {:error, "Invalid token"} = Teams.accept_invitation(token, member.id)
  end

  defp rescue_db_error(fun) do
    fun.()
  rescue
    error in Postgrex.Error -> {:error, error.postgres.code}
  end
end

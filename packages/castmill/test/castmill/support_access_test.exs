defmodule Castmill.SupportAccessTest do
  use Castmill.DataCase

  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.TeamsFixtures
  import Castmill.MediasFixtures

  alias Castmill.{Accounts, Networks, Notifications, Organizations, Quotas, SupportAccess, Teams}
  alias Castmill.Authorization.ResourceAccess
  alias Castmill.Notifications.Notification
  alias Castmill.Organizations.OrganizationsUsers
  alias Castmill.Protocol.Access
  alias Castmill.SupportAccess.{SupportGrant, SupportGrantEvent}

  setup do
    network = network_fixture()
    organization = organization_fixture(%{network_id: network.id, name: "Customer"})
    customer = user_fixture(%{network_id: network.id})
    {:ok, _} = Organizations.add_user(organization.id, customer.id, :admin)
    manager = user_fixture(%{network_id: network.id, network_role: :manager})
    network_admin = user_fixture(%{network_id: network.id, network_role: :admin})

    %{
      network: network,
      organization: organization,
      customer: customer,
      manager: manager,
      network_admin: network_admin
    }
  end

  defp grant!(organization, user, opts \\ []) do
    {:ok, grant} =
      SupportAccess.grant(organization, user, Keyword.put_new(opts, :actor_id, user.id))

    grant
  end

  # Moves a grant (and its membership) to the past without running the sweeper.
  defp expire!(grant) do
    past = DateTime.utc_now() |> DateTime.add(-60) |> DateTime.truncate(:second)

    from(g in SupportGrant, where: g.id == ^grant.id) |> Repo.update_all(set: [expires_at: past])

    from(ou in OrganizationsUsers, where: ou.support_grant_id == ^grant.id)
    |> Repo.update_all(set: [expires_at: past])

    Repo.get!(SupportGrant, grant.id)
  end

  defp onboardable(user, org),
    do: SupportAccess.onboardable_organization_ids(user.id, org.network_id)

  defp events(grant), do: grant.id |> SupportAccess.list_events() |> Enum.map(& &1.event)

  describe "grant/3" do
    test "creates an active grant, a support membership and an event", %{
      organization: org,
      manager: manager
    } do
      grant = grant!(org, manager, origin: :onboarding, days: 5)

      assert %SupportGrant{status: "active", role: :manager, origin: "onboarding"} = grant
      assert grant.user_name == manager.name and grant.organization_name == "Customer"
      assert DateTime.diff(grant.expires_at, grant.starts_at) == 5 * 86_400

      membership = Organizations.get_organizations_user(org.id, manager.id)
      assert membership.support_grant_id == grant.id
      assert membership.expires_at == grant.expires_at
      assert membership.role == :manager
      assert Organizations.get_user_role(org.id, manager.id) == :manager
      refute Organizations.is_admin?(org.id, manager.id)
      assert events(grant) == ["activated"]
      assert SupportAccess.active_grant(org.id, manager.id).id == grant.id

      assert Repo.exists?(
               from(n in Notification,
                 where: n.organization_id == ^org.id and n.type == "support_access_granted"
               )
             )
    end

    test "clamps the duration to the network's limits", %{organization: org, manager: manager} do
      assert SupportAccess.limits(org.network_id) == %{default_days: 14, max_days: 30}
      grant = grant!(org, manager, days: 365)
      assert DateTime.diff(grant.expires_at, grant.starts_at) == 30 * 86_400

      assert SupportAccess.clamp_days(nil, org.network_id) == 14
      assert SupportAccess.clamp_days("0", org.network_id) == 1
      assert SupportAccess.clamp_days("7", org.network_id) == 7
      assert SupportAccess.clamp_days("x", org.network_id) == 14
    end

    test "never grants admin", %{organization: org, manager: manager} do
      assert {:error, :invalid_role} = SupportAccess.grant(org, manager, role: :admin)
      assert {:error, :invalid_role} = SupportAccess.grant(org, manager, role: :nope)
      refute SupportGrant.allowed_role?(:admin)
      assert SupportGrant.allowed_role?(:guest)
      assert {:ok, %{role: :editor}} = SupportAccess.grant(org, manager, role: :editor)
    end

    test "only staff of the organization's network", %{organization: org, customer: customer} do
      member = user_fixture(%{network_id: org.network_id})
      other_network = network_fixture()
      outsider = user_fixture(%{network_id: other_network.id, network_role: :admin})

      assert {:error, :not_staff} = SupportAccess.grant(org, member)
      assert {:error, :not_staff} = SupportAccess.grant(org, outsider)
      refute Networks.is_network_member?(outsider.id, org.network_id)

      # A permanent member is never replaced by a grant
      {:ok, _} = Networks.set_network_role(customer.id, org.network_id, :manager)
      assert {:error, :already_member} = SupportAccess.grant(org, customer)
    end

    test "a second grant while one is active is refused", %{organization: org, manager: manager} do
      grant!(org, manager)
      assert {:error, :already_member} = SupportAccess.grant(org, manager)
    end

    test "rejoining before the sweeper runs ends the expired grant first", %{
      organization: org,
      manager: manager
    } do
      old = org |> grant!(manager) |> expire!()

      assert {:ok, new} = SupportAccess.grant(org, manager, actor_id: manager.id)
      assert %{status: "ended", end_reason: "expired"} = Repo.get!(SupportGrant, old.id)
      assert events(old) == ["activated", "expired"]
      assert Organizations.get_organizations_user(org.id, manager.id).support_grant_id == new.id

      assert Repo.exists?(
               from(n in Notification,
                 where: n.user_id == ^manager.id and n.type == "support_access_ended"
               )
             )
    end

    test "keeps team memberships and access grants the user holds without a membership", %{
      organization: org,
      manager: manager
    } do
      team = team_fixture(%{organization_id: org.id})
      {:ok, _} = Teams.add_user_to_team(team.id, manager.id, :member)
      Organizations.give_access(org.id, manager.id, "medias", "read")

      grant!(org, manager)

      assert Repo.exists?(
               from(tu in Teams.TeamsUsers,
                 where: tu.team_id == ^team.id and tu.user_id == ^manager.id
               )
             )

      assert Organizations.has_access(org.id, manager.id, "medias", "read")
    end

    test "replacing an expired grant removes what its membership gave", %{
      organization: org,
      manager: manager
    } do
      old = grant!(org, manager)
      team = team_fixture(%{organization_id: org.id})
      {:ok, _} = Teams.add_user_to_team(team.id, manager.id, :member)
      Organizations.give_access(org.id, manager.id, "medias", "read")
      expire!(old)

      grant!(org, manager)

      refute Repo.exists?(
               from(tu in Teams.TeamsUsers,
                 where: tu.team_id == ^team.id and tu.user_id == ^manager.id
               )
             )

      refute Organizations.has_access(org.id, manager.id, "medias", "read")
    end

    # The dashboard blocks on pending onboarding, which only admins may
    # complete: support staff would be locked out of the organization.
    test "pending onboarding is listed only to the organization's admins", %{
      organization: org,
      customer: customer,
      manager: manager
    } do
      {:ok, _} = Organizations.update_organization(org, %{onboarding_completed: false})
      grant!(org, manager)

      onboarded? = fn user ->
        [listed] = Organizations.list_user_organizations(user.id, org.network_id)
        listed.onboarding_completed
      end

      refute onboarded?.(customer)
      assert onboarded?.(manager)
    end
  end

  describe "expiry" do
    test "an expired support membership gives nothing before the sweeper runs", %{
      organization: org,
      manager: manager
    } do
      media = media_fixture(%{organization_id: org.id})
      grant = org |> grant!(manager) |> expire!()

      assert grant.status == "active"
      refute Organizations.get_user_role(org.id, manager.id)

      assert {:ok, false} =
               ResourceAccess.check_resource_access(manager.id, org.id, :medias, :list)

      assert {:ok, false} = Access.canAccess(org, manager, :read)
      assert {:ok, false} = Castmill.Resources.canAccessResource(media, manager, :show)
      refute org.id in Enum.map(Organizations.list_user_organizations(manager.id), & &1.id)

      refute Enum.any?(
               Organizations.list_users(%{organization_id: org.id}),
               &(&1.user_id == manager.id)
             )
    end

    test "the sweeper ends due grants once, removes teams and notifies", %{
      organization: org,
      manager: manager
    } do
      grant = grant!(org, manager)
      team = team_fixture(%{organization_id: org.id})
      {:ok, _} = Teams.add_user_to_team(team.id, manager.id, :member)
      Phoenix.PubSub.subscribe(Castmill.PubSub, "users:#{manager.id}")
      expire!(grant)

      assert %{grants: 1} = SupportAccess.expire_due()
      assert %{grants: 0, memberships: 0} = SupportAccess.sweep()

      ended = Repo.get!(SupportGrant, grant.id)
      assert %{status: "ended", end_reason: "expired", ended_by_id: nil} = ended
      assert events(grant) == ["activated", "expired"]

      refute Repo.exists?(
               from(ou in OrganizationsUsers,
                 where: ou.organization_id == ^org.id and ou.user_id == ^manager.id
               )
             )

      refute Repo.exists?(
               from(tu in Teams.TeamsUsers,
                 where: tu.team_id == ^team.id and tu.user_id == ^manager.id
               )
             )

      org_id = org.id
      assert_receive {:membership_ended, ^org_id}

      assert Repo.exists?(
               from(n in Notification,
                 where: n.organization_id == ^org.id and n.type == "support_access_ended"
               )
             )
    end

    test "the sweeper deletes expired memberships of time-limited invitations", %{
      organization: org
    } do
      user = user_fixture(%{network_id: org.network_id})
      past = DateTime.utc_now() |> DateTime.add(-60) |> DateTime.truncate(:second)
      {:ok, _} = Organizations.add_user(org.id, user.id, :member)

      from(ou in OrganizationsUsers, where: ou.user_id == ^user.id)
      |> Repo.update_all(set: [expires_at: past])

      assert %{memberships: 1} = SupportAccess.expire_due()
      refute Repo.exists?(from(ou in OrganizationsUsers, where: ou.user_id == ^user.id))
    end

    test "the sweeper job runs the sweep", %{organization: org, manager: manager} do
      grant = org |> grant!(manager) |> expire!()

      assert :ok =
               Castmill.Workers.SupportAccessExpiry.process(%BullMQ.Job{
                 id: "1",
                 name: "support_access_expiry",
                 data: %{},
                 queue_name: "maintenance"
               })

      assert Repo.get!(SupportGrant, grant.id).status == "ended"
    end
  end

  describe "end_grant/3" do
    test "works on the user's last organization and only once", %{
      organization: org,
      manager: manager,
      customer: customer
    } do
      grant = grant!(org, manager)

      assert {:ok, %{end_reason: "revoked"}} =
               SupportAccess.end_grant(grant, :revoked, customer.id)

      assert {:error, :not_active} = SupportAccess.end_grant(grant, :revoked, customer.id)
      refute Organizations.get_user_role(org.id, manager.id)
      assert Accounts.get_user(manager.id)
      assert events(grant) == ["activated", "revoked"]

      # The support person is told (in the app) that someone else ended it
      assert Repo.exists?(
               from(n in Notification,
                 where: n.user_id == ^manager.id and n.type == "support_access_ended"
               )
             )
    end

    test "remove_user/3 ends the grant of a support member", %{
      organization: org,
      manager: manager,
      customer: customer
    } do
      grant = grant!(org, manager)
      assert {:ok, _} = Organizations.remove_user(org.id, manager.id, actor_id: customer.id)
      assert %{end_reason: "revoked"} = Repo.get!(SupportGrant, grant.id)

      grant = grant!(org, manager)
      assert {:ok, _} = Organizations.remove_user(org.id, manager.id, actor_id: manager.id)
      assert %{end_reason: "left"} = Repo.get!(SupportGrant, grant.id)
    end

    test "remove_user/3 needs the right to end the grant", %{organization: org, manager: manager} do
      grant = grant!(org, manager)

      # An admin whose own membership is time-limited may not revoke it
      temporary_admin = user_fixture(%{network_id: org.network_id})
      {:ok, _} = Organizations.add_user(org.id, temporary_admin.id, :admin)

      from(ou in OrganizationsUsers, where: ou.user_id == ^temporary_admin.id)
      |> Repo.update_all(set: [expires_at: DateTime.add(DateTime.utc_now(), 3600)])

      assert {:error, :forbidden} =
               Organizations.remove_user(org.id, manager.id, actor_id: temporary_admin.id)

      assert {:error, :forbidden} = Organizations.remove_user(org.id, manager.id, actor_id: nil)
      assert Repo.get!(SupportGrant, grant.id).status == "active"

      # Trusted callers (no actor) revoke it
      assert {:ok, _} = Organizations.remove_user(org.id, manager.id)
      assert %{end_reason: "revoked", ended_by_id: nil} = Repo.get!(SupportGrant, grant.id)
    end

    test "a grant swept after the user became a member again keeps the membership", %{
      organization: org,
      manager: manager
    } do
      grant = org |> grant!(manager) |> expire!()
      {:ok, token} = Organizations.invite_user(org.id, manager.email, :editor)
      assert {:ok, _} = Organizations.accept_invitation(token, manager.id)
      Phoenix.PubSub.subscribe(Castmill.PubSub, "users:#{manager.id}")

      assert %{grants: 1} = SupportAccess.expire_due()
      assert %{end_reason: "expired"} = Repo.get!(SupportGrant, grant.id)
      assert Organizations.get_user_role(org.id, manager.id) == :editor
      refute_receive {:membership_ended, _}
    end

    test "remove_user/3 ends the grant of an expired, unswept support member", %{
      organization: org,
      manager: manager,
      customer: customer
    } do
      grant = org |> grant!(manager) |> expire!()

      assert {:ok, _} = Organizations.remove_user(org.id, manager.id, actor_id: customer.id)
      assert %{status: "ended", end_reason: "revoked"} = Repo.get!(SupportGrant, grant.id)
      refute Repo.get_by(OrganizationsUsers, organization_id: org.id, user_id: manager.id)
    end

    test "remove_user/3 removes a member whose expired support membership was replaced", %{
      organization: org,
      manager: manager,
      customer: customer
    } do
      other = organization_fixture(%{network_id: org.network_id})
      {:ok, _} = Organizations.add_user(other.id, manager.id, :member)
      grant = org |> grant!(manager) |> expire!()
      {:ok, token} = Organizations.invite_user(org.id, manager.email, :editor)
      assert {:ok, _} = Organizations.accept_invitation(token, manager.id)

      assert {:ok, _} = Organizations.remove_user(org.id, manager.id, actor_id: customer.id)
      refute Repo.get_by(OrganizationsUsers, organization_id: org.id, user_id: manager.id)
      # The stale grant is left to the sweeper, which keeps nothing alive.
      assert Repo.get!(SupportGrant, grant.id).status == "active"
    end

    test "ending a stale grant keeps the membership that replaced it", %{
      organization: org,
      manager: manager
    } do
      grant = org |> grant!(manager) |> expire!()
      {:ok, token} = Organizations.invite_user(org.id, manager.email, :editor)
      assert {:ok, _} = Organizations.accept_invitation(token, manager.id)

      assert {:ok, _} = SupportAccess.end_grant(grant, :revoked, nil)
      assert Organizations.get_user_role(org.id, manager.id) == :editor
    end

    test "update_role/3 keeps a support member's role", %{organization: org, manager: manager} do
      grant!(org, manager)
      assert {:error, :support_member} = Organizations.update_role(org.id, manager.id, :admin)
    end
  end

  describe "pending invitations when access ends" do
    setup %{organization: org} do
      %{team: team_fixture(%{organization_id: org.id, name: "Ops"})}
    end

    defp end_access(:revoked, grant), do: SupportAccess.end_grant(grant, :revoked, nil)

    defp end_access(:removed, grant),
      do: Organizations.remove_user(grant.organization_id, grant.user_id)

    defp end_access(:swept, grant) do
      expire!(grant)
      %{grants: 1} = SupportAccess.expire_due()
      {:ok, :swept}
    end

    for how <- [:revoked, :removed, :swept] do
      test "are revoked when the grant ends (#{how})", %{
        organization: org,
        manager: manager,
        team: team
      } do
        grant = grant!(org, manager)
        {:ok, team_token} = Teams.add_invitation_to_team(org.id, team.id, manager.email)

        # Sent while the grant was live (the sweep moves its end to the past).
        started = DateTime.utc_now() |> DateTime.add(-7200) |> DateTime.truncate(:second)

        from(g in SupportGrant, where: g.id == ^grant.id)
        |> Repo.update_all(set: [starts_at: started])

        grant = Repo.get!(SupportGrant, grant.id)
        sent = DateTime.add(started, 3600)
        Repo.update_all(Teams.Invitation, set: [inserted_at: sent])

        assert {:ok, _} = end_access(unquote(how), grant)

        assert {:error, "Invalid token"} = Teams.accept_invitation(team_token, manager.id)
        refute Teams.user_in_team?(team.id, manager.email)
      end
    end

    test "sent before the grant are kept", %{organization: org, manager: manager, team: team} do
      {:ok, team_token} = Teams.add_invitation_to_team(org.id, team.id, manager.email)
      {:ok, org_token} = Organizations.invite_user(org.id, manager.email, :editor)
      before = DateTime.utc_now() |> DateTime.add(-60) |> DateTime.truncate(:second)
      Repo.update_all(Teams.Invitation, set: [inserted_at: before])
      Repo.update_all(Castmill.Organizations.OrganizationsInvitation, set: [inserted_at: before])

      grant = grant!(org, manager)
      assert {:ok, _} = SupportAccess.end_grant(grant, :revoked, nil)

      assert {:ok, _} = Teams.accept_invitation(team_token, manager.id)
      assert Teams.user_in_team?(team.id, manager.email)
      assert {:ok, _} = Organizations.accept_invitation(org_token, manager.id)
      assert Organizations.get_user_role(org.id, manager.id) == :editor
    end

    test "sent after the grant expired are kept", %{
      organization: org,
      manager: manager,
      team: team
    } do
      org |> grant!(manager) |> expire!()
      {:ok, token} = Teams.add_invitation_to_team(org.id, team.id, manager.email)
      assert %{grants: 1} = SupportAccess.expire_due()

      assert {:ok, _} = Teams.accept_invitation(token, manager.id)
      assert Teams.user_in_team?(team.id, manager.email)
    end

    # Moves a time-limited membership to the past: it started `started_ago`
    # seconds ago and expired a minute ago. Returns when it expired.
    defp expire_membership!(org, user, started_ago) do
      now = DateTime.utc_now() |> DateTime.truncate(:second)
      past = DateTime.add(now, -60)

      from(ou in OrganizationsUsers,
        where: ou.organization_id == ^org.id and ou.user_id == ^user.id
      )
      |> Repo.update_all(
        set: [
          expires_at: past,
          inserted_at: now |> DateTime.add(-started_ago) |> DateTime.to_naive()
        ]
      )

      past
    end

    defp invite_to_new_team!(org, user, sent_at) do
      team =
        team_fixture(%{organization_id: org.id, name: "T#{System.unique_integer([:positive])}"})

      {:ok, token} = Teams.add_invitation_to_team(org.id, team.id, user.email)

      from(i in Teams.Invitation, where: i.token == ^token)
      |> Repo.update_all(set: [inserted_at: DateTime.to_naive(sent_at)])

      {team, token}
    end

    test "sent while a time-limited membership lasted are revoked by the sweeper", %{
      organization: org
    } do
      member = user_fixture(%{network_id: org.network_id})
      {:ok, _} = Organizations.add_user(org.id, member.id, :manager)
      expired = expire_membership!(org, member, 3600)

      {_, earlier} = invite_to_new_team!(org, member, DateTime.add(expired, -7200))
      {during_team, during} = invite_to_new_team!(org, member, DateTime.add(expired, -60))
      {_, later} = invite_to_new_team!(org, member, DateTime.add(expired, 30))

      assert %{memberships: 1} = SupportAccess.expire_due()
      assert {:error, "Invalid token"} = Teams.accept_invitation(during, member.id)
      refute Teams.user_in_team?(during_team.id, member.email)
      # Sent before the membership started or after it expired: kept.
      assert {:ok, _} = Teams.accept_invitation(earlier, member.id)
      assert {:ok, _} = Teams.accept_invitation(later, member.id)
    end

    test "of an expired membership are revoked when a grant replaces it", %{
      organization: org,
      manager: manager
    } do
      {:ok, _} = Organizations.add_user(org.id, manager.id, :manager)
      expired = expire_membership!(org, manager, 3600)
      {team, token} = invite_to_new_team!(org, manager, DateTime.add(expired, -60))

      grant = grant!(org, manager)
      assert {:ok, _} = SupportAccess.end_grant(grant, :revoked, nil)

      assert {:error, "Invalid token"} = Teams.accept_invitation(token, manager.id)
      refute Teams.user_in_team?(team.id, manager.email)
    end

    test "of an expired membership are revoked when an invitation replaces it", %{
      organization: org
    } do
      member = user_fixture(%{network_id: org.network_id})
      {:ok, _} = Organizations.add_user(org.id, member.id, :manager)
      expired = expire_membership!(org, member, 3600)
      {team, token} = invite_to_new_team!(org, member, DateTime.add(expired, -60))

      {:ok, org_token} = Organizations.invite_user(org.id, member.email, :editor)
      assert {:ok, _} = Organizations.accept_invitation(org_token, member.id)

      assert {:error, "Invalid token"} = Teams.accept_invitation(token, member.id)
      refute Teams.user_in_team?(team.id, member.email)
    end

    # The window cleanup revokes starts at the membership's `inserted_at`,
    # compared with team invitations stamped by the database clock.
    test "are judged against memberships stamped with the database clock" do
      assert {[:inserted_at, :updated_at], {Repo, :db_now, []}} in OrganizationsUsers.__schema__(
               :autogenerate
             )
    end

    # Cleanup finds the invitations addressed to the user by the email they
    # have when access ends. An email change takes the pending invitations
    # sent to the old email with it, so changing it back after access ended
    # brings none back, whoever sent them.
    test "cannot be accepted after an email change and back", %{
      organization: org,
      manager: manager,
      customer: customer,
      team: team
    } do
      grant = grant!(org, manager)
      original = manager.email

      other_team = team_fixture(%{organization_id: org.id, name: "Other"})

      invitations =
        for {inviter, team} <- [{manager, team}, {customer, other_team}] do
          {:ok, token} =
            Teams.add_invitation_to_team(org.id, team.id, String.upcase(original), :member,
              invited_by: inviter.id
            )

          {team, token}
        end

      {:ok, renamed} = Accounts.update_user(manager, %{email: "renamed-#{original}"})
      assert {:ok, _} = SupportAccess.end_grant(grant, :revoked, nil)
      {:ok, _} = Accounts.update_user(renamed, %{email: original})

      for {team, token} <- invitations do
        assert {:error, "Invalid token"} = Teams.accept_invitation(token, manager.id)
        refute Teams.user_in_team?(team.id, original)
      end
    end

    test "can only be accepted by the account with the email they were sent to", %{
      organization: org,
      customer: customer,
      team: team
    } do
      member = user_fixture(%{network_id: org.network_id})
      other = user_fixture(%{network_id: org.network_id})

      {:ok, token} =
        Teams.add_invitation_to_team(org.id, team.id, member.email, :member,
          invited_by: customer.id
        )

      {:ok, org_token} = Organizations.invite_user(org.id, member.email, :editor)

      assert {:error, :email_mismatch} = Teams.accept_invitation(token, other.id)
      assert {:error, :email_mismatch} = Organizations.accept_invitation(org_token, other.id)
      refute Teams.user_in_team?(team.id, other.email)
      refute Organizations.get_organizations_user(org.id, other.id)

      # A change of case only keeps them; another change takes them away.
      {:ok, member} = Accounts.update_user(member, %{email: String.upcase(member.email)})
      assert {:ok, _} = Teams.accept_invitation(token, member.id)
      assert {:ok, _} = Organizations.accept_invitation(org_token, member.id)

      {:ok, other_token} = Organizations.invite_user(org.id, other.email, :editor)
      {:ok, renamed} = Accounts.update_user(other, %{email: "renamed-#{other.email}"})
      {:ok, _} = Accounts.update_user(renamed, %{email: other.email})
      assert {:error, "Invalid token"} = Organizations.accept_invitation(other_token, other.id)
    end

    test "sent by someone else to the user can be accepted", %{
      organization: org,
      customer: customer,
      team: team
    } do
      member = user_fixture(%{network_id: org.network_id})

      {:ok, token} =
        Teams.add_invitation_to_team(org.id, team.id, member.email, :member,
          invited_by: customer.id
        )

      assert {:ok, _} = Teams.accept_invitation(token, member.id)
      assert Teams.user_in_team?(team.id, member.email)
    end

    # Support members and network managers' team invitations give staff
    # without a permanent membership no standalone team access.
    test "sent by a support member or network manager cannot be accepted by network staff", %{
      organization: org,
      manager: manager,
      network_admin: network_admin,
      team: team
    } do
      grant!(org, manager)
      other_manager = user_fixture(%{network_id: org.network_id, network_role: :manager})
      permanent_manager = user_fixture(%{network_id: org.network_id, network_role: :manager})
      {:ok, _} = Organizations.add_user(org.id, permanent_manager.id, :admin)

      for {inviter, staff} <- [
            {manager, other_manager},
            {manager, network_admin},
            {permanent_manager, other_manager}
          ] do
        {:ok, token} =
          Teams.add_invitation_to_team(org.id, team.id, staff.email, :member,
            invited_by: inviter.id
          )

        assert {:error, :staff_invitee} = Teams.accept_invitation(token, staff.id)
        refute Teams.user_in_team?(team.id, staff.email)
        Repo.delete_all(from(i in Teams.Invitation, where: i.token == ^token))
      end

      member = user_fixture(%{network_id: org.network_id})

      {:ok, token} =
        Teams.add_invitation_to_team(org.id, team.id, member.email, :member,
          invited_by: manager.id
        )

      assert {:ok, _} = Teams.accept_invitation(token, member.id)
      assert Teams.user_in_team?(team.id, member.email)
    end

    # A temporary membership ends, so it does not count as permanent.
    test "cannot be accepted by network staff with a temporary membership", %{
      organization: org,
      manager: manager,
      network_admin: network_admin,
      team: team
    } do
      grant!(org, manager)
      expires_at = DateTime.utc_now() |> DateTime.add(3600) |> DateTime.truncate(:second)

      {:ok, _} =
        Repo.insert(%OrganizationsUsers{
          organization_id: org.id,
          user_id: network_admin.id,
          role: :admin,
          expires_at: expires_at
        })

      {:ok, token} =
        Teams.add_invitation_to_team(org.id, team.id, network_admin.email, :member,
          invited_by: manager.id
        )

      assert {:error, :staff_invitee} = Teams.accept_invitation(token, network_admin.id)
      refute Teams.user_in_team?(team.id, network_admin.email)

      # Once permanent, the same invitation can be accepted
      from(ou in OrganizationsUsers,
        where: ou.organization_id == ^org.id and ou.user_id == ^network_admin.id
      )
      |> Repo.update_all(set: [expires_at: nil])

      assert {:ok, _} = Teams.accept_invitation(token, network_admin.id)
      assert Teams.user_in_team?(team.id, network_admin.email)
    end

    # Staff of an organization they belong to permanently, such as the
    # operator's own, add each other to teams.
    test "can be accepted by network staff with a permanent membership", %{
      organization: org,
      manager: manager,
      network_admin: network_admin,
      team: team
    } do
      grant!(org, manager)
      {:ok, _} = Organizations.add_user(org.id, network_admin.id, :admin)
      permanent_manager = user_fixture(%{network_id: org.network_id, network_role: :manager})
      {:ok, _} = Organizations.add_user(org.id, permanent_manager.id, :member)

      # A support member's invitation, to staff with a permanent membership
      {:ok, token} =
        Teams.add_invitation_to_team(org.id, team.id, network_admin.email, :member,
          invited_by: manager.id
        )

      assert %Teams.Invitation{excludes_staff: true} = Teams.get_invitation(token)
      assert {:ok, _} = Teams.accept_invitation(token, network_admin.id)
      assert Teams.user_in_team?(team.id, network_admin.email)

      # A network admin's invitation does not exclude staff
      {:ok, token} =
        Teams.add_invitation_to_team(org.id, team.id, manager.email, :member,
          invited_by: network_admin.id
        )

      assert %Teams.Invitation{excludes_staff: false} = Teams.get_invitation(token)
      assert {:ok, _} = Teams.accept_invitation(token, manager.id)
      assert Teams.user_in_team?(team.id, manager.email)

      # A support member's invitation, to a manager with a permanent membership
      {:ok, token} =
        Teams.add_invitation_to_team(org.id, team.id, permanent_manager.email, :member,
          invited_by: manager.id
        )

      assert {:ok, _} = Teams.accept_invitation(token, permanent_manager.id)
      assert Teams.user_in_team?(team.id, permanent_manager.email)
    end

    test "sent by a customer member can be accepted by network staff", %{
      organization: org,
      customer: customer,
      manager: manager,
      team: team
    } do
      {:ok, token} =
        Teams.add_invitation_to_team(org.id, team.id, manager.email, :member,
          invited_by: customer.id
        )

      assert {:ok, _} = Teams.accept_invitation(token, manager.id)
      assert Teams.user_in_team?(team.id, manager.email)
    end

    test "of a removed member are revoked", %{organization: org, customer: customer, team: team} do
      member = user_fixture(%{network_id: org.network_id})
      other = organization_fixture(%{network_id: org.network_id})
      {:ok, _} = Organizations.add_user(org.id, member.id, :manager)
      {:ok, _} = Organizations.add_user(other.id, member.id, :member)
      {:ok, token} = Teams.add_invitation_to_team(org.id, team.id, member.email)

      assert {:ok, _} = Organizations.remove_user(org.id, member.id, actor_id: customer.id)
      assert {:error, "Invalid token"} = Teams.accept_invitation(token, member.id)
      refute Teams.user_in_team?(team.id, member.email)
    end
  end

  describe "onboarding invitations" do
    defp onboard_invite(org, staff, email, role) do
      Organizations.invite_user(
        org.id,
        email,
        :admin,
        nil,
        SupportAccess.onboard_invite_opts(staff.id, org, role)
      )
    end

    # The caller was authorized with a network role that changed before the
    # invitation's locks: what it allowed (who to invite, whether to return
    # the link) followed from the old role.
    test "are refused when the sender's network role is not the one checked", %{
      organization: org,
      manager: manager
    } do
      grant!(org, manager)
      assert {:error, :unauthorized} = onboard_invite(org, manager, "new@example.com", :admin)
      assert {:ok, _} = onboard_invite(org, manager, "new@example.com", :manager)
    end

    test "cannot be accepted by their sender", %{organization: org, manager: manager} do
      grant = grant!(org, manager, origin: :onboarding)
      mailbox = "unused-#{manager.email}"
      {:ok, token} = onboard_invite(org, manager, mailbox, :manager)
      {:ok, _} = SupportAccess.end_grant(grant, :left, manager.id)
      {:ok, _} = Accounts.update_user(manager, %{email: mailbox})

      assert {:error, :own_invitation} = Organizations.accept_invitation(token, manager.id)
      assert Organizations.get_user_role(org.id, manager.id) == nil

      invitee = user_fixture(%{network_id: org.network_id, email: "invitee-#{mailbox}"})
      {:ok, token} = onboard_invite(org, manager, invitee.email, :manager)
      assert {:ok, _} = Organizations.accept_invitation(token, invitee.id)
    end

    # A manager's invitation goes to a non-staff address, but staff could
    # change their account email to it: it still gives them no membership.
    test "of a manager cannot be accepted by network staff", %{
      organization: org,
      manager: manager,
      network_admin: network_admin
    } do
      grant!(org, manager, origin: :onboarding)
      other_manager = user_fixture(%{network_id: org.network_id, network_role: :manager})

      for staff <- [other_manager, network_admin] do
        mailbox = "mailbox-#{staff.email}"
        {:ok, token} = onboard_invite(org, manager, mailbox, :manager)
        {:ok, _} = Accounts.update_user(staff, %{email: mailbox})

        assert {:error, :staff_invitee} = Organizations.accept_invitation(token, staff.id)
        assert Organizations.get_user_role(org.id, staff.id) == nil
      end

      invitee = user_fixture(%{network_id: org.network_id})
      {:ok, token} = onboard_invite(org, manager, invitee.email, :manager)
      assert {:ok, _} = Organizations.accept_invitation(token, invitee.id)
      assert Organizations.get_user_role(org.id, invitee.id) == :admin
    end

    test "of a network admin can be accepted by network staff", %{
      organization: org,
      manager: manager,
      network_admin: network_admin
    } do
      {:ok, token} = onboard_invite(org, network_admin, manager.email, :admin)
      assert {:ok, _} = Organizations.accept_invitation(token, manager.id)
    end
  end

  describe "extend/3" do
    test "extends up to the maximum from now", %{
      organization: org,
      manager: manager,
      customer: customer
    } do
      grant = grant!(org, manager, days: 10)
      assert {:ok, extended} = SupportAccess.extend(grant, 5, customer.id)
      assert DateTime.diff(extended.expires_at, grant.expires_at) == 5 * 86_400

      assert Organizations.get_organizations_user(org.id, manager.id).expires_at ==
               extended.expires_at

      assert {:ok, capped} = SupportAccess.extend(extended, 30, customer.id)

      assert DateTime.diff(capped.expires_at, capped.starts_at) in (30 * 86_400)..(30 * 86_400 + 5)

      assert {:error, :limit_reached} = SupportAccess.extend(capped, 1, customer.id)
      assert events(grant) == ["activated", "extended", "extended"]
    end

    test "the support person gets one notification when someone else extends it", %{
      organization: org,
      manager: manager,
      customer: customer
    } do
      grant = grant!(org, manager)
      unread = Notifications.count_unread_notifications(manager.id)
      customer_unread = Notifications.count_unread_notifications(customer.id)

      assert {:ok, _} = SupportAccess.extend(grant, 1, customer.id)
      assert Notifications.count_unread_notifications(manager.id) == unread + 1
      assert Notifications.count_unread_notifications(customer.id) == customer_unread + 1

      # Extending it themselves, they see the organization notification.
      assert {:ok, _} = SupportAccess.extend(grant, 1, manager.id)
      assert Notifications.count_unread_notifications(manager.id) == unread + 2
    end

    test "an expired grant cannot be extended", %{organization: org, manager: manager} do
      grant = org |> grant!(manager) |> expire!()
      assert {:error, :not_active} = SupportAccess.extend(grant, 1, nil)
      {:ok, _} = SupportAccess.end_grant(grant, :expired, nil)
      assert {:error, :not_active} = SupportAccess.extend(grant, 1, nil)
    end
  end

  describe "convert/3" do
    test "makes the support member permanent with any role", %{
      organization: org,
      manager: manager,
      customer: customer
    } do
      grant = grant!(org, manager)
      assert Quotas.get_quota_used_for_organization(org.id, OrganizationsUsers) == 1

      assert {:ok, %{end_reason: "converted"}} =
               SupportAccess.convert(grant, "admin", customer.id)

      assert %{role: :admin, expires_at: nil, support_grant_id: nil} =
               Organizations.get_organizations_user(org.id, manager.id)

      assert Quotas.get_quota_used_for_organization(org.id, OrganizationsUsers) == 2
      assert {:error, :invalid_role} = SupportAccess.convert(grant, "boss", customer.id)
      assert {:error, :not_active} = SupportAccess.convert(grant, "admin", customer.id)
    end

    test "the converted member gets one notification about it", %{
      organization: org,
      manager: manager,
      customer: customer
    } do
      grant = grant!(org, manager)
      unread = Notifications.count_unread_notifications(manager.id)
      customer_unread = Notifications.count_unread_notifications(customer.id)

      assert {:ok, _} = SupportAccess.convert(grant, "editor", customer.id)
      assert Notifications.count_unread_notifications(manager.id) == unread + 1
      assert Notifications.count_unread_notifications(customer.id) == customer_unread + 1
    end

    test "refuses an expired grant whose membership an invitation replaced", %{
      organization: org,
      manager: manager,
      customer: customer
    } do
      grant = org |> grant!(manager) |> expire!()
      {:ok, token} = Organizations.invite_user(org.id, manager.email, :editor)
      assert {:ok, _} = Organizations.accept_invitation(token, manager.id)

      assert {:error, :not_active} = SupportAccess.convert(grant, :admin, customer.id)
      assert Organizations.get_user_role(org.id, manager.id) == :editor
      assert Repo.get!(SupportGrant, grant.id).status == "active"
    end

    test "needs room in the users quota", %{organization: org, manager: manager, customer: c} do
      grant = grant!(org, manager)
      Quotas.add_quota_to_organization(org.id, :users, 1)
      assert {:error, :quota_exceeded} = SupportAccess.convert(grant, :member, c.id)
      assert Repo.get!(SupportGrant, grant.id).status == "active"
    end
  end

  describe "exclusions" do
    test "support members are not admins and do not use the users quota", %{
      organization: org,
      manager: manager,
      customer: customer
    } do
      grant!(org, manager)
      assert Quotas.get_quota_used_for_organization(org.id, OrganizationsUsers) == 1
      assert Organizations.permanent_admin?(org.id, customer.id)
      refute Organizations.permanent_admin?(org.id, manager.id)
      assert Organizations.has_permanent_admin?(org.id)
    end

    test "deleting a support person's account ends their grants", %{
      organization: org,
      manager: manager
    } do
      grant = grant!(org, manager)
      assert {:ok, _} = Accounts.delete_user(manager.id)
      ended = Repo.get!(SupportGrant, grant.id)
      assert %{status: "ended", end_reason: "account_deleted", user_id: nil} = ended
      assert ended.user_email == manager.email
      assert Organizations.get_organization(org.id)
    end

    test "an organization left with only support staff goes with its last user", %{
      organization: org,
      manager: manager,
      customer: customer
    } do
      grant = grant!(org, manager)
      assert {:ok, _} = Accounts.delete_user(customer.id)
      refute Organizations.get_organization(org.id)

      assert %{status: "ended", end_reason: "cancelled", organization_id: nil} =
               Repo.get!(SupportGrant, grant.id)
    end

    test "losing staff status ends the user's grants in the network", %{
      organization: org,
      manager: manager,
      network_admin: admin
    } do
      grant = grant!(org, manager)
      assert {:ok, _} = Networks.set_network_role(manager.id, org.network_id, :member, admin.id)
      assert %{end_reason: "staff_removed"} = Repo.get!(SupportGrant, grant.id)

      {:ok, _} = Networks.set_network_role(manager.id, org.network_id, :manager, admin.id)
      grant = grant!(org, manager)
      assert {:ok, _} = Networks.remove_user_from_network(manager.id, org.network_id)
      assert %{end_reason: "staff_removed"} = Repo.get!(SupportGrant, grant.id)
    end

    test "grants read the network role under a lock", %{
      organization: org,
      manager: manager,
      customer: customer
    } do
      assert Networks.lock_network_role(manager.id, org.network_id) == :manager
      assert Networks.lock_network_role(customer.id, org.network_id) == :member
      assert Networks.lock_network_role(Ecto.UUID.generate(), org.network_id) == nil
    end
  end

  describe "network roles" do
    test "set_network_role/5 keeps an admin and checks the actor", %{
      network: network,
      manager: manager,
      network_admin: admin
    } do
      assert Networks.network_role(manager.id, network.id) == :manager
      assert Networks.is_network_staff?(manager.id, network.id)
      refute Networks.is_network_admin?(manager.id, network.id)

      assert {:error, :actor_not_admin} =
               Networks.set_network_role(admin.id, network.id, :member, manager.id)

      assert {:error, :self} = Networks.set_network_role(admin.id, network.id, :manager, admin.id)
      assert {:error, :last_admin} = Networks.set_network_role(admin.id, network.id, :manager)
      assert {:error, :invalid_role} = Networks.set_network_role(admin.id, network.id, :owner)

      assert {:error, :not_admin} =
               Networks.demote_from_network_admin(manager.id, network.id, admin.id)

      assert {:ok, _} = Networks.promote_to_network_admin(manager.id, network.id, admin.id)
      assert {:ok, _} = Networks.demote_from_network_admin(manager.id, network.id, admin.id)
      assert Networks.network_role(manager.id, network.id) == :member

      assert [{%{id: id}, :admin}] = Networks.list_network_staff(network.id)
      assert id == admin.id
    end
  end

  describe "authorize/3" do
    test "who may do what", %{
      organization: org,
      manager: manager,
      customer: customer,
      network_admin: admin
    } do
      grant = grant!(org, manager)
      member = user_fixture(%{network_id: org.network_id})
      {:ok, _} = Organizations.add_user(org.id, member.id, :member)

      assert :ok = SupportAccess.authorize(grant, member.id, :view)
      assert :ok = SupportAccess.authorize(grant, admin.id, :view)
      assert {:ok, :left} = SupportAccess.authorize(grant, manager.id, :end)
      assert {:ok, :revoked} = SupportAccess.authorize(grant, customer.id, :end)
      assert {:ok, :revoked} = SupportAccess.authorize(grant, admin.id, :end)
      assert {:error, :forbidden} = SupportAccess.authorize(grant, member.id, :end)
      assert :ok = SupportAccess.authorize(grant, customer.id, :extend)
      assert {:error, :forbidden} = SupportAccess.authorize(grant, manager.id, :extend)
      # Network admins extend only while the organization has no permanent admin
      assert {:error, :forbidden} = SupportAccess.authorize(grant, admin.id, :extend)
      assert :ok = SupportAccess.authorize(grant, customer.id, :convert)
      assert {:error, :forbidden} = SupportAccess.authorize(grant, admin.id, :convert)

      new_org = organization_fixture(%{network_id: org.network_id})
      onboarding = grant!(new_org, manager, origin: :onboarding)
      assert :ok = SupportAccess.authorize(onboarding, admin.id, :extend)
    end

    test "managers onboard organizations they created or hold a grant in", %{
      organization: org,
      manager: manager,
      network_admin: admin
    } do
      refute SupportAccess.can_onboard?(manager.id, org)
      assert SupportAccess.can_onboard?(admin.id, org)
      grant = grant!(org, manager)
      assert SupportAccess.can_onboard?(manager.id, org)
      {:ok, _} = SupportAccess.end_grant(grant, :left, manager.id)
      refute SupportAccess.can_onboard?(manager.id, org)

      created = organization_fixture(%{network_id: org.network_id})
      onboarding = grant!(created, manager, origin: :onboarding)
      {:ok, _} = SupportAccess.end_grant(onboarding, :left, manager.id)
      assert SupportAccess.can_onboard?(manager.id, created)
      assert SupportAccess.onboardable_organization_ids(admin.id, org.network_id) == :all
      refute SupportAccess.can_onboard?(user_fixture().id, org)
    end

    test "an expired grant no longer lets a manager onboard, before the sweeper runs", %{
      organization: org,
      manager: manager,
      network_admin: admin
    } do
      grant = grant!(org, manager, actor_id: admin.id)
      assert SupportAccess.can_onboard?(manager.id, org)
      assert SupportAccess.onboardable?(onboardable(manager, org), org.id)

      expire!(grant)
      refute SupportAccess.can_onboard?(manager.id, org)
      refute SupportAccess.onboardable?(onboardable(manager, org), org.id)
      refute SupportAccess.active_grant(org.id, manager.id)
      assert SupportAccess.active_grants_by_organization(manager.id, org.network_id) == %{}
    end
  end

  test "events are append-only", %{organization: org, manager: manager} do
    grant = grant!(org, manager)

    assert_raise Postgrex.Error, ~r/append-only/, fn ->
      Repo.update_all(from(e in SupportGrantEvent, where: e.grant_id == ^grant.id),
        set: [event: "revoked"]
      )
    end
  end

  test "deleting an organization ends its grants and keeps them", %{
    organization: org,
    manager: manager
  } do
    grant = grant!(org, manager)
    {:ok, _} = Organizations.delete_organization(org)

    assert %{status: "ended", end_reason: "cancelled", organization_id: nil} =
             Repo.get!(SupportGrant, grant.id)

    assert events(grant) == ["activated", "cancelled"]
  end

  test "moving an organization to another network ends the former network's grants", %{
    organization: org,
    manager: manager,
    customer: customer
  } do
    grant = grant!(org, manager)
    other = network_fixture()
    Phoenix.PubSub.subscribe(Castmill.PubSub, "users:#{manager.id}")

    # A rename keeps them.
    assert {:ok, _} = Organizations.update_organization(org, %{name: "Customer Inc"})
    assert %{status: "active"} = Repo.get!(SupportGrant, grant.id)

    assert {:ok, %{network_id: network_id}} =
             Organizations.update_organization(org, %{network_id: other.id})

    assert network_id == other.id

    assert %{status: "ended", end_reason: "network_changed", organization_id: org_id} =
             Repo.get!(SupportGrant, grant.id)

    assert org_id == org.id
    assert events(grant) == ["activated", "network_changed"]
    assert Organizations.get_user_role(org.id, manager.id) == nil
    assert Organizations.get_user_role(org.id, customer.id) == :admin
    assert_receive {:membership_ended, ^org_id}

    # Granting with the organization as loaded before the move (staff of the
    # former network) is refused.
    other_manager = user_fixture(%{network_id: org.network_id, network_role: :manager})
    assert {:error, :not_staff} = SupportAccess.grant(org, other_manager)
    assert Organizations.get_user_role(org.id, other_manager.id) == nil
  end

  test "staff of the former network cannot join or invite after a move", %{
    organization: org,
    network_admin: network_admin
  } do
    other = network_fixture()
    {:ok, _} = Organizations.update_organization(org, %{network_id: other.id})

    # `org` is the organization as loaded before the move.
    assert {:error, :not_staff} =
             SupportAccess.staff_join(org, network_admin, org.network_id, :admin, :permanent)

    assert Organizations.get_user_role(org.id, network_admin.id) == nil

    assert {:error, :unauthorized} =
             Organizations.invite_user(
               org.id,
               "moved@example.com",
               :admin,
               nil,
               SupportAccess.onboard_invite_opts(network_admin.id, org, :admin)
             )

    # Before the move both are allowed.
    fresh = organization_fixture(%{network_id: org.network_id, name: "Fresh"})

    assert {:ok, _, nil} =
             SupportAccess.staff_join(fresh, network_admin, fresh.network_id, :admin, :permanent)

    assert {:ok, _} =
             Organizations.invite_user(
               fresh.id,
               "fresh@example.com",
               :admin,
               nil,
               SupportAccess.onboard_invite_opts(network_admin.id, fresh, :admin)
             )
  end

  test "an organization stays in its parent's network", %{
    network: network,
    organization: parent,
    manager: manager
  } do
    child =
      organization_fixture(%{network_id: network.id, name: "Child", organization_id: parent.id})

    grant!(parent, manager)
    other = network_fixture()

    # Support access to the parent reaches the child: neither may leave the
    # network on its own.
    assert {:error, %Ecto.Changeset{errors: [organization_id: _]}} =
             Organizations.update_organization(child, %{network_id: other.id})

    assert {:error, %Ecto.Changeset{errors: [network_id: _]}} =
             Organizations.update_organization(parent, %{network_id: other.id})

    assert Organizations.has_access(child.id, manager.id, "devices", :create)

    # Nor may an organization get a parent in another network.
    elsewhere = organization_fixture(%{network_id: other.id, name: "Elsewhere"})

    assert {:error, %Ecto.Changeset{errors: [organization_id: _]}} =
             Organizations.update_organization(elsewhere, %{organization_id: parent.id})

    # Detached, it moves.
    assert {:ok, _} = Organizations.update_organization(child, %{organization_id: nil})
    assert {:ok, moved} = Organizations.update_organization(child, %{network_id: other.id})
    assert moved.network_id == other.id
    refute Organizations.has_access(child.id, manager.id, "devices", :create)
  end

  test "list_for_org/1 splits active grants and history", %{
    organization: org,
    manager: manager,
    network_admin: admin
  } do
    first = grant!(org, manager)
    {:ok, _} = SupportAccess.end_grant(first, :left, manager.id)
    second = grant!(org, admin)

    assert %{active: [%{id: active_id}], history: [%{id: history_id}]} =
             SupportAccess.list_for_org(org.id)

    assert {active_id, history_id} == {second.id, first.id}
    assert SupportAccess.get_grant(org.id, first.id).id == first.id
    refute SupportAccess.get_grant(org.id, "bad")
    refute SupportAccess.active_grant("bad", manager.id)
  end
end

defmodule Castmill.TemporaryMembershipTest do
  use Castmill.DataCase

  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.TeamsFixtures
  import Castmill.MediasFixtures

  alias Castmill.{Organizations, Quotas, Teams}
  alias Castmill.Authorization.ResourceAccess
  alias Castmill.Organizations.{OrganizationsInvitation, OrganizationsUsers}
  alias Castmill.Protocol.Access

  setup do
    network = network_fixture()
    organization = organization_fixture(%{network_id: network.id})
    admin = user_fixture(%{network_id: network.id})
    user = user_fixture(%{network_id: network.id})
    {:ok, _} = Organizations.add_user(organization.id, admin.id, :admin)
    %{organization: organization, admin: admin, user: user}
  end

  test "only the supported durations or nil are valid", %{organization: organization, user: user} do
    attrs = %{organization_id: organization.id, email: user.email, token: "token", role: :member}

    for duration <- [nil, 3600, 10800, 86400, 604_800] do
      assert OrganizationsInvitation.changeset(
               %OrganizationsInvitation{},
               Map.put(attrs, :membership_duration_seconds, duration)
             ).valid?
    end

    for duration <- [0, -1, 3599, 604_801, "bad", false, true] do
      refute OrganizationsInvitation.changeset(
               %OrganizationsInvitation{},
               Map.put(attrs, :membership_duration_seconds, duration)
             ).valid?

      assert {:error, %Ecto.Changeset{}} =
               Organizations.create_organizations_invitation(
                 Map.put(attrs, :membership_duration_seconds, duration)
               )
    end
  end

  test "duration starts at acceptance and survives resend", %{organization: org, user: user} do
    {:ok, token} = Organizations.invite_user(org.id, user.email, :member, 3600)
    invitation = Organizations.get_invitation(token)
    assert invitation.membership_duration_seconds == 3600
    assert {:ok, resent} = Organizations.resend_invitation(org.id, invitation.id)
    assert resent.membership_duration_seconds == 3600
    assert Jason.decode!(Jason.encode!(resent))["membership_duration_seconds"] == 3600

    resent
    |> change(
      inserted_at:
        DateTime.utc_now() |> DateTime.add(-86_400, :second) |> DateTime.truncate(:second)
    )
    |> Repo.update!()

    before = DateTime.utc_now() |> DateTime.truncate(:second)
    assert {:ok, _} = Organizations.accept_invitation(resent.token, user.id)
    after_acceptance = DateTime.utc_now() |> DateTime.truncate(:second)
    membership = Organizations.get_organizations_user(org.id, user.id)
    assert DateTime.compare(membership.expires_at, DateTime.add(before, 3600)) != :lt
    assert DateTime.compare(membership.expires_at, DateTime.add(after_acceptance, 3600)) != :gt

    assert [%{expires_at: expires_at}] =
             Enum.filter(
               Organizations.list_users(%{organization_id: org.id}),
               &(&1.user_id == user.id)
             )

    assert expires_at == membership.expires_at
  end

  # Open dashboards and relays (which install its expiry) learn of it.
  test "accepting an invitation announces the membership", %{organization: org, user: user} do
    {:ok, token} = Organizations.invite_user(org.id, user.email, :member, 3600)
    Phoenix.PubSub.subscribe(Castmill.PubSub, "users:#{user.id}")
    assert {:ok, _} = Organizations.accept_invitation(token, user.id)
    org_id = org.id
    assert_receive {:membership_started, ^org_id}

    # Accepting it again adds nothing and announces nothing.
    assert {:ok, _} = Organizations.accept_invitation(token, user.id)
    refute_receive {:membership_started, _}, 50
  end

  defp admin_in(org_id, user_id), do: fn -> Organizations.is_admin?(org_id, user_id) end

  defp access_duration(org_id, user_id),
    do: Organizations.access_duration(org_id, user_id, admin_in(org_id, user_id))

  # Expires the user's membership of the organization by the database clock.
  defp expire!(org_id, user_id) do
    from(ou in OrganizationsUsers,
      where: ou.organization_id == ^org_id and ou.user_id == ^user_id
    )
    |> Repo.update_all(set: [expires_at: DateTime.add(Repo.db_now(), -1)])
  end

  test "time-limited members cannot create credentials that outlive them", %{
    organization: org,
    admin: admin,
    user: user
  } do
    {:ok, token} = Organizations.invite_user(org.id, user.email, :admin, 3600)
    {:ok, _} = Organizations.accept_invitation(token, user.id)
    assert access_duration(org.id, user.id) == :temporary
    assert access_duration(org.id, admin.id) == :permanent

    child =
      organization_fixture(%{network_id: org.network_id, organization_id: org.id, name: "Child"})

    has_access = &fn -> Organizations.has_access(child.id, &1, "feeds", :update) end
    assert Organizations.access_duration(child.id, user.id, has_access.(user.id)) == :temporary
    assert Organizations.access_duration(child.id, admin.id, has_access.(admin.id)) == :permanent

    # A permanent membership of the child itself decides there.
    {:ok, _} = Organizations.add_user(child.id, user.id, :admin)
    assert access_duration(child.id, user.id) == :permanent

    # Without access there is nothing to last.
    stranger = user_fixture(%{network_id: org.network_id})
    assert access_duration(org.id, stranger.id) == :none
  end

  # `has_access/4` accepts an explicit grant held in a sub-organization for
  # its parent; a time-limited membership carrying it is temporary access.
  test "explicit grants held through a time-limited sub-organization membership are temporary",
       %{organization: org, user: user} do
    child =
      organization_fixture(%{network_id: org.network_id, organization_id: org.id, name: "Child"})

    {:ok, token} = Organizations.invite_user(child.id, user.email, :member, 3600)
    {:ok, _} = Organizations.accept_invitation(token, user.id)
    Organizations.give_access(child.id, user.id, "feeds", :update)

    feeds_update = fn -> Organizations.has_access(org.id, user.id, "feeds", :update) end
    assert feeds_update.()
    assert Organizations.access_duration(org.id, user.id, feeds_update) == :temporary

    # A permanent membership carrying the grant lasts.
    from(ou in OrganizationsUsers,
      where: ou.organization_id == ^child.id and ou.user_id == ^user.id
    )
    |> Repo.update_all(set: [expires_at: nil])

    assert Organizations.access_duration(org.id, user.id, feeds_update) == :permanent
  end

  test "a membership that expires during the access check is not taken for permanent access", %{
    organization: org,
    user: user
  } do
    {:ok, token} = Organizations.invite_user(org.id, user.email, :admin, 3600)
    {:ok, _} = Organizations.accept_invitation(token, user.id)

    # Authorized, then the membership expires (and is even swept) before
    # its duration is read: a missing or expired membership of a top-level
    # organization is never permanent.
    for sweep? <- [false, true] do
      authorized? = fn ->
        authorized = Organizations.is_admin?(org.id, user.id)
        expire!(org.id, user.id)

        if sweep?,
          do: Repo.delete_all(from(ou in OrganizationsUsers, where: ou.user_id == ^user.id))

        authorized
      end

      assert Organizations.access_duration(org.id, user.id, authorized?) == :none

      Repo.delete_all(from(ou in OrganizationsUsers, where: ou.user_id == ^user.id))
      {:ok, _} = Organizations.add_user(org.id, user.id, :admin)
    end
  end

  test "credentials are created only while the creator's access is permanent", %{
    organization: org,
    admin: admin
  } do
    {:ok, feed} = Castmill.Feeds.create_feed(org.id, %{"name" => "Posts"})
    {:ok, agent, _secret} = Castmill.Agents.create_agent(org.id, %{"name" => "Bot"}, admin.id)
    authorized? = admin_in(org.id, admin.id)

    for create <- [
          fn -> Castmill.Feeds.create_token(feed, %{"name" => "T"}, admin.id) end,
          fn -> Castmill.Agents.create_agent(org.id, %{"name" => "Menu bot"}, admin.id) end,
          fn -> Castmill.Agents.rotate_credentials(agent) end
        ] do
      # The access ends between the controller's check and the write: the
      # write is rolled back (with the expiry, so the admin stays permanent).
      expiring = fn ->
        expire!(org.id, admin.id)
        create.()
      end

      tokens = Castmill.Feeds.list_tokens(feed)
      agents = Castmill.Agents.list_agents(org.id)

      assert {:error, :forbidden} =
               Organizations.create_credential(org.id, admin, authorized?, expiring)

      assert Castmill.Feeds.list_tokens(feed) == tokens
      assert Castmill.Agents.list_agents(org.id) == agents

      assert {:ok, _credential, "" <> _secret} =
               Organizations.create_credential(org.id, admin, authorized?, create)
    end

    # Errors of the write are returned as they are.
    assert {:error, :quota_exceeded} =
             Organizations.create_credential(org.id, admin, authorized?, fn ->
               {:error, :quota_exceeded}
             end)
  end

  test "expired membership loses access and can rejoin without old grants", %{
    organization: org,
    user: user
  } do
    {:ok, token} = Organizations.invite_user(org.id, user.email, :admin, 3600)
    {:ok, _} = Organizations.accept_invitation(token, user.id)
    team = team_fixture(%{organization_id: org.id})
    media = media_fixture(%{organization_id: org.id})
    {:ok, _} = Teams.add_user_to_team(team.id, user.id, :member)
    {:ok, _} = Teams.add_resource_to_team(team.id, "medias", media.id, [:read])
    Organizations.give_access(org.id, user.id, "custom", "read")
    assert Teams.has_access_to_resource(user.id, "medias", media.id, :read)

    membership = Organizations.get_organizations_user(org.id, user.id)

    membership
    |> change(expires_at: DateTime.add(DateTime.utc_now(), -60) |> DateTime.truncate(:second))
    |> Repo.update!()

    refute Organizations.get_organizations_user(org.id, user.id)
    refute Organizations.get_user_role(org.id, user.id)
    refute Organizations.user_in_organization?(org.id, user.email)
    refute org.id in Enum.map(Organizations.list_user_organizations(user.id), & &1.id)
    assert {:ok, false} = ResourceAccess.check_resource_access(user.id, org.id, :medias, :list)
    assert {:ok, false} = Access.canAccess(org, user, :read)
    refute Organizations.has_access(org.id, user.id, "custom", "read")
    refute Teams.has_access_to_resource(user.id, "medias", media.id, :read)
    refute Castmill.Notifications.visible_to_user?(%{organization_id: org.id}, user.id)
    assert Quotas.get_quota_used_for_organization(org.id, OrganizationsUsers) == 1

    {:ok, next_token} = Organizations.invite_user(org.id, user.email, :guest)
    {:ok, _} = Organizations.accept_invitation(next_token, user.id)

    assert %{role: :guest, expires_at: nil} =
             Organizations.get_organizations_user(org.id, user.id)

    refute Teams.has_access_to_resource(user.id, "medias", media.id, :read)
    refute Organizations.has_access(org.id, user.id, "custom", "read")
  end

  test "legacy explicit grants work without an organization membership", %{
    organization: org,
    user: user
  } do
    Organizations.give_access(org.id, user.id, "custom", "read")
    assert Organizations.has_access(org.id, user.id, "custom", "read")
    {:ok, membership} = Organizations.add_user(org.id, user.id, :member)

    membership
    |> change(expires_at: DateTime.utc_now() |> DateTime.add(-60) |> DateTime.truncate(:second))
    |> Repo.update!()

    refute Organizations.has_access(org.id, user.id, "custom", "read")
  end

  test "temporary admins cannot replace the last permanent admin", %{
    organization: org,
    admin: admin,
    user: user
  } do
    {:ok, token} = Organizations.invite_user(org.id, user.email, :admin, 3600)
    {:ok, _} = Organizations.accept_invitation(token, user.id)
    assert {:error, :last_admin} = Organizations.remove_user(org.id, admin.id)
    assert {:error, :last_admin} = Organizations.update_role(org.id, admin.id, :member)
    assert {:error, message} = Castmill.Accounts.delete_user(admin.id)
    assert message =~ "sole administrator"
    assert Organizations.get_user_role(org.id, admin.id) == :admin
  end

  defp expire(org, user) do
    Repo.get_by!(OrganizationsUsers, organization_id: org.id, user_id: user.id)
    |> change(expires_at: DateTime.utc_now() |> DateTime.add(-60) |> DateTime.truncate(:second))
    |> Repo.update!()
  end

  test "deleting an account keeps an organization that still has another person", %{
    organization: org,
    admin: admin,
    user: user
  } do
    {:ok, token} = Organizations.invite_user(org.id, user.email, :member, 3600)
    {:ok, _} = Organizations.accept_invitation(token, user.id)

    # The user needs no other organization for this: active or expired,
    # their leaving must not take the remaining admin's organization along.
    other = user_fixture(%{network_id: org.network_id})
    {:ok, token} = Organizations.invite_user(org.id, other.email, :member, 3600)
    {:ok, _} = Organizations.accept_invitation(token, other.id)
    expire(org, other)

    assert {:ok, _} = Castmill.Accounts.delete_user(user.id)
    assert {:ok, _} = Castmill.Accounts.delete_user(other.id)
    assert Organizations.get_organization(org.id)
    assert Organizations.get_user_role(org.id, admin.id) == :admin
  end

  test "an expired member can join again, without the old grants", %{
    organization: org,
    user: user
  } do
    {:ok, token} = Organizations.invite_user(org.id, user.email, :member, 3600)
    {:ok, _} = Organizations.accept_invitation(token, user.id)
    Organizations.give_access(org.id, user.id, "custom", "read")

    assert {:error, :already_member} = Organizations.join(org.id, user.id, :guest)

    expire(org, user)
    assert {:ok, %{role: :guest, expires_at: nil}} = Organizations.join(org.id, user.id, :guest)
    assert Organizations.get_user_role(org.id, user.id) == :guest
    refute Organizations.has_access(org.id, user.id, "custom", "read")
  end

  test "an agent can leave the admin role next to the only human admin", %{
    organization: org,
    admin: admin,
    user: user
  } do
    user |> change(is_agent: true) |> Repo.update!()
    {:ok, _} = Organizations.add_user(org.id, user.id, :admin)

    assert {:ok, %{role: :member}} = Organizations.set_user_role(org.id, user.id, :member)
    assert {:error, :last_admin} = Organizations.set_user_role(org.id, admin.id, :member)
  end

  test "removing a member tells the others once the removal is committed", %{
    organization: org,
    admin: admin,
    user: user
  } do
    other_org = organization_fixture(%{network_id: org.network_id, name: "Second"})
    {:ok, _} = Organizations.add_user(other_org.id, user.id, :member)
    {:ok, _} = Organizations.add_user(org.id, user.id, :member)
    Organizations.subscribe(org.id)

    assert {:ok, _} = Organizations.remove_user(org.id, user.id, actor_id: admin.id)
    assert_receive {:new_notification, %{type: "member_removed", actor_id: actor_id}, _}
    assert actor_id == admin.id

    # A refused removal tells nobody.
    assert {:error, :last_admin} = Organizations.remove_user(org.id, admin.id)
    refute_receive {:new_notification, _, _}, 50
  end

  test "an expired member with one other organization can be removed", %{
    organization: org,
    user: user
  } do
    other_org = organization_fixture(%{network_id: org.network_id, name: "Second"})
    {:ok, _} = Organizations.add_user(other_org.id, user.id, :member)
    {:ok, _} = Organizations.add_user(org.id, user.id, :member)
    expire(org, user)

    assert {:ok, _} = Organizations.remove_user(org.id, user.id)
    assert {:error, :last_organization} = Organizations.remove_user(other_org.id, user.id)
  end

  test "an expired team admin can be removed while an active admin remains", %{
    organization: org,
    admin: admin,
    user: user
  } do
    team = team_fixture(%{organization_id: org.id})
    {:ok, token} = Organizations.invite_user(org.id, user.email, :member, 3600)
    {:ok, _} = Organizations.accept_invitation(token, user.id)
    {:ok, _} = Teams.add_user_to_team(team.id, user.id, :admin)
    {:ok, _} = Teams.add_user_to_team(team.id, admin.id, :admin)

    expire(org, user)
    assert {:error, :last_admin} = Teams.remove_user_from_team(team.id, admin.id)
    assert {:ok, _} = Teams.remove_user_from_team(team.id, user.id)
    assert {:error, :last_admin} = Teams.remove_user_from_team(team.id, admin.id)
  end

  test "permanent invitations stay permanent and the expiry boundary denies access", %{
    organization: org,
    user: user
  } do
    {:ok, token} = Organizations.invite_user(org.id, user.email, :member)
    {:ok, _} = Organizations.accept_invitation(token, user.id)
    assert %{expires_at: nil} = membership = Organizations.get_organizations_user(org.id, user.id)

    membership
    |> change(expires_at: DateTime.utc_now() |> DateTime.truncate(:second))
    |> Repo.update!()

    refute Organizations.get_organizations_user(org.id, user.id)
    assert {:ok, false} = ResourceAccess.check_resource_access(user.id, org.id, :medias, :list)
  end
end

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

defmodule Castmill.TeamsTest do
  use Castmill.DataCase

  alias Castmill.Teams
  alias Ecto.UUID

  import Swoosh.TestAssertions

  @moduletag :teams_data_case
  @moduletag :teams

  describe "teams" do
    import Castmill.NetworksFixtures
    import Castmill.OrganizationsFixtures
    import Castmill.PlaylistsFixtures
    import Castmill.TeamsFixtures
    import Castmill.MediasFixtures
    import Castmill.ChannelsFixtures
    import Castmill.DevicesFixtures

    test "team invitation branding comes from the team's organization" do
      network = network_fixture(%{name: "Team Network", email: "team@example.com"})
      organization = organization_fixture(%{network_id: network.id})
      other_network = network_fixture(%{name: "Caller Network", email: "caller@example.com"})
      other_organization = organization_fixture(%{network_id: other_network.id})
      team = team_fixture(%{organization_id: organization.id})

      assert {:ok, _token} =
               Teams.add_invitation_to_team(
                 other_organization.id,
                 team.id,
                 "invitee@example.com"
               )

      assert_email_sent(fn email ->
        assert email.from == {"Team Network", "no-reply@castmill.com"}
        assert email.reply_to == {"", "team@example.com"}
      end)
    end

    test "accept_invitation/2 accepts a pending, unexpired invitation only once" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      team = team_fixture(%{organization_id: organization.id})
      user = user_fixture(%{network_id: network.id})
      in_team? = fn -> Teams.user_in_team?(team.id, user.email) end

      {:ok, token} = Teams.add_invitation_to_team(organization.id, team.id, user.email)
      assert {:ok, %{status: "accepted"}} = Teams.accept_invitation(token, user.id)
      assert in_team?.()

      # An accepted token does not give the team back once the user left it.
      {:ok, _} = Teams.remove_user_from_team(team.id, user.id)
      assert {:error, "Invalid token"} = Teams.accept_invitation(token, user.id)
      refute in_team?.()

      {:ok, token} = Teams.add_invitation_to_team(organization.id, team.id, user.email)
      past = DateTime.utc_now() |> DateTime.add(-60) |> DateTime.truncate(:second)

      from(i in Teams.Invitation, where: i.token == ^token)
      |> Repo.update_all(set: [expires_at: past])

      assert {:error, "Invalid token"} = Teams.accept_invitation(token, user.id)
      refute in_team?.()
    end

    test "list_teams/1 returns all teams" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      team = team_fixture(%{organization_id: organization.id})

      assert Teams.list_teams(organization.id) == [team]

      {:ok, team2} = Teams.create_team(%{name: "Team 2", organization_id: organization.id})

      # TODO: order may be random, so we should sort by name
      assert Teams.list_teams(organization.id) == [team2, team]
    end

    test "create_team/2 assigns the creator as admin" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      creator = user_fixture(%{organization_id: organization.id})
      creator_id = creator.id

      assert {:ok, team} =
               Teams.create_team(%{name: "Ops", organization_id: organization.id}, creator)

      assert [%{role: :admin, user: %{id: ^creator_id}}] =
               Teams.list_users(%{team_id: team.id, page_size: 10})
    end

    test "create_team/3 with authorize: true needs the creator's right to create teams" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      member = user_fixture(%{network_id: network.id})
      {:ok, _} = Castmill.Organizations.add_user(organization.id, member.id, :manager)
      outsider = user_fixture(%{network_id: network.id})
      attrs = %{name: "Ops", organization_id: organization.id}

      assert {:ok, team} = Teams.create_team(attrs, member, authorize: true)
      member_id = member.id

      assert [%{role: :admin, user: %{id: ^member_id}}] =
               Teams.list_users(%{team_id: team.id, page_size: 10})

      assert {:error, :forbidden} =
               Teams.create_team(%{attrs | name: "Other"}, outsider, authorize: true)

      assert [%{name: "Ops"}] = Teams.list_teams(organization.id)
    end

    # The same check as the dashboard's (`has_access/4`): users with access
    # but no membership of the organization may still create teams.
    test "create_team/3 with authorize: true lets parent admins and explicit grants in" do
      network = network_fixture()
      parent = organization_fixture(%{network_id: network.id, name: "Parent org"})

      organization =
        organization_fixture(%{
          network_id: network.id,
          organization_id: parent.id,
          name: "Child org"
        })

      parent_admin = user_fixture(%{network_id: network.id})
      {:ok, _} = Castmill.Organizations.add_user(parent.id, parent_admin.id, :admin)
      granted = user_fixture(%{network_id: network.id})
      Castmill.Organizations.give_access(organization.id, granted.id, "teams", "create")
      attrs = %{name: "Parent", organization_id: organization.id}

      assert {:ok, parent_team} = Teams.create_team(attrs, parent_admin, authorize: true)

      assert {:ok, granted_team} =
               Teams.create_team(%{attrs | name: "Granted"}, granted, authorize: true)

      # Neither joins the team: their access is not a membership of the
      # organization, whose removal would take the team membership with it.
      assert Teams.list_users(%{team_id: parent_team.id, page_size: 10}) == []
      assert Teams.list_users(%{team_id: granted_team.id, page_size: 10}) == []
    end

    test "create_team/2 rolls back when membership fails" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      non_existing_user_id = UUID.generate()

      assert {:error, changeset} =
               Teams.create_team(
                 %{name: "Ops", organization_id: organization.id},
                 non_existing_user_id
               )

      assert %Ecto.Changeset{} = changeset
      assert Teams.list_teams(organization.id) == []
    end

    test "add_user_to_team/2 adds user to team" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      team = team_fixture(%{organization_id: organization.id})
      user = user_fixture(%{organization_id: organization.id})
      user_id = user.id
      user_name = user.name
      user_email = user.email
      user_avatar = user.avatar

      {:ok, _result} = Teams.add_user_to_team(team.id, user.id, :member)

      users = Teams.list_users(%{team_id: team.id})

      assert [
               %{
                 user_id: ^user_id,
                 role: :member,
                 inserted_at: inserted_at,
                 user: %{
                   id: ^user_id,
                   name: ^user_name,
                   email: ^user_email,
                   avatar: ^user_avatar
                 }
               }
             ] = users

      assert inserted_at.__struct__ in [NaiveDateTime, DateTime]

      assert Teams.list_teams(organization.id) == [team]

      {:ok, team2} = Teams.create_team(%{name: "Team 2", organization_id: organization.id})

      # TODO: order may be random, so we should sort by name
      assert Teams.list_teams(organization.id) == [team2, team]
    end

    test "add_user_to_team/2 adds admins to a team" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      team = team_fixture(%{organization_id: organization.id})
      user = user_fixture(%{organization_id: organization.id})
      user_id = user.id
      user_name = user.name
      user_email = user.email
      user_avatar = user.avatar

      {:ok, _result} = Teams.add_user_to_team(team.id, user.id, :admin)

      users = Teams.list_users(%{team_id: team.id})

      assert [
               %{
                 user_id: ^user_id,
                 role: :admin,
                 inserted_at: inserted_at,
                 user: %{
                   id: ^user_id,
                   name: ^user_name,
                   email: ^user_email,
                   avatar: ^user_avatar
                 }
               }
             ] = users

      assert inserted_at.__struct__ in [NaiveDateTime, DateTime]

      assert Teams.list_teams(organization.id) == [team]

      {:ok, team2} = Teams.create_team(%{name: "Team 2", organization_id: organization.id})

      # TODO: order may be random, so we should sort by name
      assert Teams.list_teams(organization.id) == [team2, team]
    end

    test "add_resource_to_team/2 adds resources to a team with given access" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      playlist = playlist_fixture(%{organization_id: organization.id})
      team = team_fixture(%{organization_id: organization.id})
      media = media_fixture(%{organization_id: organization.id})

      {:ok, _result} = Teams.add_resource_to_team(team.id, "medias", media.id, [:read, :write])

      {:ok, _result} =
        Teams.add_resource_to_team(team.id, "playlists", playlist.id, [:read, :write])

      medias = Teams.list_resources("medias", %{team_id: team.id})

      media_id = media.id
      playlist_id = playlist.id
      organization_id = organization.id

      assert [
               %Castmill.Teams.TeamsMedias{
                 access: [:read, :write],
                 media: %Castmill.Resources.Media{
                   id: ^media_id,
                   name: "Hangar 42",
                   mimetype: "video/mp4",
                   organization_id: ^organization_id
                 }
               }
             ] = medias

      playlists = Teams.list_resources("playlists", %{team_id: team.id})

      assert [
               %Castmill.Teams.TeamsPlaylists{
                 access: [:read, :write],
                 playlist: %Castmill.Resources.Playlist{
                   :id => ^playlist_id,
                   name: "Hangar 42",
                   organization_id: ^organization_id
                 }
               }
             ] = playlists
    end

    test "list_resources/2 and count_resources/2 return only devices assigned to the team" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      team = team_fixture(%{organization_id: organization.id})
      other_team = team_fixture(%{organization_id: organization.id, name: "Other Team"})

      device =
        device_fixture(%{organization_id: organization.id, name: "Assigned Device"})

      other_device =
        device_fixture(%{organization_id: organization.id, name: "Other Device"})

      assert {:ok, _} = Teams.add_resource_to_team(team.id, "devices", device.id, [:read])

      assert {:ok, _} =
               Teams.add_resource_to_team(other_team.id, "devices", other_device.id, [:read])

      resources = Teams.list_resources("devices", %{team_id: team.id, search: ""})

      assert Enum.map(resources, & &1.device.id) == [device.id]
      assert Teams.count_resources("devices", %{team_id: team.id, search: ""}) == 1
    end

    test "list_resources/2 and count_resources/2 return only channels assigned to the team" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      team = team_fixture(%{organization_id: organization.id})
      other_team = team_fixture(%{organization_id: organization.id, name: "Other Team"})

      channel =
        channel_fixture(%{
          organization_id: organization.id,
          name: "Assigned Channel",
          timezone: "Europe/Amsterdam"
        })

      other_channel =
        channel_fixture(%{
          organization_id: organization.id,
          name: "Other Channel",
          timezone: "Europe/Amsterdam"
        })

      assert {:ok, _} = Teams.add_resource_to_team(team.id, "channels", channel.id, [:read])

      assert {:ok, _} =
               Teams.add_resource_to_team(other_team.id, "channels", other_channel.id, [:read])

      resources = Teams.list_resources("channels", %{team_id: team.id, search: ""})

      assert Enum.map(resources, & &1.channel.id) == [channel.id]
      assert Teams.count_resources("channels", %{team_id: team.id, search: ""}) == 1
    end

    test "list_resources/2 and count_resources/2 return only layouts assigned to the team" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      team = team_fixture(%{organization_id: organization.id})
      other_team = team_fixture(%{organization_id: organization.id, name: "Other Team"})

      {:ok, layout} =
        Castmill.Resources.create_layout(%{
          organization_id: organization.id,
          name: "Assigned Layout"
        })

      {:ok, other_layout} =
        Castmill.Resources.create_layout(%{
          organization_id: organization.id,
          name: "Other Layout"
        })

      assert {:ok, _} = Teams.add_resource_to_team(team.id, "layouts", layout.id, [:read])

      assert {:ok, _} =
               Teams.add_resource_to_team(other_team.id, "layouts", other_layout.id, [:read])

      resources = Teams.list_resources("layouts", %{team_id: team.id, search: ""})

      assert Enum.map(resources, & &1.layout.id) == [layout.id]
      assert Teams.count_resources("layouts", %{team_id: team.id, search: ""}) == 1
    end

    test "add_resource_to_team/4 rejects automations from another organization" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})

      other_organization =
        organization_fixture(%{network_id: network.id, name: "Other organization"})

      team = team_fixture(%{organization_id: organization.id})

      {:ok, automation} =
        Castmill.Automations.create_automation(other_organization.id, %{
          name: "Foreign automation",
          rules: []
        })

      assert {:error, :invalid_resource} =
               Teams.add_resource_to_team(team.id, "automations", automation.id, [:read])

      assert Teams.list_resources("automations", %{team_id: team.id}) == []
      assert Teams.count_resources("automations", %{team_id: team.id, search: ""}) == 0

      {:ok, local_automation} =
        Castmill.Automations.create_automation(organization.id, %{
          name: "Local automation",
          rules: []
        })

      assert {:ok, _} =
               Teams.add_resource_to_team(
                 team.id,
                 "automations",
                 local_automation.id,
                 [:read]
               )

      assert Teams.count_resources("automations", %{team_id: team.id, search: ""}) == 1
    end

    test "remove_user_from_team/2 removes user from team" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      team = team_fixture(%{organization_id: organization.id})
      user = user_fixture(%{organization_id: organization.id})

      lean_user = %{id: user.id, name: user.name, email: user.email, avatar: user.avatar}

      {:ok, _result} = Teams.add_user_to_team(team.id, user.id, :member)

      users = Teams.list_users(%{team_id: team.id})

      assert [%{role: :member, user: ^lean_user}] = users

      assert Teams.list_teams(organization.id) == [team]

      {:ok, team2} = Teams.create_team(%{name: "Team 2", organization_id: organization.id})

      # TODO: order may be random, so we should sort by name
      assert Teams.list_teams(organization.id) == [team2, team]

      {:ok, _} = Teams.remove_user_from_team(team.id, user.id)

      assert Teams.list_users(%{team_id: team.id}) == []
    end

    test "remove_user_from_team/2 prevents removing the last admin" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      team = team_fixture(%{organization_id: organization.id})
      admin = user_fixture(%{organization_id: organization.id})

      {:ok, _} = Teams.add_user_to_team(team.id, admin.id, :admin)

      assert {:error, :last_admin} = Teams.remove_user_from_team(team.id, admin.id)

      assert [%{role: :admin}] = Teams.list_users(%{team_id: team.id})
    end

    test "remove_user_from_team/2 allows removing an admin when others remain" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      team = team_fixture(%{organization_id: organization.id})
      admin_one = user_fixture(%{organization_id: organization.id})
      admin_two = user_fixture(%{organization_id: organization.id})

      {:ok, _} = Teams.add_user_to_team(team.id, admin_one.id, :admin)
      {:ok, _} = Teams.add_user_to_team(team.id, admin_two.id, :admin)

      assert {:ok, _} = Teams.remove_user_from_team(team.id, admin_one.id)

      remaining_roles = Teams.list_users(%{team_id: team.id}) |> Enum.map(& &1.role)
      assert [:admin] = remaining_roles
    end

    test "remove_resource_from_team/2 removes resource from a team" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      playlist = playlist_fixture(%{organization_id: organization.id})
      team = team_fixture(%{organization_id: organization.id})
      media = media_fixture(%{organization_id: organization.id})

      {:ok, _result} = Teams.add_resource_to_team(team.id, "medias", media.id, [:read, :write])

      {:ok, _result} =
        Teams.add_resource_to_team(team.id, "playlists", playlist.id, [:read, :write])

      resources = Teams.list_resources("medias", %{team_id: team.id})

      organizationId = organization.id
      mediaId = media.id

      assert [
               %{
                 access: [:read, :write],
                 media: %{
                   :id => ^mediaId,
                   mimetype: "video/mp4",
                   name: "Hangar 42",
                   organization_id: ^organizationId
                 }
               }
             ] = resources

      [resource | rest] = resources

      {:ok, _} = Teams.remove_resource_from_team(resource.team_id, "medias", resource.media.id)

      assert Teams.list_resources("medias", %{team_id: resource.team_id}) == rest
    end

    test "has_access_to_resource/3 (user_id, resource_id, access) checks if a user has access to a resource based on the team" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      playlist = playlist_fixture(%{organization_id: organization.id})
      team = team_fixture(%{organization_id: organization.id})
      user = user_fixture(%{organization_id: organization.id})

      {:ok, _result} = Teams.add_user_to_team(team.id, user.id, :member)

      assert Teams.has_access_to_resource(user.id, "playlists", playlist.id, :read) == false

      {:ok, _team_resource} =
        Teams.add_resource_to_team(team.id, "playlists", playlist.id, [:read])

      assert Teams.has_access_to_resource(user.id, "playlists", playlist.id, :read) ==
               true

      assert Teams.has_access_to_resource(user.id, "playlists", playlist.id, :write) ==
               false

      Teams.update_resource_access(team.id, "playlists", playlist.id, [:write, :delete])

      assert Teams.has_access_to_resource(user.id, "playlists", playlist.id, :write) ==
               true

      assert Teams.has_access_to_resource(
               user.id,
               "playlists",
               playlist.id,
               :delete
             ) == true

      assert Teams.has_access_to_resource(user.id, "playlists", playlist.id, :read) ==
               false
    end
  end
end

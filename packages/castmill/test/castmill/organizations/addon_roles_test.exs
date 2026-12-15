defmodule Castmill.Organizations.AddonRolesTest do
  use CastmillWeb.ConnCase, async: false

  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures

  alias Castmill.Accounts
  alias Castmill.Authorization.Permissions
  alias Castmill.Organizations
  alias Castmill.Organizations.Role

  defmodule ReviewAddon do
    def organization_roles do
      [
        %{id: :reviewer, name: "Reviewer", name_key: "roles.reviewer", permissions: :guest},
        %{id: :team_lead, name: "Team lead", permissions: :member},
        # Invalid: core roles cannot be redefined, permissions must name a core role.
        %{id: :admin, name: "Admin", permissions: :guest},
        %{id: :superuser, name: "Superuser", permissions: :root}
      ]
    end
  end

  setup do
    previous = Application.get_env(:castmill, :external_addons)
    Application.put_env(:castmill, :external_addons, [{ReviewAddon, []}])
    on_exit(fn -> Application.put_env(:castmill, :external_addons, previous || []) end)

    network = network_fixture()

    {:ok, organization} =
      Organizations.create_organization(%{name: "Roles org", network_id: network.id})

    {:ok, user} =
      Accounts.create_user(%{
        email: "reviewer#{System.unique_integer([:positive])}@example.com",
        name: "Reviewer",
        network_id: network.id
      })

    %{organization: organization, user: user}
  end

  test "addons add roles with the permissions of a core role" do
    assert [
             %{id: :reviewer, name: "Reviewer", permissions: :guest},
             %{id: :team_lead, permissions: :member}
           ] = Role.addon_roles()

    assert :reviewer in Role.all()
    refute :superuser in Role.all()

    for resource <- Permissions.all_resource_types() do
      assert Permissions.allowed_actions(:reviewer, resource) ==
               Permissions.allowed_actions(:guest, resource)
    end

    refute Permissions.can?(:superuser, :playlists, :show)
  end

  test "members can be given an addon role", %{organization: organization, user: user} do
    assert {:ok, _} = Organizations.update_role(organization.id, user.id, "reviewer")
    assert Organizations.get_user_role(organization.id, user.id) == :reviewer
  end

  test "members can be invited with an addon role", %{organization: organization} do
    assert {:ok, token} =
             Organizations.invite_user(organization.id, "invitee@example.com", "reviewer")

    assert Organizations.get_invitation(token).role == :reviewer
  end

  test "unknown roles are rejected" do
    assert Role.cast("superuser") == :error
    assert Role.dump(:superuser) == :error
    assert Role.cast("reviewer") == {:ok, :reviewer}
  end

  test "a role whose addon was removed loads without permissions" do
    Application.put_env(:castmill, :external_addons, [])

    assert Role.load("reviewer") == {:ok, :reviewer}
    refute Permissions.can?(:reviewer, :playlists, :show)
  end

  test "the permissions endpoint lists addon roles for the role pickers", %{
    conn: conn,
    organization: organization,
    user: user
  } do
    {:ok, _} = Organizations.update_role(organization.id, user.id, :reviewer)

    body =
      conn
      |> assign(:current_user, user)
      |> get("/dashboard/organizations/#{organization.id}/permissions")
      |> json_response(200)

    assert %{
             "role" => "reviewer",
             "permissions" => %{"playlists" => ["list", "show"]},
             "addon_roles" => [
               %{"id" => "reviewer", "name" => "Reviewer", "name_key" => "roles.reviewer"},
               %{"id" => "team_lead", "name" => "Team lead"}
             ]
           } = body
  end

  test "network staff get the role catalog without an organization membership", %{conn: conn} do
    network = network_fixture()
    manager = user_fixture(%{network_id: network.id, network_role: :manager})
    customer = user_fixture(%{network_id: network.id})

    staff_conn = fn user ->
      conn
      |> recycle()
      |> Plug.Test.init_test_session(user_id: user.id)
      |> assign(:current_user, user)
      |> put_req_header("accept", "application/json")
      |> put_req_header("origin", network.domain)
    end

    assert %{"core_roles" => core_roles, "addon_roles" => addon_roles} =
             staff_conn.(manager) |> get("/dashboard/network/roles") |> json_response(200)

    assert "admin" in core_roles and "guest" in core_roles

    assert addon_roles == [
             %{"id" => "reviewer", "name" => "Reviewer", "name_key" => "roles.reviewer"},
             %{"id" => "team_lead", "name" => "Team lead", "name_key" => nil}
           ]

    assert staff_conn.(customer) |> get("/dashboard/network/roles") |> json_response(403)
  end

  test "role checks treat an addon role as its core role", %{
    organization: organization,
    user: user
  } do
    {:ok, _} = Organizations.update_role(organization.id, user.id, :reviewer)

    assert Organizations.has_any_role?(organization.id, user.id, [:admin, :guest])
    assert Organizations.has_any_role?(organization.id, user.id, [:reviewer])
    assert Organizations.has_any_role?(organization.id, user.id, ["reviewer"])
    assert Organizations.has_any_role?(organization.id, user.id, ["guest"])
    refute Organizations.has_any_role?(organization.id, user.id, ["unknown"])
    refute Organizations.has_any_role?(organization.id, user.id, [:admin, :member])
  end

  test "addon roles can use read endpoints of their core role", %{
    conn: conn,
    organization: organization,
    user: user
  } do
    {:ok, _} = Organizations.update_role(organization.id, user.id, :reviewer)
    conn = assign(conn, :current_user, user)

    assert conn
           |> get("/dashboard/organizations/#{organization.id}/tags")
           |> json_response(200)

    assert conn
           |> get("/dashboard/organizations/#{organization.id}/search?query=abc")
           |> json_response(200)
  end

  test "addon roles get the team access of their core role", %{
    conn: conn,
    organization: organization,
    user: user
  } do
    {:ok, team} = Castmill.Teams.create_team(%{name: "Ops", organization_id: organization.id})
    members_path = "/dashboard/organizations/#{organization.id}/teams/#{team.id}/members"
    conn = assign(conn, :current_user, user)

    {:ok, _} = Organizations.update_role(organization.id, user.id, :team_lead)
    assert conn |> get(members_path) |> json_response(200)

    {:ok, _} = Organizations.update_role(organization.id, user.id, :reviewer)
    assert conn |> get(members_path) |> response(403)
  end

  test "an invitation whose addon role was removed cannot be accepted", %{
    organization: organization,
    user: user
  } do
    {:ok, token} = Organizations.invite_user(organization.id, user.email, "reviewer")
    Application.put_env(:castmill, :external_addons, [])

    assert {:error, :invalid_role} = Organizations.accept_invitation(token, user.id)
    assert Organizations.get_invitation(token).status == "invited"
    assert Organizations.get_user_role(organization.id, user.id) == nil
  end
end

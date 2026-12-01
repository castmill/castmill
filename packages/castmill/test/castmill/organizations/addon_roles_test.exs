defmodule Castmill.Organizations.AddonRolesTest do
  use CastmillWeb.ConnCase, async: false

  import Castmill.NetworksFixtures

  alias Castmill.Accounts
  alias Castmill.Authorization.Permissions
  alias Castmill.Organizations
  alias Castmill.Organizations.Role

  defmodule ReviewAddon do
    def organization_roles do
      [
        %{id: :reviewer, name: "Reviewer", name_key: "roles.reviewer", permissions: :guest},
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
    assert [%{id: :reviewer, name: "Reviewer", permissions: :guest}] = Role.addon_roles()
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
               %{"id" => "reviewer", "name" => "Reviewer", "name_key" => "roles.reviewer"}
             ]
           } = body
  end

  test "role checks treat an addon role as its core role", %{
    organization: organization,
    user: user
  } do
    {:ok, _} = Organizations.update_role(organization.id, user.id, :reviewer)

    assert Organizations.has_any_role?(organization.id, user.id, [:admin, :guest])
    assert Organizations.has_any_role?(organization.id, user.id, [:reviewer])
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
end

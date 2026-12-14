defmodule CastmillWeb.NetworkDashboardSupportTest do
  @moduledoc "Network managers and time-limited joins in the network dashboard."
  use CastmillWeb.ConnCase

  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures

  alias Castmill.{Networks, Organizations, SupportAccess}

  setup do
    network = network_fixture()
    organization = organization_fixture(%{network_id: network.id})
    admin = user_fixture(%{network_id: network.id, network_role: :admin})
    manager = user_fixture(%{network_id: network.id, network_role: :manager})
    %{network: network, organization: organization, admin: admin, manager: manager}
  end

  defp as(conn, user, network) do
    conn
    |> Plug.Test.init_test_session(user_id: user.id)
    |> assign(:current_user, user)
    |> put_req_header("accept", "application/json")
    |> put_req_header("origin", network.domain)
  end

  defp days_left(%{"expires_at" => expires_at}) do
    {:ok, expires_at, _} = DateTime.from_iso8601(expires_at)
    round(DateTime.diff(expires_at, DateTime.utc_now()) / 86_400)
  end

  test "admin-status tells managers their role", %{conn: conn, network: network, manager: m} do
    assert conn |> as(m, network) |> get("/dashboard/network/admin-status") |> json_response(200) ==
             %{
               "is_admin" => false,
               "network_id" => network.id,
               "access" => "manager",
               "role" => "manager"
             }
  end

  test "managers may only use the staff endpoints", %{
    conn: conn,
    network: network,
    manager: manager,
    organization: org
  } do
    for path <- [
          "/dashboard/network/settings",
          "/dashboard/network/stats",
          "/dashboard/network/users"
        ] do
      assert build_conn() |> as(manager, network) |> get(path) |> json_response(403)
    end

    assert conn
           |> as(manager, network)
           |> delete("/dashboard/network/organizations/#{org.id}")
           |> json_response(403)

    assert %{"data" => [%{"id" => id, "support_access" => nil, "can_onboard" => false}]} =
             build_conn()
             |> as(manager, network)
             |> get("/dashboard/network/organizations")
             |> json_response(200)

    assert id == org.id
  end

  test "a manager's new organization gets timed onboarding access", %{
    conn: conn,
    network: network,
    manager: manager
  } do
    body =
      conn
      |> as(manager, network)
      |> post("/dashboard/network/organizations", %{organization: %{name: "Acme"}, join: true})
      |> json_response(201)

    assert %{"support_access" => %{"origin" => "onboarding", "role" => "manager"} = access} = body
    assert days_left(access) == 14
    assert Organizations.get_user_role(body["id"], manager.id) == :manager

    assert %{"data" => [_, _] = organizations} =
             build_conn()
             |> as(manager, network)
             |> get("/dashboard/network/organizations")
             |> json_response(200)

    assert %{"can_onboard" => true, "support_access" => %{}} =
             Enum.find(organizations, &(&1["id"] == body["id"]))
  end

  test "admins create with support_days, join: true or neither", %{
    conn: conn,
    network: network,
    admin: admin
  } do
    timed =
      conn
      |> as(admin, network)
      |> post("/dashboard/network/organizations", %{
        organization: %{name: "Timed"},
        support_days: "7"
      })
      |> json_response(201)

    assert days_left(timed["support_access"]) == 7

    permanent =
      build_conn()
      |> as(admin, network)
      |> post("/dashboard/network/organizations", %{organization: %{name: "P"}, join: true})
      |> json_response(201)

    assert permanent["support_access"] == nil
    assert Organizations.permanent_admin?(permanent["id"], admin.id)

    none =
      build_conn()
      |> as(admin, network)
      |> post("/dashboard/network/organizations", %{organization: %{name: "N"}})
      |> json_response(201)

    refute Organizations.get_user_role(none["id"], admin.id)
  end

  test "managers always join for a limited, clamped time", %{
    conn: conn,
    network: network,
    manager: manager,
    organization: org
  } do
    body =
      conn
      |> as(manager, network)
      |> post("/dashboard/network/organizations/#{org.id}/join", %{days: 365})
      |> json_response(200)

    assert %{"origin" => "network_join"} = body["support_access"]
    assert days_left(body["support_access"]) == 30

    assert %{"error" => "You are already a member of this organization"} =
             build_conn()
             |> as(manager, network)
             |> post("/dashboard/network/organizations/#{org.id}/join")
             |> json_response(409)
  end

  test "admins join permanently without days and for a time with them", %{
    conn: conn,
    network: network,
    admin: admin,
    organization: org
  } do
    timed =
      conn
      |> as(admin, network)
      |> post("/dashboard/network/organizations/#{org.id}/join", %{days: 2})
      |> json_response(200)

    assert days_left(timed["support_access"]) == 2
    refute Organizations.permanent_admin?(org.id, admin.id)

    other = organization_fixture(%{network_id: network.id, name: "Other"})

    assert %{"support_access" => nil} =
             build_conn()
             |> as(admin, network)
             |> post("/dashboard/network/organizations/#{other.id}/join")
             |> json_response(200)

    assert Organizations.permanent_admin?(other.id, admin.id)
  end

  test "managers invite only where they hold a grant", %{
    conn: conn,
    network: network,
    manager: manager,
    organization: org
  } do
    invite = %{email: "new@example.com", role: "admin"}
    path = "/dashboard/network/organizations/#{org.id}/invitations"

    assert conn |> as(manager, network) |> post(path, invite) |> json_response(403)

    {:ok, _} = SupportAccess.grant(org, manager, actor_id: manager.id)
    assert build_conn() |> as(manager, network) |> post(path, invite) |> json_response(201)

    assert [%{"id" => invitation_id}] =
             build_conn()
             |> as(manager, network)
             |> get("/dashboard/network/invitations")
             |> json_response(200)

    # Invitations of other organizations stay hidden and cannot be deleted
    other = organization_fixture(%{network_id: network.id, name: "Other"})
    {:ok, _} = Organizations.invite_user(other.id, "other@example.com", :member)

    assert [%{"id" => ^invitation_id}] =
             build_conn()
             |> as(manager, network)
             |> get("/dashboard/network/invitations")
             |> json_response(200)

    [other_invitation] =
      Organizations.list_invitations_for_network(network.id)
      |> Enum.filter(&(&1.organization_id == other.id))

    assert build_conn()
           |> as(manager, network)
           |> delete("/dashboard/network/invitations/#{other_invitation.id}")
           |> json_response(403)

    assert build_conn()
           |> as(manager, network)
           |> delete("/dashboard/network/invitations/#{invitation_id}")
           |> json_response(200)
  end

  test "managers cannot invite network staff nor get invitation links", %{
    conn: conn,
    network: network,
    manager: manager,
    admin: admin
  } do
    # The manager's own onboarding organization, after their grant ended
    %{"id" => org_id} =
      conn
      |> as(manager, network)
      |> post("/dashboard/network/organizations", %{organization: %{name: "Mine"}})
      |> json_response(201)

    {:ok, _} =
      SupportAccess.end_grant(SupportAccess.active_grant(org_id, manager.id), :left, manager.id)

    path = "/dashboard/network/organizations/#{org_id}/invitations"

    for email <- [manager.email, String.upcase(admin.email)] do
      assert %{"code" => "staff_invitee"} =
               build_conn()
               |> as(manager, network)
               |> post(path, %{email: email, role: "admin"})
               |> json_response(403)
    end

    body =
      build_conn()
      |> as(manager, network)
      |> post(path, %{email: "customer@example.com", role: "admin"})
      |> json_response(201)

    refute Map.has_key?(body, "token")
    refute Organizations.get_user_role(org_id, manager.id)

    # Admins may invite staff and get the link
    assert %{"token" => token} =
             build_conn()
             |> as(admin, network)
             |> post(path, %{email: manager.email, role: "member"})
             |> json_response(201)

    assert is_binary(token)
  end

  test "only admins create child organizations, of their own network", %{
    conn: conn,
    network: network,
    manager: manager,
    admin: admin,
    organization: parent
  } do
    foreign = organization_fixture(%{network_id: network_fixture().id, name: "Foreign"})

    # Managers' params are limited to the name
    %{"id" => id} =
      conn
      |> as(manager, network)
      |> post("/dashboard/network/organizations", %{
        organization: %{name: "Child", organization_id: foreign.id, default_role: "admin"}
      })
      |> json_response(201)

    child = Organizations.get_organization(id)
    assert child.organization_id == nil
    assert child.network_id == network.id
    refute child.default_role == :admin

    assert %{"errors" => %{"organization_id" => [_]}} =
             build_conn()
             |> as(admin, network)
             |> post("/dashboard/network/organizations", %{
               organization: %{name: "Child 2", organization_id: foreign.id}
             })
             |> json_response(422)

    %{"id" => id} =
      build_conn()
      |> as(admin, network)
      |> post("/dashboard/network/organizations", %{
        organization: %{name: "Child 3", organization_id: parent.id}
      })
      |> json_response(201)

    assert Organizations.get_organization(id).organization_id == parent.id
  end

  test "admins set network roles", %{conn: conn, network: network, admin: admin, manager: m} do
    member = user_fixture(%{network_id: network.id})

    assert %{"user" => %{"role" => "manager"}} =
             conn
             |> as(admin, network)
             |> put("/dashboard/network/users/#{member.id}/role", %{role: "manager"})
             |> json_response(200)

    assert Networks.network_role(member.id, network.id) == :manager

    assert build_conn()
           |> as(admin, network)
           |> put("/dashboard/network/users/#{member.id}/role", %{role: "owner"})
           |> json_response(422)

    assert build_conn()
           |> as(admin, network)
           |> put("/dashboard/network/users/#{admin.id}/role", %{role: "member"})
           |> json_response(403)

    assert build_conn()
           |> as(m, network)
           |> put("/dashboard/network/users/#{member.id}/role", %{role: "admin"})
           |> json_response(403)

    %{"data" => users} =
      build_conn() |> as(admin, network) |> get("/dashboard/network/users") |> json_response(200)

    roles = Map.new(users, &{&1["id"], &1["role"]})

    assert roles[admin.id] == "admin" and roles[m.id] == "manager" and
             roles[member.id] == "manager"
  end

  # Through the dashboard's token check, which runs the blocked-status check.
  defp with_token(conn, user, network) do
    token =
      Phoenix.Token.sign(
        CastmillWeb.Endpoint,
        CastmillWeb.Secrets.get_dashboard_user_token_salt(),
        user.id
      )

    conn
    |> put_req_header("authorization", "Bearer #{token}")
    |> put_req_header("accept", "application/json")
    |> put_req_header("origin", network.domain)
  end

  test "support access to a blocked organization does not lock the manager out", %{
    network: network,
    organization: org,
    manager: manager
  } do
    customer = user_fixture(%{network_id: network.id})
    {:ok, _} = Organizations.add_user(org.id, customer.id, :admin)
    {:ok, grant} = SupportAccess.grant(org, manager, actor_id: manager.id)

    {:ok, _} =
      org
      |> Organizations.Organization.block_changeset(%{blocked_at: DateTime.utc_now()})
      |> Castmill.Repo.update()

    # The organization's own members are locked out...
    assert %{"code" => "organization_blocked"} =
             build_conn()
             |> with_token(customer, network)
             |> get("/dashboard/network/organizations")
             |> json_response(403)

    # ...but the support manager still reaches the network dashboard and can
    # leave the organization.
    assert build_conn()
           |> with_token(manager, network)
           |> get("/dashboard/network/organizations")
           |> json_response(200)

    assert %{"data" => %{"status" => "ended"}} =
             build_conn()
             |> with_token(manager, network)
             |> delete("/dashboard/organizations/#{org.id}/support-access/grants/#{grant.id}")
             |> json_response(200)
  end

  test "network staff cannot be blocked; blocking a member closes their connections", %{
    conn: conn,
    network: network,
    admin: admin,
    manager: manager
  } do
    assert %{"error" => "Cannot block network staff" <> _} =
             conn
             |> as(admin, network)
             |> post("/dashboard/network/users/#{manager.id}/block", %{reason: "Spam"})
             |> json_response(403)

    assert is_nil(Castmill.Accounts.get_user(manager.id).blocked_at)

    member = user_fixture(%{network_id: network.id})
    CastmillWeb.Endpoint.subscribe("user_socket:#{member.id}")
    Phoenix.PubSub.subscribe(Castmill.PubSub, "users:#{member.id}")

    assert %{"success" => true} =
             build_conn()
             |> as(admin, network)
             |> post("/dashboard/network/users/#{member.id}/block", %{reason: "Spam"})
             |> json_response(200)

    assert_receive %Phoenix.Socket.Broadcast{event: "disconnect"}
    assert_receive :access_revoked

    # A blocked user cannot become staff.
    assert build_conn()
           |> as(admin, network)
           |> put("/dashboard/network/users/#{member.id}/role", %{role: "manager"})
           |> json_response(409)
  end
end

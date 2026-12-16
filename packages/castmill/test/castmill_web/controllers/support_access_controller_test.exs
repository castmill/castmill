defmodule CastmillWeb.SupportAccessControllerTest do
  use CastmillWeb.ConnCase

  import Ecto.Query

  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures

  alias Castmill.{Networks, Organizations, SupportAccess}
  alias Castmill.SupportAccess.SupportGrant

  setup do
    network = network_fixture()
    organization = organization_fixture(%{network_id: network.id})
    customer = user_fixture(%{network_id: network.id})
    {:ok, _} = Organizations.add_user(organization.id, customer.id, :admin)
    manager = user_fixture(%{network_id: network.id, network_role: :manager})
    network_admin = user_fixture(%{network_id: network.id, network_role: :admin})

    {:ok, grant} =
      SupportAccess.grant(organization, manager, origin: :onboarding, actor_id: manager.id)

    %{
      network: network,
      organization: organization,
      customer: customer,
      manager: manager,
      network_admin: network_admin,
      grant: grant
    }
  end

  defp as(conn, user, network) do
    conn
    |> Plug.Test.init_test_session(user_id: user.id)
    |> assign(:current_user, user)
    |> put_req_header("accept", "application/json")
    |> put_req_header("origin", network.domain)
  end

  defp support_path(org, suffix \\ ""),
    do: "/dashboard/organizations/#{org.id}/support-access#{suffix}"

  test "the members route follows the same rules to end support access", %{
    conn: conn,
    network: network,
    organization: org,
    manager: manager,
    grant: grant
  } do
    temporary_admin = user_fixture(%{network_id: network.id})

    {:ok, _} = Organizations.add_user(org.id, temporary_admin.id, :admin)

    Castmill.Repo.update_all(
      from(ou in Castmill.Organizations.OrganizationsUsers,
        where: ou.user_id == ^temporary_admin.id
      ),
      set: [expires_at: DateTime.add(DateTime.utc_now(), 3600)]
    )

    path = "/dashboard/organizations/#{org.id}/members/#{manager.id}"

    assert %{"error" => "forbidden"} =
             conn |> as(temporary_admin, network) |> delete(path) |> json_response(403)

    assert Castmill.Repo.get!(SupportGrant, grant.id).status == "active"
  end

  test "GET lists grants, limits and what the caller may do", %{
    conn: conn,
    network: network,
    organization: org,
    customer: customer,
    manager: manager,
    grant: grant
  } do
    body = conn |> as(customer, network) |> get(support_path(org)) |> json_response(200)
    assert [%{"id" => id, "user_email" => email, "role" => "manager"}] = body["active"]
    assert {id, email} == {grant.id, manager.email}
    assert body["history"] == []
    assert body["limits"] == %{"default_days" => 14, "max_days" => 30}
    assert body["permissions"] == %{"extend" => true, "end" => true, "convert" => true}

    body = build_conn() |> as(manager, network) |> get(support_path(org)) |> json_response(200)
    assert body["permissions"] == %{"extend" => false, "end" => false, "convert" => false}
  end

  test "GET is refused to people outside the organization", %{
    conn: conn,
    network: network,
    organization: org
  } do
    outsider = user_fixture(%{network_id: network.id})
    assert conn |> as(outsider, network) |> get(support_path(org)) |> json_response(403)
  end

  test "network admins see an organization they are not in", %{
    conn: conn,
    network: network,
    organization: org,
    network_admin: admin
  } do
    body = conn |> as(admin, network) |> get(support_path(org)) |> json_response(200)
    assert body["permissions"] == %{"extend" => false, "end" => true, "convert" => false}
  end

  test "PATCH days extends for permanent admins only", %{
    conn: conn,
    network: network,
    organization: org,
    customer: customer,
    manager: manager,
    grant: grant
  } do
    assert %{"data" => %{"expires_at" => expires_at}} =
             conn
             |> as(customer, network)
             |> patch(support_path(org, "/grants/#{grant.id}"), %{days: 3})
             |> json_response(200)

    {:ok, expires_at, _} = DateTime.from_iso8601(expires_at)
    assert DateTime.diff(expires_at, grant.expires_at) == 3 * 86_400

    assert %{"error" => "forbidden"} =
             build_conn()
             |> as(manager, network)
             |> patch(support_path(org, "/grants/#{grant.id}"), %{days: 3})
             |> json_response(403)

    assert %{"error" => "days_or_convert_required"} =
             build_conn()
             |> as(customer, network)
             |> patch(support_path(org, "/grants/#{grant.id}"), %{})
             |> json_response(422)

    assert %{"error" => "not_found"} =
             build_conn()
             |> as(customer, network)
             |> patch(support_path(org, "/grants/#{Ecto.UUID.generate()}"), %{days: 1})
             |> json_response(404)
  end

  test "PATCH convert makes the member permanent", %{
    conn: conn,
    network: network,
    organization: org,
    customer: customer,
    manager: manager,
    grant: grant
  } do
    assert %{"data" => %{"status" => "ended", "end_reason" => "converted"}} =
             conn
             |> as(customer, network)
             |> patch(support_path(org, "/grants/#{grant.id}"), %{convert: "editor"})
             |> json_response(200)

    assert Organizations.get_user_role(org.id, manager.id) == :editor

    assert %{"error" => "not_active"} =
             build_conn()
             |> as(customer, network)
             |> patch(support_path(org, "/grants/#{grant.id}"), %{days: 1})
             |> json_response(409)
  end

  test "PATCH convert with an unknown role is refused", %{
    conn: conn,
    network: network,
    organization: org,
    customer: customer,
    grant: grant
  } do
    assert %{"error" => "invalid_role"} =
             conn
             |> as(customer, network)
             |> patch(support_path(org, "/grants/#{grant.id}"), %{convert: "boss"})
             |> json_response(422)
  end

  test "DELETE: the grantee leaves, members cannot end it", %{
    conn: conn,
    network: network,
    organization: org,
    manager: manager,
    grant: grant
  } do
    member = user_fixture(%{network_id: network.id})
    {:ok, _} = Organizations.add_user(org.id, member.id, :member)

    assert conn
           |> as(member, network)
           |> delete(support_path(org, "/grants/#{grant.id}"))
           |> json_response(403)

    assert %{"data" => %{"end_reason" => "left"}} =
             build_conn()
             |> as(manager, network)
             |> delete(support_path(org, "/grants/#{grant.id}"))
             |> json_response(200)
  end

  test "DELETE: network admins revoke", %{
    conn: conn,
    network: network,
    organization: org,
    network_admin: admin,
    grant: grant
  } do
    assert %{"data" => %{"end_reason" => "revoked"}} =
             conn
             |> as(admin, network)
             |> delete(support_path(org, "/grants/#{grant.id}"))
             |> json_response(200)

    assert Castmill.Repo.get!(SupportGrant, grant.id).ended_by_id == admin.id
  end

  test "the members list and permissions show support access", %{
    conn: conn,
    network: network,
    organization: org,
    manager: manager,
    customer: customer,
    grant: grant
  } do
    %{"data" => members} =
      conn
      |> as(customer, network)
      |> get("/dashboard/organizations/#{org.id}/members")
      |> json_response(200)

    assert %{"support" => true, "support_grant_id" => grant_id} =
             Enum.find(members, &(&1["user_id"] == manager.id))

    assert grant_id == grant.id
    assert %{"support" => false} = Enum.find(members, &(&1["user_id"] == customer.id))

    assert %{"support_access" => %{"grant_id" => ^grant_id, "origin" => "onboarding"}} =
             build_conn()
             |> as(manager, network)
             |> get("/dashboard/organizations/#{org.id}/permissions")
             |> json_response(200)

    assert %{"support_access" => nil} =
             build_conn()
             |> as(customer, network)
             |> get("/dashboard/organizations/#{org.id}/permissions")
             |> json_response(200)
  end

  test "removing a support member through the members route ends the grant", %{
    conn: conn,
    network: network,
    organization: org,
    manager: manager,
    customer: customer,
    grant: grant
  } do
    conn
    |> as(customer, network)
    |> delete("/dashboard/organizations/#{org.id}/members/#{manager.id}")
    |> json_response(200)

    assert %{status: "ended", end_reason: "revoked"} =
             Castmill.Repo.get!(SupportGrant, grant.id)

    # Network role changes still go through the network
    assert Networks.network_role(manager.id, network.id) == :manager
  end

  describe "credentials that outlive time-limited access" do
    setup %{organization: org} do
      {:ok, feed} = Castmill.Feeds.create_feed(org.id, %{"name" => "Posts"})
      %{feed: feed}
    end

    defp tokens_path(org, feed), do: "/dashboard/organizations/#{org.id}/feeds/#{feed.id}/tokens"

    test "support staff cannot create feed tokens; permanent members can", %{
      conn: conn,
      network: network,
      organization: org,
      manager: manager,
      customer: customer,
      feed: feed
    } do
      # Support staff still manage the feed and see its tokens.
      assert %{"data" => []} =
               conn |> as(manager, network) |> get(tokens_path(org, feed)) |> json_response(200)

      assert build_conn()
             |> as(manager, network)
             |> post(tokens_path(org, feed), %{"name" => "Make"})
             |> json_response(403)

      assert Castmill.Feeds.list_tokens(feed) == []

      assert %{"secret" => "cmfeed_" <> _} =
               build_conn()
               |> as(customer, network)
               |> post(tokens_path(org, feed), %{"name" => "Make"})
               |> json_response(201)
    end

    test "support access in a parent organization cannot create feed tokens in its children", %{
      conn: conn,
      network: network,
      organization: org,
      manager: manager
    } do
      child =
        organization_fixture(%{network_id: network.id, organization_id: org.id, name: "Child"})

      {:ok, feed} = Castmill.Feeds.create_feed(child.id, %{"name" => "Child posts"})

      assert conn
             |> as(manager, network)
             |> post(tokens_path(child, feed), %{"name" => "Make"})
             |> json_response(403)
    end

    test "time-limited admins cannot create agents or rotate their credentials", %{
      conn: conn,
      network: network,
      organization: org,
      customer: customer
    } do
      temporary_admin = user_fixture(%{network_id: network.id})
      {:ok, _} = Organizations.add_user(org.id, temporary_admin.id, :admin)

      Castmill.Repo.update_all(
        from(ou in Castmill.Organizations.OrganizationsUsers,
          where: ou.user_id == ^temporary_admin.id
        ),
        set: [expires_at: DateTime.add(DateTime.utc_now(), 3600)]
      )

      agents_path = "/dashboard/organizations/#{org.id}/agents"

      assert conn
             |> as(temporary_admin, network)
             |> post(agents_path, %{"agent" => %{"name" => "Menu bot"}})
             |> json_response(403)

      assert %{"data" => %{"id" => agent_id}} =
               build_conn()
               |> as(customer, network)
               |> post(agents_path, %{"agent" => %{"name" => "Menu bot"}})
               |> json_response(201)

      # It still manages the agents it may see.
      assert build_conn()
             |> as(temporary_admin, network)
             |> get(agents_path)
             |> json_response(200)

      assert build_conn()
             |> as(temporary_admin, network)
             |> post("#{agents_path}/#{agent_id}/credentials")
             |> json_response(403)
    end
  end
end

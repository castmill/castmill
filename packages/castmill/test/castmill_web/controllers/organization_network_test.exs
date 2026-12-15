defmodule CastmillWeb.OrganizationNetworkTest do
  use CastmillWeb.ConnCase, async: true

  import Castmill.AccountsFixtures
  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures

  alias Castmill.Organizations

  # The token-authenticated API may change an organization's parent but
  # never its network.
  test "the trusted API cannot move an organization to another network", %{conn: conn} do
    network = network_fixture()
    organization = organization_fixture(%{network_id: network.id})
    user = user_fixture(%{organization_id: organization.id})
    other = network_fixture()

    token =
      access_token_fixture(%{
        secret: "root:#{System.unique_integer([:positive])}",
        user_id: user.id,
        is_root: true
      })

    conn =
      conn
      |> put_req_header("accept", "application/json")
      |> put_req_header("authorization", "Bearer #{token.secret}")
      |> put("/api/organizations/#{organization.id}", %{"network_id" => other.id})

    assert %{"errors" => %{"network_id" => ["cannot be changed"]}} = json_response(conn, 422)
    assert Organizations.get_organization!(organization.id).network_id == network.id
  end
end

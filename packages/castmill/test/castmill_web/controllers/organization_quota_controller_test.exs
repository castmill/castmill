defmodule CastmillWeb.OrganizationQuotaControllerTest do
  use CastmillWeb.ConnCase

  import Castmill.QuotasFixtures
  alias CastmillWeb.Router.Helpers, as: Routes

  @organization_id "00000000-0000-0000-0000-000000000000"

  @moduletag :skip

  setup %{conn: conn} do
    {:ok, conn: put_req_header(conn, "accept", "application/json")}
  end

  describe "index" do
    test "lists all quotas for an organization", %{conn: conn} do
      quota = quota_organization_fixture(%{organization_id: @organization_id, resource: :medias})

      conn =
        get(conn, Routes.organization_organization_quota_path(conn, :index, @organization_id))

      assert json_response(conn, 200)["data"] == [
               %{
                 "organization_id" => @organization_id,
                 "resource" => "medias",
                 "max" => quota.max
               }
             ]
    end
  end

  describe "show" do
    test "renders a quota when data is valid", %{conn: conn} do
      quota = quota_organization_fixture(%{organization_id: @organization_id, resource: :medias})

      conn =
        get(
          conn,
          Routes.organization_organization_quota_path(
            conn,
            :show,
            @organization_id,
            quota.resource
          )
        )

      assert json_response(conn, 200)["data"] == %{
               "organization_id" => @organization_id,
               "resource" => "medias",
               "max" => quota.max
             }
    end

    test "returns 404 when quota for resource does not exist", %{conn: conn} do
      assert_error_sent 404, fn ->
        get(
          conn,
          Routes.organization_organization_quota_path(
            conn,
            :show,
            @organization_id,
            "non_existent_resource"
          )
        )
      end
    end
  end
end

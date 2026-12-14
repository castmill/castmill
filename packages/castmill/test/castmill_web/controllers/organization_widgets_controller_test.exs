defmodule CastmillWeb.OrganizationWidgetsControllerTest do
  @moduledoc """
  Tests for widget-related endpoints in the OrganizationController.
  """
  use CastmillWeb.ConnCase, async: true

  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.PlaylistsFixtures

  alias Castmill.Organizations
  alias Castmill.Accounts

  describe "GET /dashboard/organizations/:organization_id/widgets/:widget_id" do
    setup do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})

      {:ok, user} =
        Accounts.create_user(%{
          email: "test@test.com",
          name: "Test User",
          network_id: network.id
        })

      {:ok, _} = Organizations.set_user_role(organization.id, user.id, :member)

      # Create a test widget with minimal required fields
      widget =
        widget_fixture(%{
          name: "Test Widget",
          slug: "test-widget-#{System.unique_integer([:positive])}",
          template: %{
            "type" => "text",
            "name" => "text",
            "opts" => %{"text" => "Hello"}
          }
        })

      %{
        organization: organization,
        user: user,
        widget: widget,
        network: network
      }
    end

    test "returns widget details for authenticated user", %{
      conn: conn,
      organization: org,
      user: user,
      widget: widget
    } do
      conn =
        conn
        |> assign(:current_user, user)
        |> get("/dashboard/organizations/#{org.id}/widgets/#{widget.id}")

      assert %{"data" => widget_data} = json_response(conn, 200)
      assert widget_data["id"] == widget.id
      assert widget_data["name"] == widget.name
      assert widget_data["slug"] == widget.slug
    end

    test "returns 404 for non-existent widget", %{
      conn: conn,
      organization: org,
      user: user
    } do
      conn =
        conn
        |> assign(:current_user, user)
        |> get("/dashboard/organizations/#{org.id}/widgets/999999")

      assert json_response(conn, 404)["errors"]["detail"] == "Widget not found"
    end

    test "returns 401 for unauthenticated request", %{
      conn: conn,
      organization: org,
      widget: widget
    } do
      conn = get(conn, "/dashboard/organizations/#{org.id}/widgets/#{widget.id}")

      assert json_response(conn, 401)
    end
  end

  describe "GET /dashboard/organizations/:organization_id/widgets" do
    setup do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})

      {:ok, user} =
        Accounts.create_user(%{
          email: "list-test@test.com",
          name: "List Test User",
          network_id: network.id
        })

      {:ok, _} = Organizations.set_user_role(organization.id, user.id, :member)

      %{
        organization: organization,
        user: user,
        network: network
      }
    end

    test "returns list of widgets for authenticated user", %{
      conn: conn,
      organization: org,
      user: user
    } do
      conn =
        conn
        |> assign(:current_user, user)
        |> get("/dashboard/organizations/#{org.id}/widgets")

      assert %{"data" => widgets, "count" => _count} = json_response(conn, 200)
      assert is_list(widgets)
    end

    test "returns 401 for unauthenticated request", %{
      conn: conn,
      organization: org
    } do
      conn = get(conn, "/dashboard/organizations/#{org.id}/widgets")

      assert json_response(conn, 401)
    end
  end

  describe "widget authors and drafts" do
    setup do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})

      users =
        for role <- [:admin, :manager, :member], into: %{} do
          user = user_fixture(%{network_id: network.id})
          {:ok, _} = Organizations.set_user_role(organization.id, user.id, role)
          {role, user}
        end

      {:ok, %{widget: draft_widget}} =
        Castmill.Widgets.Authoring.create_widget(organization.id, users.admin.id, %{
          "name" => "Draft #{System.unique_integer([:positive])}",
          "starter" => "blank"
        })

      published =
        widget_fixture(%{
          is_system: false,
          organization_id: organization.id,
          name: "Published #{System.unique_integer([:positive])}"
        })

      %{organization: organization, users: users, draft: draft_widget, published: published}
    end

    test "managers update the organization's widgets like admins; members can't", ctx do
      for {role, status} <- [admin: 200, manager: 200, member: 403] do
        conn =
          build_conn()
          |> assign(:current_user, ctx.users[role])
          |> patch(
            "/dashboard/organizations/#{ctx.organization.id}/widgets/#{ctx.published.id}",
            %{
              "name" => "Renamed by #{role} #{System.unique_integer([:positive])}"
            }
          )

        assert conn.status == status, "#{role}"
      end
    end

    test "a description that would take the draft over its budget is a 422", ctx do
      alias Castmill.Widgets.{Authoring, WidgetDraft}
      {:ok, draft} = Authoring.get_draft(ctx.organization.id, ctx.draft.id)
      fixture = %{"name" => "Pad", "data" => %{"pad" => ""}}
      size = draft |> WidgetDraft.document() |> Jason.encode!() |> byte_size()
      # 20 bytes under the budget, with the comma before the fixture.
      pad = 8_000_000 - 20 - size - 1 - byte_size(Jason.encode!(fixture))
      fixture = put_in(fixture, ["data", "pad"], String.duplicate("x", pad))
      op = %{"op" => "add", "path" => "/fixtures/-", "value" => fixture}

      {:ok, _} =
        Authoring.apply_ops(ctx.organization.id, ctx.users.admin.id, ctx.draft.id, 0, [op])

      conn =
        build_conn()
        |> assign(:current_user, ctx.users.admin)
        |> patch("/dashboard/organizations/#{ctx.organization.id}/widgets/#{ctx.draft.id}", %{
          "description" => String.duplicate("d", 200)
        })

      assert %{"error" => "the draft would exceed " <> _} = json_response(conn, 422)
    end

    test "lists unpublished widgets only to authors who ask for drafts", ctx do
      list = fn query, role ->
        build_conn()
        |> assign(:current_user, ctx.users[role])
        |> get("/dashboard/organizations/#{ctx.organization.id}/widgets", query)
        |> json_response(200)
        |> Map.fetch!("data")
        |> Enum.map(&{&1["id"], &1["published"]})
      end

      params = %{"page_size" => "100"}
      drafts = Map.put(params, "drafts", "true")
      has_draft? = &Enum.any?(&1, fn {id, _} -> id == ctx.draft.id end)
      assert {ctx.published.id, true} in list.(params, :manager)
      refute has_draft?.(list.(params, :manager))
      assert {ctx.draft.id, false} in list.(drafts, :manager)
      # Members can't author, so they never see unpublished drafts.
      refute has_draft?.(list.(drafts, :member))
      assert {ctx.published.id, true} in list.(drafts, :member)
    end
  end
end

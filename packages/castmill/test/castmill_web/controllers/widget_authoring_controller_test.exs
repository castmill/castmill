defmodule CastmillWeb.WidgetAuthoringControllerTest do
  # Not async: assets use the in-process public storage fake.
  use CastmillWeb.ConnCase, async: false

  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.PlaylistsFixtures

  alias Castmill.{Organizations, Quotas, Repo, Resources}
  alias Castmill.Widgets.{Authoring, Widget}

  @png <<0x89, "PNG", 13, 10, 26, 10, "rest of the image">>

  setup %{conn: conn} do
    Castmill.PublicStorage.Fake.install()
    network = network_fixture()
    organization = organization_fixture(%{network_id: network.id})

    users =
      Map.new([:admin, :manager, :member, :guest], fn role ->
        user = user_fixture(%{network_id: network.id})
        {:ok, _} = Organizations.set_user_role(organization.id, user.id, role)
        {role, user}
      end)

    %{
      conn: put_req_header(conn, "accept", "application/json"),
      organization: organization,
      users: users,
      base: "/dashboard/organizations/#{organization.id}/widgets"
    }
  end

  defp as(conn, user), do: assign(conn, :current_user, user)

  defp create(ctx, role \\ :admin, attrs \\ %{"starter" => "announcement"}) do
    attrs = Map.put_new(attrs, "name", "Notice #{System.unique_integer([:positive])}")

    ctx.conn
    |> as(ctx.users[role])
    |> post(ctx.base, attrs)
    |> json_response(201)
    |> Map.fetch!("data")
  end

  defp patch_ops(ctx, widget_id, base_revision, ops, role \\ :admin) do
    ctx.conn
    |> as(ctx.users[role])
    |> patch("#{ctx.base}/#{widget_id}/draft", %{"base_revision" => base_revision, "ops" => ops})
  end

  defp upload(ctx, widget_id, attrs) do
    ctx.conn
    |> as(ctx.users.admin)
    |> post("#{ctx.base}/#{widget_id}/assets", attrs)
  end

  describe "permissions" do
    test "admins and managers author organization widgets", ctx do
      for role <- [:admin, :manager] do
        %{"widget" => widget} = create(ctx, role)

        assert %{"data" => %{"revision" => 1}} =
                 ctx
                 |> patch_ops(widget["id"], 0, [replace_title("By #{role}")], role)
                 |> json_response(200)
      end
    end

    test "members and guests can't author", ctx do
      %{"widget" => %{"id" => id}} = create(ctx)

      for role <- [:member, :guest] do
        conn = as(ctx.conn, ctx.users[role])

        assert json_response(post(conn, ctx.base, %{"name" => "X", "starter" => "blank"}), 403)
        assert json_response(get(conn, "#{ctx.base}/starters"), 403)
        assert json_response(get(conn, "#{ctx.base}/#{id}/draft"), 403)
        assert json_response(patch_ops(ctx, id, 0, [replace_title("x")], role), 403)

        assert json_response(
                 post(conn, "#{ctx.base}/#{id}/publish", %{"base_revision" => 0}),
                 403
               )

        assert json_response(post(conn, "#{ctx.base}/#{id}/clone", %{}), 403)
      end
    end

    test "another organization's widgets and routes are out of reach", ctx do
      other = organization_fixture(%{network_id: ctx.organization.network_id, name: "Other"})

      {:ok, %{widget: foreign}} =
        Authoring.create_widget(other.id, nil, %{"name" => "Foreign", "starter" => "blank"})

      conn = as(ctx.conn, ctx.users.admin)
      path = "#{ctx.base}/#{foreign.id}"

      assert json_response(get(conn, "#{path}/draft"), 404)
      assert json_response(patch_ops(ctx, foreign.id, 0, [replace_title("x")]), 404)
      assert json_response(post(conn, "#{path}/publish", %{"base_revision" => 0}), 404)
      assert json_response(post(conn, "#{path}/clone", %{}), 404)
      assert json_response(delete(conn, "#{path}/fixtures/Default"), 404)
      assert json_response(get(conn, "#{path}/designer"), 404)

      assert json_response(
               upload(ctx, foreign.id, %{
                 "category" => "images",
                 "filename" => "a.png",
                 "content_base64" => Base.encode64(@png)
               }),
               404
             )

      # Their organization's routes need a role there.
      other_base = "/dashboard/organizations/#{other.id}/widgets/#{foreign.id}"
      assert json_response(get(conn, "#{other_base}/draft"), 403)
      assert Repo.get_by!(Castmill.Widgets.WidgetDraft, widget_id: foreign.id).revision == 0
    end

    test "system widgets are read-only: clone them instead", ctx do
      system = widget_fixture(%{name: "Clock #{System.unique_integer([:positive])}"})
      conn = as(ctx.conn, ctx.users.admin)

      assert json_response(get(conn, "#{ctx.base}/#{system.id}/draft"), 404)
      assert json_response(patch_ops(ctx, system.id, 0, [replace_title("x")]), 404)
      assert json_response(post(conn, "#{ctx.base}/#{system.id}/publish", %{}), 404)

      assert %{"data" => %{"widget" => clone}} =
               json_response(post(conn, "#{ctx.base}/#{system.id}/clone", %{}), 201)

      assert clone["can_manage"] and clone["published"] == false
      assert Repo.get!(Widget, system.id).template == system.template
    end
  end

  describe "create and starters" do
    test "lists starters and creates a draft widget from one", ctx do
      conn = as(ctx.conn, ctx.users.admin)
      starters = json_response(get(conn, "#{ctx.base}/starters"), 200)["data"]
      assert "announcement" in Enum.map(starters, & &1["id"])
      refute Enum.any?(starters, &Map.has_key?(&1, "preview"))

      previews = json_response(get(conn, "#{ctx.base}/starters?preview=true"), 200)["data"]
      clock = Enum.find(previews, &(&1["id"] == "clock"))
      assert clock["preview"]["template"]["type"] == "group"
      assert clock["preview"]["fixture"]["name"] == "Default"
      assert is_map(clock["preview"]["options_schema"])

      %{"widget" => widget, "draft" => draft, "report" => report} =
        create(ctx, :admin, %{"name" => "Lobby", "starter" => "announcement"})

      assert %{"name" => "Lobby", "published" => false, "scope" => "organization"} = widget
      assert %{"revision" => 0, "outline" => %{"type" => "group", "id" => id}} = draft
      assert is_binary(id)
      refute Map.has_key?(draft, "template")
      assert report["valid"]
    end

    test "creates from given sections, and reports bad input", ctx do
      %{"widget" => %{"id" => _}} =
        create(ctx, :admin, %{"template" => %{"type" => "group", "components" => []}})

      conn = as(ctx.conn, ctx.users.admin)

      assert %{"code" => "unknown_starter"} =
               json_response(post(conn, ctx.base, %{"name" => "X", "starter" => "nope"}), 422)

      assert %{"code" => "invalid_document"} =
               json_response(post(conn, ctx.base, %{"name" => "X", "template" => "no"}), 422)
    end
  end

  describe "GET draft" do
    test "returns the outline by default, sections and a node on request", ctx do
      %{"widget" => %{"id" => id}} = create(ctx)
      conn = as(ctx.conn, ctx.users.admin)

      %{"outline" => outline} = json_response(get(conn, "#{ctx.base}/#{id}/draft"), 200)["data"]
      [_bar, content | _] = outline["children"]
      title = Enum.find(content["children"], &(&1["name"] == "title"))
      assert "options.title" in title["bindings"]
      assert is_binary(title["style"]) and String.length(title["style"]) <= 48

      data =
        json_response(
          get(conn, "#{ctx.base}/#{id}/draft?sections=template,schemas&node_id=#{title["id"]}"),
          200
        )["data"]

      assert data["template"]["$id"] == outline["id"]
      assert data["options_schema"]["title"]["type"] == "string"
      assert data["data_schema"] == %{}
      refute Map.has_key?(data, "outline")
      assert data["node"]["$id"] == title["id"]
      assert String.starts_with?(data["node_path"], "/template/components/")

      assert json_response(get(conn, "#{ctx.base}/#{id}/draft?sections=everything"), 400)
      assert json_response(get(conn, "#{ctx.base}/#{id}/draft?sections[][foo]=bar"), 400)
      assert json_response(get(conn, "#{ctx.base}/#{id}/draft?node_id=missing"), 404)
    end
  end

  describe "PATCH draft" do
    test "applies ops and returns 409 with the current revision on conflict", ctx do
      %{"widget" => %{"id" => id}} = create(ctx)

      assert %{"data" => %{"revision" => 1, "report" => %{"valid" => true}}} =
               ctx |> patch_ops(id, 0, [replace_title("One")]) |> json_response(200)

      assert %{"code" => "conflict", "revision" => 1} =
               ctx |> patch_ops(id, 0, [replace_title("Two")]) |> json_response(409)

      assert %{"code" => "invalid_op", "index" => 0} =
               ctx
               |> patch_ops(id, 1, [%{"op" => "remove", "path" => "/settings/missing"}])
               |> json_response(422)
    end
  end

  describe "publish" do
    test "publishes, and refuses versions that break saved playlist items", ctx do
      %{"widget" => %{"id" => id}} = create(ctx)
      conn = as(ctx.conn, ctx.users.admin)

      assert %{"data" => %{"version" => 1, "widget" => %{"published" => true}}} =
               json_response(
                 post(conn, "#{ctx.base}/#{id}/publish", %{"base_revision" => 0}),
                 200
               )

      playlist = playlist_fixture(%{organization_id: ctx.organization.id})
      {:ok, _} = Resources.insert_item_into_playlist(playlist.id, nil, id, 0, 1000, %{})

      required = %{"type" => "number", "required" => true}

      %{"data" => %{"revision" => revision}} =
        ctx
        |> patch_ops(id, 0, [
          %{"op" => "add", "path" => "/options_schema/count", "value" => required},
          %{"op" => "add", "path" => "/fixtures/0/options/count", "value" => 1}
        ])
        |> json_response(200)

      assert %{"code" => "incompatible", "total" => 1, "items" => [item]} =
               json_response(
                 post(conn, "#{ctx.base}/#{id}/publish", %{"base_revision" => revision}),
                 409
               )

      assert item["playlist_id"] == playlist.id

      assert %{"code" => "conflict"} =
               json_response(
                 post(conn, "#{ctx.base}/#{id}/publish", %{"base_revision" => 0}),
                 409
               )

      assert %{"data" => %{"revision" => _}} =
               json_response(post(conn, "#{ctx.base}/#{id}/discard", %{}), 200)
    end
  end

  describe "clone" do
    test "gives each clone a unique name and slug", ctx do
      %{"widget" => source} =
        create(ctx, :admin, %{"name" => "Menu", "starter" => "announcement"})

      conn = as(ctx.conn, ctx.users.admin)

      clones =
        for _ <- 1..2 do
          json_response(post(conn, "#{ctx.base}/#{source["id"]}/clone", %{}), 201)["data"][
            "widget"
          ]
        end

      assert Enum.map(clones, & &1["name"]) == ["Menu (2)", "Menu (3)"]
      slugs = [source["slug"] | Enum.map(clones, & &1["slug"])]
      assert length(Enum.uniq(slugs)) == 3

      assert %{"data" => %{"widget" => %{"name" => "Menu copy"}}} =
               json_response(
                 post(conn, "#{ctx.base}/#{source["id"]}/clone", %{"name" => "Menu copy"}),
                 201
               )
    end
  end

  describe "fixtures" do
    test "validates fixtures against the data schema", ctx do
      %{"widget" => %{"id" => id}} = create(ctx, :admin, %{"starter" => "big-number"})
      conn = as(ctx.conn, ctx.users.admin)
      url = "#{ctx.base}/#{id}/fixtures/Flat"

      assert %{"code" => "invalid_fixture"} =
               json_response(put(conn, url, %{"data" => %{"value" => "lots"}}), 422)

      assert %{"data" => %{"revision" => 1}} =
               json_response(put(conn, url, %{"data" => %{"value" => 0}, "active" => true}), 200)

      {:ok, draft} = Authoring.get_draft(ctx.organization.id, id)
      assert draft.active_fixture == "Flat"

      # New fixtures carry the options schema defaults.
      assert List.last(draft.fixtures) == %{
               "name" => "Flat",
               "options" => hd(draft.fixtures)["options"],
               "data" => %{"value" => 0}
             }

      assert %{"data" => %{"revision" => 2}} = json_response(delete(conn, url), 200)
      {:ok, draft} = Authoring.get_draft(ctx.organization.id, id)
      assert draft.active_fixture == "Growing"
      refute Enum.any?(draft.fixtures, &(&1["name"] == "Flat"))
      assert json_response(delete(conn, url), 404)
    end
  end

  describe "assets" do
    test "uploads to public storage, returns the reference and refuses deleting it in use", ctx do
      %{"widget" => %{"id" => id}} = create(ctx)

      assert %{"data" => %{"reference" => "{{asset:images.logo}}", "revision" => 1}} =
               ctx
               |> upload(id, %{
                 "category" => "images",
                 "name" => "logo",
                 "filename" => "logo.png",
                 "content_base64" => Base.encode64(@png)
               })
               |> json_response(200)

      {:ok, draft} = Authoring.get_draft(ctx.organization.id, id)

      assert %{
               "path" => "assets/images/logo.png",
               "url" => "https://cdn.test/" <> key,
               "key" => key
             } =
               draft.assets["images"]["logo"]

      assert draft.asset_keys == [key]
      assert Map.has_key?(Castmill.PublicStorage.Fake.files(), key)

      assert Quotas.get_quota_used_for_organization(ctx.organization.id, :storage) ==
               byte_size(@png)

      image = %{
        "type" => "image",
        "name" => "logo",
        "opts" => %{"url" => "{{asset:images.logo}}"}
      }

      %{
        "data" => %{"revision" => 2, "report" => %{"valid" => true}, "assigned_ids" => [image_id]}
      } =
        ctx
        |> patch_ops(id, 1, [
          %{"op" => "add", "path" => "/template/components/-", "value" => image}
        ])
        |> json_response(200)

      conn = as(ctx.conn, ctx.users.admin)

      assert %{"code" => "asset_in_use"} =
               json_response(delete(conn, "#{ctx.base}/#{id}/assets/images/logo"), 409)

      %{"data" => %{"revision" => 3}} =
        ctx
        |> patch_ops(id, 2, [%{"op" => "remove", "path" => "node:#{image_id}"}])
        |> json_response(200)

      assert %{"data" => %{"revision" => 4}} =
               json_response(delete(conn, "#{ctx.base}/#{id}/assets/images/logo"), 200)

      refute Map.has_key?(Castmill.PublicStorage.Fake.files(), key)
      assert Quotas.get_quota_used_for_organization(ctx.organization.id, :storage) == 0
      assert json_response(delete(conn, "#{ctx.base}/#{id}/assets/images/logo"), 404)
    end

    test "refuses files that break the package asset rules", ctx do
      %{"widget" => %{"id" => id}} = create(ctx)

      for {filename, body} <- [
            {"logo.png", "not a png"},
            {"logo.exe", @png},
            {"logo.svg", ~s|<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>|},
            {"logo.svg", ~s|<svg onload="x()"></svg>|},
            {"logo.svg", ~s|<svg><a><set attributeName="href" to="#x"/></a></svg>|}
          ] do
        assert %{"code" => "invalid_asset"} =
                 ctx
                 |> upload(id, %{
                   "category" => "images",
                   "filename" => filename,
                   "content_base64" => Base.encode64(body)
                 })
                 |> json_response(422)
      end

      assert %{"code" => "invalid_asset"} =
               ctx
               |> upload(id, %{
                 "category" => "images",
                 "filename" => "a.png",
                 "content_base64" => "%"
               })
               |> json_response(422)

      assert Castmill.PublicStorage.Fake.files() == %{}

      svg =
        ~s|<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect fill="#fff"/></svg>|

      assert %{"data" => %{"reference" => "{{asset:icons.dot}}"}} =
               ctx
               |> upload(id, %{
                 "category" => "icons",
                 "filename" => "dot.svg",
                 "content_base64" => Base.encode64(svg)
               })
               |> json_response(200)
    end

    test "counts toward the storage quota", ctx do
      %{"widget" => %{"id" => id}} = create(ctx)
      Quotas.set_organization_quota(ctx.organization.id, :storage, 0)

      assert %{"code" => "quota_exceeded"} =
               ctx
               |> upload(id, %{
                 "category" => "images",
                 "filename" => "logo.png",
                 "content_base64" => Base.encode64(@png)
               })
               |> json_response(422)
    end

    test "deleting the widget deletes its uploaded files", ctx do
      %{"widget" => %{"id" => id}} = create(ctx)

      ctx
      |> upload(id, %{
        "category" => "images",
        "filename" => "logo.png",
        "content_base64" => Base.encode64(@png)
      })
      |> json_response(200)

      assert map_size(Castmill.PublicStorage.Fake.files()) == 1
      assert response(delete(as(ctx.conn, ctx.users.admin), "#{ctx.base}/#{id}"), 204)
      assert Castmill.PublicStorage.Fake.files() == %{}
    end
  end

  defp replace_title(value),
    do: %{"op" => "replace", "path" => "/options_schema/title/default", "value" => value}
end

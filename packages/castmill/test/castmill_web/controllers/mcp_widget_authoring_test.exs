defmodule CastmillWeb.MCPWidgetAuthoringTest do
  # Not async: assets use the in-process public storage and SafeHttp fakes.
  use CastmillWeb.ConnCase, async: false

  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import CastmillWeb.MCPHelpers

  alias Castmill.Agents
  alias Castmill.SafeHttp.FakeClient
  alias Castmill.Widgets.Authoring

  @png <<0x89, "PNG", 13, 10, 26, 10, "rest of the image">>
  @authoring_tools ~w(list_widget_starters create_widget get_widget_draft patch_widget_draft
                      set_widget_fixture upload_widget_asset delete_widget_asset publish_widget
                      clone_widget discard_widget_draft get_designer_state)

  setup do
    Castmill.PublicStorage.Fake.install()
    network = network_fixture()
    organization = organization_fixture(%{network_id: network.id})
    Castmill.Quotas.add_quota_to_organization(organization.id, :playlists, 10)

    {:ok, agent, secret} =
      Agents.create_agent(organization.id, %{"name" => "Designer", "role" => "editor"})

    %{organization: organization, network: network, agent: agent, secret: secret}
  end

  defp create(secret, args \\ %{"starter" => "announcement"}) do
    args = Map.put_new(args, "name", "Notice #{System.unique_integer([:positive])}")
    result = call_tool(secret, "create_widget", args)
    refute result["isError"], inspect(result)
    decode(result)
  end

  defp ok!(result) do
    refute result["isError"], inspect(result)
    decode(result)
  end

  defp error_text(result) do
    assert result["isError"]
    hd(result["content"])["text"]
  end

  # The first text node of a starter's outline.
  defp find_node(%{"type" => type} = node, type), do: node

  defp find_node(node, type),
    do: Enum.find_value(node["children"] || [], &find_node(&1, type))

  defp designer_url(ctx, widget_id) do
    "http://#{ctx.network.domain}/org/#{ctx.organization.id}/content/widgets/#{widget_id}/design"
  end

  describe "tools" do
    test "list_widget_starters returns the starters without translations", %{secret: secret} do
      starters = secret |> call_tool("list_widget_starters", %{}) |> ok!()

      assert %{"id" => "announcement", "name" => "Announcement", "aspect_ratio" => _} =
               Enum.find(starters, &(&1["id"] == "announcement"))

      refute Enum.any?(starters, &Map.has_key?(&1, "translations"))
    end

    test "create_widget creates a draft from a starter or inline sections", ctx do
      created = create(ctx.secret)
      id = created["widget"]["id"]

      assert %{
               "widget" => %{"published" => false},
               "revision" => 0,
               "outline" => %{"id" => root_id, "type" => "group"},
               "report" => %{"valid" => true, "errors" => 0, "findings" => []}
             } = created

      assert is_binary(root_id)
      assert created["designer_url"] == designer_url(ctx, id)

      inline =
        create(ctx.secret, %{
          "template" => %{"type" => "group", "name" => "root", "components" => [%{}]}
        })

      assert %{"report" => %{"valid" => false, "errors" => errors, "findings" => [finding | _]}} =
               inline

      assert errors > 0
      assert Map.keys(finding) -- ["severity", "rule", "node_id", "path", "message"] == []
    end

    test "get_widget_draft returns the outline, sections or one node", %{secret: secret} do
      %{"widget" => %{"id" => id}, "outline" => outline} = create(secret)

      assert %{"revision" => 0, "outline" => ^outline} =
               secret |> call_tool("get_widget_draft", %{"widget_id" => id}) |> ok!()

      sections =
        secret
        |> call_tool("get_widget_draft", %{"widget_id" => id, "sections" => ["schemas"]})
        |> ok!()

      assert %{"title" => _} = sections["options_schema"]
      refute Map.has_key?(sections, "outline")

      text = find_node(outline, "text")

      assert %{"node" => %{"$id" => node_id, "type" => "text"}, "node_path" => "/template" <> _} =
               secret
               |> call_tool("get_widget_draft", %{"widget_id" => id, "node_id" => text["id"]})
               |> ok!()

      assert node_id == text["id"]

      assert error_text(
               call_tool(secret, "get_widget_draft", %{"widget_id" => id, "node_id" => "x"})
             ) =~
               "404"
    end

    test "patch_widget_draft applies ops and reports conflicts", ctx do
      %{"widget" => %{"id" => id}, "outline" => outline} = create(ctx.secret)
      text = find_node(outline, "text")

      patched =
        ctx.secret
        |> call_tool("patch_widget_draft", %{
          "widget_id" => id,
          "base_revision" => 0,
          "ops" => [
            %{"op" => "replace", "path" => "node:#{text["id"]}/style/color", "value" => "#fff"},
            %{
              "op" => "add",
              "path" => "node:#{outline["id"]}/components/-",
              "value" => %{"type" => "group", "name" => "box", "style" => %{"width" => "1em"}}
            }
          ]
        })
        |> ok!()

      assert %{"revision" => 1, "assigned_ids" => [_], "report" => %{"valid" => true}} = patched
      assert patched["designer_url"] == designer_url(ctx, id)

      # A stale pointer into an array that changed since base_revision.
      text =
        ctx.secret
        |> call_tool("patch_widget_draft", %{
          "widget_id" => id,
          "base_revision" => 0,
          "ops" => [
            %{"op" => "remove", "path" => "/template/components/0"}
          ]
        })
        |> error_text()

      assert text =~ "409"
      assert text =~ ~s("revision":1)
    end

    test "set_widget_fixture saves named sample data", %{secret: secret, organization: org} do
      %{"widget" => %{"id" => id}} = create(secret)

      assert %{"revision" => 1, "report" => %{"valid" => true}, "designer_url" => _} =
               secret
               |> call_tool("set_widget_fixture", %{
                 "widget_id" => id,
                 "name" => "Big news",
                 "options" => %{"title" => "Opening day"},
                 "active" => true
               })
               |> ok!()

      {:ok, draft} = Authoring.get_draft(org.id, id)
      assert draft.active_fixture == "Big news"
    end

    test "upload_widget_asset accepts base64 or a URL within the size caps", ctx do
      FakeClient.install()
      %{"widget" => %{"id" => id}} = create(ctx.secret)

      assert %{"reference" => "{{asset:images.logo}}", "revision" => 1, "designer_url" => _} =
               ctx.secret
               |> call_tool("upload_widget_asset", %{
                 "widget_id" => id,
                 "category" => "images",
                 "name" => "logo",
                 "filename" => "logo.png",
                 "content_base64" => Base.encode64(@png)
               })
               |> ok!()

      FakeClient.stub("https://images.test/brand/mark.png", FakeClient.ok(@png, []))

      assert %{"reference" => "{{asset:images.mark}}", "revision" => 2} =
               ctx.secret
               |> call_tool("upload_widget_asset", %{
                 "widget_id" => id,
                 "category" => "images",
                 "url" => "https://images.test/brand/mark.png"
               })
               |> ok!()

      big = @png <> :binary.copy("x", 101 * 1024)
      FakeClient.stub("https://images.test/big.png", FakeClient.ok(big, []))

      text =
        ctx.secret
        |> call_tool("upload_widget_asset", %{
          "widget_id" => id,
          "category" => "icons",
          "url" => "https://images.test/big.png"
        })
        |> error_text()

      assert text =~ "422"
      assert text =~ "size cap"

      assert ctx.secret
             |> call_tool("upload_widget_asset", %{
               "widget_id" => id,
               "category" => "images",
               "url" => "https://nowhere.test/x.png"
             })
             |> error_text() =~ "Could not download"

      {:ok, draft} = Authoring.get_draft(ctx.organization.id, id)
      assert Map.keys(draft.assets["images"]) == ["logo", "mark"]
    end

    test "delete_widget_asset refuses assets in use", %{secret: secret} do
      %{"widget" => %{"id" => id}, "outline" => outline} = create(secret)

      %{"revision" => 1} =
        secret
        |> call_tool("upload_widget_asset", %{
          "widget_id" => id,
          "category" => "images",
          "filename" => "logo.png",
          "content_base64" => Base.encode64(@png)
        })
        |> ok!()

      %{"assigned_ids" => [image_id]} =
        secret
        |> call_tool("patch_widget_draft", %{
          "widget_id" => id,
          "base_revision" => 1,
          "ops" => [
            %{
              "op" => "add",
              "path" => "node:#{outline["id"]}/components/-",
              "value" => %{"type" => "image", "opts" => %{"url" => "{{asset:images.logo}}"}}
            }
          ]
        })
        |> ok!()

      args = %{"widget_id" => id, "category" => "images", "name" => "logo"}
      assert secret |> call_tool("delete_widget_asset", args) |> error_text() =~ "asset_in_use"

      %{"revision" => 3} =
        secret
        |> call_tool("patch_widget_draft", %{
          "widget_id" => id,
          "base_revision" => 2,
          "ops" => [%{"op" => "remove", "path" => "node:#{image_id}"}]
        })
        |> ok!()

      assert %{"revision" => 4, "designer_url" => _} =
               secret |> call_tool("delete_widget_asset", args) |> ok!()
    end

    test "publish_widget publishes the draft at base_revision", ctx do
      %{"widget" => %{"id" => id}} = create(ctx.secret)

      assert ctx.secret
             |> call_tool("publish_widget", %{"widget_id" => id, "base_revision" => 3})
             |> error_text() =~ "409"

      assert %{
               "widget" => %{"published" => true},
               "version" => 1,
               "revision" => 0,
               "report" => %{"valid" => true},
               "designer_url" => url
             } =
               ctx.secret
               # A numeric string is accepted; the result's revision is an integer.
               |> call_tool("publish_widget", %{"widget_id" => id, "base_revision" => "0"})
               |> ok!()

      assert url == designer_url(ctx, id)
    end

    test "clone_widget copies a widget into a new draft", ctx do
      %{"widget" => %{"id" => id}} = create(ctx.secret)

      cloned =
        ctx.secret |> call_tool("clone_widget", %{"widget_id" => id, "name" => "Copy"}) |> ok!()

      assert %{"widget" => %{"id" => clone_id, "name" => "Copy"}, "revision" => 0} = cloned
      assert clone_id != id
      assert %{"id" => _} = cloned["outline"]
      assert cloned["designer_url"] == designer_url(ctx, clone_id)
    end

    test "discard_widget_draft resets to the published version", %{secret: secret} do
      %{"widget" => %{"id" => id}} = create(secret)

      assert secret
             |> call_tool("discard_widget_draft", %{"widget_id" => id})
             |> error_text() =~ "not_published"

      ok!(call_tool(secret, "publish_widget", %{"widget_id" => id, "base_revision" => 0}))

      ok!(
        call_tool(secret, "patch_widget_draft", %{
          "widget_id" => id,
          "base_revision" => 0,
          "ops" => [
            %{"op" => "replace", "path" => "/options_schema/title/default", "value" => "x"}
          ]
        })
      )

      assert %{"revision" => 2, "report" => %{"valid" => true}, "designer_url" => _} =
               secret |> call_tool("discard_widget_draft", %{"widget_id" => id}) |> ok!()
    end

    test "get_designer_state returns the open sessions", ctx do
      %{"widget" => %{"id" => id}} = create(ctx.secret)

      assert %{"revision" => 0, "sessions" => [], "designer_url" => url} =
               ctx.secret |> call_tool("get_designer_state", %{"widget_id" => id}) |> ok!()

      assert url == designer_url(ctx, id)
    end

    test "validate_widget with draft: true returns the draft's full report", %{secret: secret} do
      %{"widget" => %{"id" => id}, "outline" => outline} = create(secret)

      %{"report" => %{"valid" => false}} =
        secret
        |> call_tool("patch_widget_draft", %{
          "widget_id" => id,
          "base_revision" => 0,
          "ops" => [
            %{
              "op" => "add",
              "path" => "node:#{outline["id"]}/components/-",
              "value" => %{"type" => "nope"}
            }
          ]
        })
        |> ok!()

      report =
        secret
        |> call_tool("validate_widget", %{"widget_id" => id, "draft" => true})
        |> ok!()

      assert %{"valid" => false, "findings" => [finding | _]} = report
      assert %{"node_id" => _, "message_key" => _, "severity" => "error"} = finding
    end
  end

  test "an agent designs, publishes and plays a widget end to end", ctx do
    secret = ctx.secret
    created = create(secret, %{"starter" => "announcement", "name" => "Opening"})
    %{"widget" => %{"id" => id}, "outline" => outline, "revision" => 0} = created
    content = Enum.find(outline["children"], &(&1["name"] == "content"))

    # A text node bound to a new option.
    %{"revision" => 1, "assigned_ids" => [text_id], "report" => %{"valid" => true}} =
      secret
      |> call_tool("patch_widget_draft", %{
        "widget_id" => id,
        "base_revision" => 0,
        "ops" => [
          %{
            "op" => "add",
            "path" => "/options_schema/subtitle",
            "value" => %{"type" => "string", "default" => "Doors open at nine", "order" => 6}
          },
          %{
            "op" => "add",
            "path" => "/translations/en/options/subtitle",
            "value" => %{"label" => "Subtitle"}
          },
          %{
            "op" => "add",
            "path" => "node:#{content["id"]}/components/-",
            "value" => %{
              "type" => "text",
              "name" => "subtitle",
              "opts" => %{"text" => %{"key" => "options.subtitle", "default" => ""}},
              "style" => %{"height" => "8%", "font-size" => "3em", "white-space" => "nowrap"}
            }
          }
        ]
      })
      |> ok!()

    %{"node" => %{"opts" => %{"text" => %{"key" => "options.subtitle"}}}} =
      secret |> call_tool("get_widget_draft", %{"widget_id" => id, "node_id" => text_id}) |> ok!()

    %{"reference" => reference, "revision" => 2} =
      secret
      |> call_tool("upload_widget_asset", %{
        "widget_id" => id,
        "category" => "images",
        "name" => "logo",
        "filename" => "logo.png",
        "content_base64" => Base.encode64(@png)
      })
      |> ok!()

    %{"revision" => 3, "report" => %{"valid" => true}} =
      secret
      |> call_tool("patch_widget_draft", %{
        "widget_id" => id,
        "base_revision" => 2,
        "ops" => [
          %{
            "op" => "add",
            "path" => "node:#{content["id"]}/components/-",
            "value" => %{
              "type" => "image",
              "name" => "logo",
              "opts" => %{"url" => reference},
              "style" => %{"width" => "10em", "height" => "10em", "flex-shrink" => "0"}
            }
          }
        ]
      })
      |> ok!()

    assert %{"valid" => true, "errors" => 0} =
             secret
             |> call_tool("validate_widget", %{"widget_id" => id, "draft" => true})
             |> ok!()

    playlist =
      secret
      |> call_tool("create_resource", %{
        "resource_type" => "playlists",
        "attributes" => %{"name" => "Lobby"}
      })
      |> ok!()

    item = %{
      "playlist_id" => playlist["data"]["id"],
      "widget_id" => id,
      "duration" => 10_000,
      "options" => %{"subtitle" => "Welcome"}
    }

    # Unpublished widgets can't be played yet.
    assert call_tool(secret, "add_playlist_item", item)["isError"]

    %{"version" => 1, "widget" => %{"published" => true}} =
      secret |> call_tool("publish_widget", %{"widget_id" => id, "base_revision" => 3}) |> ok!()

    widget = Castmill.Repo.get!(Castmill.Widgets.Widget, id)
    assert widget.options_schema["subtitle"]["type"] == "string"
    assert Jason.encode!(widget.template) =~ "https://cdn.test/"

    %{"data" => %{"widget_config_id" => config_id}} =
      secret |> call_tool("add_playlist_item", item) |> ok!()

    assert %{widget_id: ^id, options: %{"subtitle" => "Welcome"}} =
             Castmill.Repo.get!(Castmill.Widgets.WidgetConfig, config_id)
  end

  test "results on a weather-size draft stay under the result cap", %{secret: secret} do
    weather =
      Path.expand("../../../../player/tests/fixtures/weather-template.json", __DIR__)
      |> File.read!()
      |> Jason.decode!()

    assert byte_size(Jason.encode!(weather)) > 200_000

    create_result =
      call_tool(secret, "create_widget", %{"name" => "Weather", "template" => weather})

    %{"widget" => %{"id" => id}, "outline" => outline} = ok!(create_result)

    results = [
      create_result,
      call_tool(secret, "get_widget_draft", %{"widget_id" => id}),
      call_tool(secret, "get_widget_draft", %{"widget_id" => id, "sections" => ["template"]}),
      call_tool(secret, "get_widget_draft", %{"widget_id" => id, "node_id" => outline["id"]}),
      call_tool(secret, "get_widget_draft", %{
        "widget_id" => id,
        "sections" => ["outline", "template", "schemas", "report"]
      }),
      call_tool(secret, "validate_widget", %{"widget_id" => id, "draft" => true}),
      call_tool(secret, "patch_widget_draft", %{
        "widget_id" => id,
        "base_revision" => 0,
        "ops" => [%{"op" => "replace", "path" => "node:#{outline["id"]}/name", "value" => "w"}]
      })
    ]

    for result <- results do
      text = hd(result["content"])["text"]
      assert byte_size(text) < 100_000
      # Never truncated: always valid JSON.
      assert {:ok, _} = Jason.decode(text)
    end

    [_, _, %{"template" => template}, %{"node" => node} | _] = Enum.map(results, &ok!/1)
    assert template["omitted"] =~ "over the result size cap"
    assert node["omitted"] =~ "node_id"
  end

  test "authoring tools only reach the organization's own widgets", ctx do
    other_org = organization_fixture(%{network_id: ctx.network.id, name: "Other org"})

    {:ok, _, other_secret} =
      Agents.create_agent(other_org.id, %{"name" => "Other", "role" => "admin"})

    %{"widget" => %{"id" => foreign_id}} = create(other_secret)
    system = Castmill.PlaylistsFixtures.widget_fixture()

    for id <- [foreign_id, system.id],
        {tool, args} <- [
          {"get_widget_draft", %{}},
          {"patch_widget_draft", %{"base_revision" => 0, "ops" => []}},
          {"set_widget_fixture", %{"name" => "x", "data" => %{}}},
          {"upload_widget_asset",
           %{"category" => "images", "filename" => "a.png", "content_base64" => "AA=="}},
          {"delete_widget_asset", %{"category" => "images", "name" => "a"}},
          {"publish_widget", %{"base_revision" => 0}},
          {"discard_widget_draft", %{}},
          {"get_designer_state", %{}}
        ] do
      text = ctx.secret |> call_tool(tool, Map.put(args, "widget_id", id)) |> error_text()
      assert text =~ "HTTP status 404", "#{tool} on #{id}: #{text}"
    end

    # Another organization's widget is not available to clone; a system widget is.
    assert ctx.secret
           |> call_tool("clone_widget", %{"widget_id" => foreign_id})
           |> error_text() =~ "404"

    assert %{"widget" => %{"scope" => "organization"}} =
             ctx.secret |> call_tool("clone_widget", %{"widget_id" => system.id}) |> ok!()
  end

  test "upload_widget_asset refuses URLs on private hosts", %{secret: secret} do
    FakeClient.install(allow_private_hosts: false)
    %{"widget" => %{"id" => id}} = create(secret)

    for url <- ["http://127.0.0.1/a.png", "http://169.254.169.254/latest/a.png", "file:///a.png"] do
      text =
        secret
        |> call_tool("upload_widget_asset", %{
          "widget_id" => id,
          "category" => "images",
          "url" => url
        })
        |> error_text()

      assert text =~ ~r/Could not download the URL: (blocked_host|invalid_url)/, text
    end
  end

  describe "role filtering" do
    test "only roles that author widgets see and call the authoring tools", ctx do
      editor_tools = tool_names(ctx.secret)
      assert Enum.all?(@authoring_tools, &Map.has_key?(editor_tools, &1))

      {:ok, member, member_secret} =
        Agents.create_agent(ctx.organization.id, %{"name" => "Viewer", "role" => "member"})

      member_tools = tool_names(member_secret)
      refute Enum.any?(@authoring_tools, &Map.has_key?(member_tools, &1))
      assert Map.has_key?(member_tools, "validate_widget")

      text =
        member_secret
        |> call_tool("create_widget", %{"name" => "X", "starter" => "blank"})
        |> error_text()

      assert text =~ "role 'member' does not allow the 'create' action on 'widgets'"

      # Refused before dispatching any request.
      assert %{data: [action]} =
               Agents.list_actions(ctx.organization.id, %{"agent_id" => member.id})

      assert action.method == nil

      %{"result" => %{"prompts" => []}} =
        member_secret |> rpc("prompts/list") |> json_response(200)

      %{"result" => %{"resourceTemplates" => []}} =
        member_secret |> rpc("resources/templates/list") |> json_response(200)
    end

    test "role changes apply to the next request", ctx do
      {:ok, _} =
        Castmill.Organizations.set_user_role(ctx.organization.id, ctx.agent.user_id, :guest)

      refute Map.has_key?(tool_names(ctx.secret), "patch_widget_draft")
    end
  end

  describe "prompts and resource templates" do
    test "design_widget and make_responsive render the authoring workflows", %{secret: secret} do
      %{"result" => %{"prompts" => prompts}} = secret |> rpc("prompts/list") |> json_response(200)
      assert Enum.map(prompts, & &1["name"]) == ["design_widget", "make_responsive"]

      %{"result" => %{"messages" => [%{"role" => "user", "content" => %{"text" => text}}]}} =
        secret
        |> rpc("prompts/get", %{
          "name" => "design_widget",
          "arguments" => %{"brief" => "A menu board", "aspect_ratio" => "9:16"}
        })
        |> json_response(200)

      assert text =~ "A menu board"
      assert text =~ "9:16"
      assert text =~ "validate_widget"
      assert text =~ "castmill://docs/widget-authoring"

      %{"result" => %{"messages" => [%{"content" => %{"text" => text}}]}} =
        secret
        |> rpc("prompts/get", %{"name" => "make_responsive", "arguments" => %{"widget_id" => "7"}})
        |> json_response(200)

      assert text =~ "widget 7"
      assert text =~ "$styles"

      assert %{"error" => %{"code" => -32602, "message" => message}} =
               secret
               |> rpc("prompts/get", %{"name" => "design_widget", "arguments" => %{}})
               |> json_response(200)

      assert message =~ "brief"

      assert %{"error" => %{"code" => -32602}} =
               secret |> rpc("prompts/get", %{"name" => "nope"}) |> json_response(200)
    end

    test "castmill://widgets/{id}/draft reads a draft's outline", %{secret: secret} do
      %{"result" => %{"resourceTemplates" => [template]}} =
        secret |> rpc("resources/templates/list") |> json_response(200)

      assert template["uriTemplate"] == "castmill://widgets/{id}/draft"

      %{"widget" => %{"id" => id}, "outline" => outline} = create(secret)
      uri = "castmill://widgets/#{id}/draft"

      %{"result" => %{"contents" => [content]}} =
        secret |> rpc("resources/read", %{"uri" => uri}) |> json_response(200)

      assert content["uri"] == uri
      assert %{"revision" => 0, "outline" => ^outline} = Jason.decode!(content["text"])

      assert %{"error" => %{"code" => -32002}} =
               secret
               |> rpc("resources/read", %{"uri" => "castmill://widgets/0/draft"})
               |> json_response(200)
    end
  end
end

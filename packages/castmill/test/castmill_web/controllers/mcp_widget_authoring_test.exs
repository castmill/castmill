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

    test "URL secrets in clipped errors are never stored in the activity log", ctx do
      %{"widget" => %{"id" => id}} = create(ctx.secret)
      # Long enough that the result text is clipped inside the URL.
      url = "https://user:pa55word@files.example.com/" <> String.duplicate("a", 150_000)

      text =
        ctx.secret
        |> call_tool("patch_widget_draft", %{
          "widget_id" => id,
          "base_revision" => 0,
          # A secret value that is only a URL scheme must not break up the URL.
          "ops" => [%{"op" => "replace", "path" => url, "value" => %{"token" => "https://"}}]
        })
        |> error_text()

      assert text =~ "pa55word"

      assert %{data: [action | _]} =
               Agents.list_actions(ctx.organization.id, %{"agent_id" => ctx.agent.id})

      assert action.tool == "patch_widget_draft"
      assert action.error =~ "invalid path [REDACTED]"
      refute action.error =~ "pa55word"
      refute Jason.encode!(action.arguments) =~ "pa55word"
    end

    test "many signed URLs in the arguments are redacted from the logged error in one scan",
         ctx do
      %{"widget" => %{"id" => id}} = create(ctx.secret)
      urls = for n <- 1..2_000, do: "https://files.example.com/#{n}.png?sig=s3cret#{n}"
      path = "https://user:pa55word@files.example.com/" <> String.duplicate("a", 50_000)

      :erlang.trace_pattern({String, :replace, 3}, true, [:call_count])

      try do
        ctx.secret
        |> call_tool("patch_widget_draft", %{
          "widget_id" => id,
          "base_revision" => 0,
          "ops" => [%{"op" => "replace", "path" => path, "value" => urls}]
        })
        |> error_text()
      after
        {:call_count, count} = :erlang.trace_info({String, :replace, 3}, :call_count)
        :erlang.trace_pattern({String, :replace, 3}, false, [:call_count])
        # One scan per signed URL would be thousands of calls.
        assert count < 100
      end

      assert %{data: [action | _]} =
               Agents.list_actions(ctx.organization.id, %{"agent_id" => ctx.agent.id})

      assert action.error =~ "invalid path [REDACTED]"
      refute action.error =~ "pa55word"
      refute Jason.encode!(action.arguments) =~ "s3cret"
    end

    test "URL secrets in arguments sent in the request path are not stored in its log", ctx do
      %{"widget" => %{"id" => id}} = create(ctx.secret)

      call_tool(ctx.secret, "set_widget_fixture", %{
        "widget_id" => id,
        "name" => "https://user:pa55word@h.example/x?sig=s3cret",
        "options" => %{}
      })

      assert %{data: [action | _]} =
               Agents.list_actions(ctx.organization.id, %{"agent_id" => ctx.agent.id})

      assert action.tool == "set_widget_fixture"
      assert URI.decode(action.path) =~ "/fixtures/[URL]"

      for secret <- ["pa55word", "s3cret"] do
        refute URI.decode(action.path) =~ secret
        refute Jason.encode!(action.arguments) =~ secret
      end
    end

    test "URLs with whitespace in their userinfo sent in the request path keep no password",
         ctx do
      %{"widget" => %{"id" => id}} = create(ctx.secret)

      call_tool(ctx.secret, "set_widget_fixture", %{
        "widget_id" => id,
        "name" => "https://user:pa55 word@h.example/x",
        "options" => %{}
      })

      assert %{data: [action | _]} =
               Agents.list_actions(ctx.organization.id, %{"agent_id" => ctx.agent.id})

      assert action.tool == "set_widget_fixture"
      assert URI.decode(action.path) =~ "/fixtures/[URL]"

      for part <- ["pa55", "word@", "user:"] do
        refute URI.decode(action.path) =~ part, inspect(action.path)
        refute Jason.encode!(action.arguments) =~ part
        refute (action.error || "") =~ part
      end
    end

    test "scheme-relative signed URLs are not stored in the activity log", ctx do
      %{"widget" => %{"id" => id}} = create(ctx.secret)
      url = "//files.example.com/logo.png?X-Amz-Signature=s3cret"

      text =
        ctx.secret
        |> call_tool("patch_widget_draft", %{
          "widget_id" => id,
          "base_revision" => 0,
          "ops" => [%{"op" => "replace", "path" => "x" <> url, "value" => url}]
        })
        |> error_text()

      assert text =~ "s3cret"

      assert %{data: [action | _]} =
               Agents.list_actions(ctx.organization.id, %{"agent_id" => ctx.agent.id})

      assert action.tool == "patch_widget_draft"
      assert Jason.encode!(action.arguments) =~ "x[URL]"
      refute Jason.encode!(action.arguments) =~ "s3cret"
      refute action.error =~ "s3cret"
    end

    test "URLs with extra leading slashes keep no password in the activity log", ctx do
      %{"widget" => %{"id" => id}} = create(ctx.secret)

      for url <- [
            "https:///user:pa55word@files.example.com/logo.png",
            "///user:pa55word@files.example.com/logo.png",
            "https:/user:pa55word@files.example.com/logo.png",
            "https:user:pa55word@files.example.com/logo.png"
          ] do
        ctx.secret
        |> call_tool("patch_widget_draft", %{
          "widget_id" => id,
          "base_revision" => 0,
          "ops" => [%{"op" => "replace", "path" => "x" <> url, "value" => url}]
        })
        |> error_text()

        assert %{data: [action | _]} =
                 Agents.list_actions(ctx.organization.id, %{"agent_id" => ctx.agent.id})

        assert Jason.encode!(action.arguments) =~ "[URL]"
        refute Jason.encode!(action.arguments) =~ "pa55word"
        refute action.error =~ "pa55word"
      end
    end

    test "scheme-relative URLs are redacted like URLs with a scheme" do
      assert CastmillWeb.MCP.Server.redact_urls(
               "see //u:p@h.example/x?sig=1#f //h2/y?s=2",
               false
             ) == "see [URL] [URL]"

      # A scheme-relative URL glued to another URL is part of its token.
      assert CastmillWeb.MCP.Server.redact_urls("https://a/x,//bob:s3cr@b/", false) == "[URL]"

      # Values overlapping a scheme-relative URL still drop the whole run.
      redacted = CastmillWeb.MCP.Server.redact_text(["tok"], "bad //u:pa55@h/tok?s=1")
      refute redacted =~ "pa55"
      refute redacted =~ "tok"

      # A token that runs into the next URL start does not cut that URL's
      # userinfo apart.
      assert CastmillWeb.MCP.Server.redact_urls("a:// u:p@b,a:// u:p@b c", false) == "[URL] c"

      # A password holding a space and then a `//` is not cut apart by the
      # token that starts at that `//`.
      assert CastmillWeb.MCP.Server.redact_urls("see http://u:SE CRET//x@h ok", false) ==
               "see [URL] ok"

      assert CastmillWeb.MCP.Server.redact_urls("http://u:S E C//R//x@h ok", false) ==
               "[URL] ok"

      assert CastmillWeb.MCP.Server.loggable_arguments(%{"t" => "x http://u:SE CRET//x@h"}) ==
               %{"t" => "x [URL]"}

      refute CastmillWeb.MCP.Server.redact_text(
               ["fetch http://u:SE CRET//x@h now"],
               "Invalid name: http://u:SE CRET//x@h"
             ) =~ "CRET"

      # Plain `//` text without an authority is left alone.
      assert CastmillWeb.MCP.Server.redact_urls("a // b") == "a // b"

      # Browsers read backslashes as slashes in these URLs.
      for url <- [
            ~S"\\u:pw@h/x?sig=s3cret",
            ~S"/\h/x?sig=s3cret#t",
            ~S"https:\\u:pw@h\x?sig=s3cret",
            # Browsers skip extra leading slashes too.
            "https:///u:s3cret@h/x",
            "///u:s3cret@h/x",
            ~S"https:/\\/u:s3cret@h/x",
            # After a special scheme they read an authority after any number
            # of slashes, even none.
            "https:/u:s3cret@h/x?sig=s3cret",
            "https:u:s3cret@h/x",
            "ws:\\u:s3cret@h",
            # They also drop tabs and newlines anywhere in a URL.
            "https://u:s3\tcret@h/x",
            "https://u:s3cret\n@h/x",
            "https:/\t/u:s3cret@h/x",
            # Even inside the scheme, and as JSON escapes in error texts.
            "ht\ttps:u:s3cret@h/x",
            "ht\ntps://u:s3cret@h/x",
            ~S"https://u:s3\tcret@h/x",
            ~S"https://u:s3cret\n@h/x",
            ~S"h\rttps:u:s3cret@h/x",
            # A scheme inside the userinfo does not start another URL.
            "https://u:s3https:cret@h/x",
            "https://u:s3https:\tcret@h/x",
            # Browsers accept quotes in userinfo, raw or JSON-escaped.
            ~S(https://u:s3"cret@h/x),
            ~S(https://u:s3\"cret@h/x),
            # Quotes do not end a query or fragment either.
            ~S(https://h/x?sig=s3"cret),
            ~S(https://h/cb#access_token="s3cret")
          ] do
        assert CastmillWeb.MCP.Server.redact_urls(url, false) == "[URL]", inspect(url)
        refute CastmillWeb.MCP.Server.redact_text([], "bad " <> url) =~ "s3cret"
        refute Jason.encode!(CastmillWeb.MCP.Server.loggable_arguments(%{"v" => url})) =~ "s3cret"
      end
    end

    test "URLs without secrets are replaced whole, keeping the text around them" do
      for {text, redacted} <- [
            {"a\tb https://h/x\n", "a\tb [URL]\n"},
            {~S"see https:\\nas\share", "see [URL]"},
            {"https://h/\tx", "[URL]"},
            {"a\t https://u:p@h/x?s=1\t b", "a\t [URL]\t b"},
            # A URL start with nothing after it is no URL.
            {"a // b https: c", "a // b https: c"}
          ] do
        assert CastmillWeb.MCP.Server.redact_urls(text, false) == redacted
        assert CastmillWeb.MCP.Server.redact_text(["zz"], text) == redacted
      end
    end

    test "rejected paths with newlines or JSON-escaped tabs in userinfo keep no password",
         ctx do
      %{"widget" => %{"id" => id}} = create(ctx.secret)

      for url <- [
            "https://user:pa55word\n@files.example.com/x.png",
            "https://user:pa\t55word@files.example.com/x.png",
            "ht\ttps:user:pa55word@files.example.com/x.png",
            "https://user:pa55https:word@files.example.com/x.png"
          ] do
        ctx.secret
        |> call_tool("patch_widget_draft", %{
          "widget_id" => id,
          "base_revision" => 0,
          "ops" => [%{"op" => "replace", "path" => "x" <> url, "value" => %{"u" => url}}]
        })
        |> error_text()

        assert %{data: [action | _]} =
                 Agents.list_actions(ctx.organization.id, %{"agent_id" => ctx.agent.id})

        for part <- ["pa55", "55word", "word@"] do
          refute action.error =~ part, inspect(action.error)
          refute Jason.encode!(action.arguments) =~ part
        end
      end
    end

    test "URL arguments with whitespace in their userinfo keep no password", ctx do
      %{"widget" => %{"id" => id}} = create(ctx.secret)
      url = "https://user:pa55 word@files.example.com/x.png?sig=s3 cret#t"

      assert CastmillWeb.MCP.Server.loggable_arguments(%{"url" => url}) == %{"url" => "[URL]"}

      ctx.secret
      |> call_tool("patch_widget_draft", %{
        "widget_id" => id,
        "base_revision" => 0,
        "ops" => [%{"op" => "replace", "path" => url, "value" => 1}]
      })
      |> error_text()

      assert %{data: [action | _]} =
               Agents.list_actions(ctx.organization.id, %{"agent_id" => ctx.agent.id})

      for part <- ["pa55", "word@", "s3"] do
        refute action.error =~ part, inspect(action.error)
        refute Jason.encode!(action.arguments) =~ part
      end
    end

    test "URLs in prose with whitespace in their userinfo keep no password", ctx do
      %{"widget" => %{"id" => id}} = create(ctx.secret)

      for text <- [
            "Logo: https://user:pa55 word@files.example.com/logo.png",
            "Logo: https://user:pa55\tw ord@files.example.com/logo.png and more",
            "see https://a.example/x, then //user:pa55 \t word@files.example.com/logo.png",
            "Logo: https://user:pa55 profile: word@files.example.com/logo.png",
            "Logo: https://user:pa55 ws:word@files.example.com/logo.png"
          ] do
        assert CastmillWeb.MCP.Server.redact_text([], text) in [
                 "Logo: [URL]",
                 "Logo: [URL] and more",
                 # The first URL's password may run to the second one's `@`.
                 "see [URL]"
               ]

        assert %{"v" => logged} = CastmillWeb.MCP.Server.loggable_arguments(%{"v" => text})
        assert logged == CastmillWeb.MCP.Server.redact_text([], text)

        call_tool(ctx.secret, "set_widget_fixture", %{
          "widget_id" => id,
          "name" => text,
          "options" => %{}
        })

        assert %{data: [action | _]} =
                 Agents.list_actions(ctx.organization.id, %{"agent_id" => ctx.agent.id})

        for part <- ["pa55", "word", "user:"] do
          refute CastmillWeb.MCP.Server.redact_text([], text) =~ part, inspect(text)
          refute logged =~ part, inspect(text)
          refute URI.decode(action.path) =~ part, inspect(action.path)
          refute Jason.encode!(action.arguments) =~ part
          refute (action.error || "") =~ part
        end
      end
    end

    test "URL arguments in any form browsers accept keep no userinfo", ctx do
      %{"widget" => %{"id" => id}} = create(ctx.secret)

      for url <- [
            " https://user:pa55 word@h.com/x",
            "\thttps://user:pa55 word@h.com/x",
            "https:user:pa55 word@h.com/x",
            "https:///user:pa55 word@h.com/x",
            ~S(https:\\user:pa55 word@h.com\x),
            "//user:pa55 word@h.com/x"
          ] do
        assert %{"url" => logged} = CastmillWeb.MCP.Server.loggable_arguments(%{"url" => url})
        refute logged =~ "pa55", inspect(url)
        refute logged =~ "word", inspect(url)

        ctx.secret
        |> call_tool("patch_widget_draft", %{
          "widget_id" => id,
          "base_revision" => 0,
          "ops" => [%{"op" => "replace", "path" => url, "value" => 1}]
        })
        |> error_text()

        assert %{data: [action | _]} =
                 Agents.list_actions(ctx.organization.id, %{"agent_id" => ctx.agent.id})

        for part <- ["pa55", "word"] do
          refute action.error =~ part, inspect({url, action.error})
          refute Jason.encode!(action.arguments) =~ part
        end
      end
    end

    # Logs the URL as a rejected patch path and value; returns the logged
    # action and the texts each redaction path makes of it.
    defp log_rejected_path(ctx, id, url) do
      ctx.secret
      |> call_tool("patch_widget_draft", %{
        "widget_id" => id,
        "base_revision" => 0,
        "ops" => [%{"op" => "replace", "path" => "x" <> url, "value" => %{"u" => url}}]
      })
      |> error_text()

      assert %{data: [action | _]} =
               Agents.list_actions(ctx.organization.id, %{"agent_id" => ctx.agent.id})

      [
        action.error,
        Jason.encode!(action.arguments),
        URI.decode(action.path || ""),
        CastmillWeb.MCP.Server.redact_text([], "bad " <> url),
        CastmillWeb.MCP.Server.redact_text([], Jason.encode!(url)),
        Jason.encode!(CastmillWeb.MCP.Server.loggable_arguments(%{"v" => "x " <> url}))
      ]
    end

    test "userinfo with a long run before its @ keeps no password, even when clipped", ctx do
      %{"widget" => %{"id" => id}} = create(ctx.secret)
      url = "https://user:pa55 TOPSECRET" <> String.duplicate("a", 150_000) <> "@f.example/x.png"

      for text <- log_rejected_path(ctx, id, url),
          part <- ["pa55", "TOPSECRET"],
          do: refute(text =~ part, String.slice(text, 0, 300))
    end

    test "a clipped query or fragment keeps nothing after a space", ctx do
      %{"widget" => %{"id" => id}} = create(ctx.secret)

      for separator <- ["?sig=", "#access_token="] do
        url =
          "https://files.example.com/x" <>
            separator <> "first TOPSECRET" <> String.duplicate("a", 150_000)

        text =
          ctx.secret
          |> call_tool("patch_widget_draft", %{
            "widget_id" => id,
            "base_revision" => 0,
            "ops" => [%{"op" => "replace", "path" => url, "value" => %{"u" => url}}]
          })
          |> error_text()

        assert text =~ "TOPSECRET"

        assert %{data: [action | _]} =
                 Agents.list_actions(ctx.organization.id, %{"agent_id" => ctx.agent.id})

        assert action.error =~ "invalid path [REDACTED]"

        for logged <- [action.error, Jason.encode!(action.arguments)],
            part <- ["first", "TOPSECRET"],
            do: refute(logged =~ part, inspect({separator, String.slice(logged, 0, 300)}))
      end
    end

    test "a clipped whole-URL argument keeps no query after a space in its path", ctx do
      %{"widget" => %{"id" => id}} = create(ctx.secret)

      for separator <- ["?sig=", "#access_token="] do
        url =
          "https://files.example.com/x y" <>
            separator <> "TOPSECRET " <> String.duplicate("a", 150_000)

        text =
          ctx.secret
          |> call_tool("patch_widget_draft", %{
            "widget_id" => id,
            "base_revision" => 0,
            "ops" => [%{"op" => "replace", "path" => url, "value" => %{"u" => url}}]
          })
          |> error_text()

        assert text =~ "TOPSECRET"

        assert %{data: [action | _]} =
                 Agents.list_actions(ctx.organization.id, %{"agent_id" => ctx.agent.id})

        assert action.error =~ "invalid path [REDACTED]"

        for logged <- [action.error, Jason.encode!(action.arguments)],
            do: refute(logged =~ "TOPSECRET", inspect({separator, String.slice(logged, 0, 300)}))
      end
    end

    test "a clipped secret value keeps no visible start", ctx do
      %{"widget" => %{"id" => id}} = create(ctx.secret)

      for token <- [~S(s3c"TOPSECRET), "s3cTOPSECRET"] do
        token = token <> String.duplicate("a", 150_000)

        text =
          ctx.secret
          |> call_tool("patch_widget_draft", %{
            "widget_id" => id,
            "base_revision" => 0,
            "ops" => [
              %{"op" => "replace", "path" => "bad " <> token, "value" => %{"token" => token}}
            ]
          })
          |> error_text()

        assert text =~ "TOPSECRET"

        assert %{data: [action | _]} =
                 Agents.list_actions(ctx.organization.id, %{"agent_id" => ctx.agent.id})

        assert action.error =~ "invalid path bad [REDACTED]"

        for part <- ["s3c", "TOPSECRET"],
            do: refute(action.error =~ part, inspect({part, String.slice(action.error, 0, 300)}))
      end
    end

    test "secret values escaped in the error text are redacted", ctx do
      %{"widget" => %{"id" => id}} = create(ctx.secret)

      for token <- [~S(s3c"TOPSECRET), ~S(s3c\TOPSECRET), "s3c\nTOPSECRET"] do
        text =
          ctx.secret
          |> call_tool("patch_widget_draft", %{
            "widget_id" => id,
            "base_revision" => 0,
            "ops" => [
              %{"op" => "replace", "path" => "bad " <> token, "value" => %{"token" => token}}
            ]
          })
          |> error_text()

        assert text =~ "TOPSECRET"

        assert %{data: [action | _]} =
                 Agents.list_actions(ctx.organization.id, %{"agent_id" => ctx.agent.id})

        assert action.error =~ "invalid path bad [REDACTED]"

        for part <- ["s3c", "TOPSECRET"],
            do: refute(action.error =~ part, inspect({token, action.error}))
      end
    end

    test "userinfo with control characters keeps no password", ctx do
      %{"widget" => %{"id" => id}} = create(ctx.secret)

      for control <- ["\f", "\0", "\v", "\e"] do
        url = "https://user:pa55" <> control <> "TOPSECRET@files.example.com/x.png"

        for text <- log_rejected_path(ctx, id, url),
            part <- ["pa55", "TOPSECRET"],
            do: refute(text =~ part, inspect({control, text}))
      end
    end

    test "userinfo with a space before a line break keeps no password", ctx do
      %{"widget" => %{"id" => id}} = create(ctx.secret)

      for break <- ["\n", "\r\n", ~S"\n", ~S"\r\n"] do
        url = "https://user:pa55 TOP" <> break <> "SECRET@files.example.com/x.png"

        for text <- log_rejected_path(ctx, id, url),
            part <- ["pa55", "TOP", "SECRET"],
            do: refute(text =~ part, inspect({break, text}))
      end
    end

    test "a query or fragment taken as userinfo keeps nothing after its @", ctx do
      %{"widget" => %{"id" => id}} = create(ctx.secret)

      for url <- [
            "https://files.example.com/logo.png?sig=first@TOPSECRET/rest",
            "https://files.example.com/cb#access_token=first@TOPSECRET/rest",
            "//files.example.com/logo.png?sig=first@TOPSECRET/rest//MORESECRET"
          ] do
        text = "Logo: " <> url

        call_tool(ctx.secret, "set_widget_fixture", %{
          "widget_id" => id,
          "name" => text,
          "options" => %{}
        })

        assert %{data: [action | _]} =
                 Agents.list_actions(ctx.organization.id, %{"agent_id" => ctx.agent.id})

        texts = [
          URI.decode(action.path),
          Jason.encode!(action.arguments),
          CastmillWeb.MCP.Server.redact_urls(text, false),
          CastmillWeb.MCP.Server.redact_text([], text),
          Jason.encode!(CastmillWeb.MCP.Server.loggable_arguments(%{"v" => text}))
          | log_rejected_path(ctx, id, url)
        ]

        for logged <- texts,
            part <- ["first", "SECRET", "rest"],
            do: refute(logged =~ part, inspect({url, logged}))
      end
    end

    test "stored error texts drop a query taken as userinfo up to the next space" do
      for tail <- ["//MORE/x", "//MORE?y=1"] do
        text = "Logo: https://x.example/l.png?sig=a@SECRET" <> tail <> " end"

        for redacted <- [
              CastmillWeb.MCP.Server.redact_text([], text),
              CastmillWeb.MCP.Server.redact_urls(text)
            ] do
          assert redacted == "Logo: [URL] end", inspect({text, redacted})
        end
      end
    end

    test "redacting a long adversarial line takes linear work" do
      cost = fn size ->
        line = String.duplicate("https://u:p " <> String.duplicate("a", 20), div(size, 32))
        {:reductions, before} = Process.info(self(), :reductions)
        CastmillWeb.MCP.Server.redact_text([], line)
        {:reductions, after_redact} = Process.info(self(), :reductions)
        after_redact - before
      end

      # Quadratic work (each URL scanning the rest of the line) would cost
      # a hundred times more for ten times the input.
      assert cost.(200_000) < 30 * cost.(20_000)
    end

    test "URLs clipped inside their userinfo keep no part of it" do
      for clipped <- ["https://user:pa5", "x https://user:pa5\n[truncated]"] do
        refute CastmillWeb.MCP.Server.redact_urls(clipped) =~ "pa5"
      end

      assert CastmillWeb.MCP.Server.redact_urls("see https://u:p@h.example/x?sig=1#f") ==
               "see [URL]"
    end

    test "secret values that overlap a URL leave no part of either behind" do
      for {value, text} <- [
            {"https://", "bad https://u:pa55@h.example/x"},
            {"sk_live_ab#cd", "see https://h/p/sk_live_ab#cd"},
            {"sk_live_ab?cd", "see https://h/p/sk_live_ab?cd"},
            {"SECRETKEY https://u:pa55@h", "bad \"SECRETKEY https://u:pa55@h/x\""}
          ] do
        redacted = CastmillWeb.MCP.Server.redact_text([value], text)
        assert redacted =~ "[REDACTED]"

        for part <- ["pa55", "sk_live", "SECRETKEY", "@h"],
            do: refute(redacted =~ part, "#{inspect(text)} -> #{inspect(redacted)}")
      end

      assert CastmillWeb.MCP.Server.redact_text(["tok"], "a tok https://u:p@h/x?s=1 b") ==
               "a [REDACTED] [URL] b"
    end

    test "overlapping secret values leave no part of either behind" do
      for {values, text} <- [
            {["abcSECRET", "SECRETxyz"], "bad abcSECRETxyz!"},
            {["bcSECRET_REMAINDER", "abc"], "invalid path abcSECRET_REMAINDER"},
            # A value overlapping itself, and one inside another.
            {["aXaXa"], "bad aXaXaXa!"},
            {["SECRET_REMAINDER", "CRET"], "bad SECRET_REMAINDER!"}
          ] do
        redacted = CastmillWeb.MCP.Server.redact_text(values, text)
        assert redacted =~ "[REDACTED]"

        for part <- ["SECRET", "CRET", "xyz", "abc", "REMAINDER", "Xa"],
            do: refute(redacted =~ part, "#{inspect(text)} -> #{inspect(redacted)}")
      end

      assert CastmillWeb.MCP.Server.redact_text(["abcSECRET", "SECRETxyz"], "a abcSECRETxyz b") ==
               "a [REDACTED] b"
    end

    test "a URL query before a clip mark runs to the end of the text" do
      assert CastmillWeb.MCP.Server.redact_text([], "see https://h/x?sig=a b c…") == "see [URL]"
    end

    test "values longer than the text add no work to its redaction" do
      text = "invalid asset URL"

      cost = fn size ->
        value = "https://h/x?q=" <> String.duplicate("a", size)
        {:reductions, before} = Process.info(self(), :reductions)
        assert CastmillWeb.MCP.Server.redact_text([value], text) == text
        {:reductions, after_redact} = Process.info(self(), :reductions)
        after_redact - before
      end

      # An automaton over the whole value would cost ten times more here.
      assert cost.(200_000) < 2 * cost.(20_000)
    end

    test "URL fragments are redacted like query strings" do
      redacted =
        CastmillWeb.MCP.Server.redact_urls(
          "https://example.com/callback#access_token=s3cret",
          false
        )

      assert redacted == "[URL]"

      # Text glued to a following URL stays inside the redacted fragment.
      assert CastmillWeb.MCP.Server.redact_urls(
               "https://ex.com/cb#tok=abc.defhttps://y",
               false
             ) == "[URL]"
    end

    test "a URL glued to a long run of text is still redacted on its own" do
      glued = "https://a.example/" <> String.duplicate("a", 40) <> "https://bob:s3cr@b.example/"
      redacted = CastmillWeb.MCP.Server.redact_urls(glued, false)
      assert redacted == "[URL]"
    end

    test "redacting many adjacent URLs takes linear work" do
      for prefix <- ["a://", "//", ~S"\\", "a:// "], joiner <- [",", "#", " "] do
        cost = fn count ->
          text = String.duplicate(prefix <> "u:p@b" <> joiner, count)
          {:reductions, before} = Process.info(self(), :reductions)
          redacted = CastmillWeb.MCP.Server.redact_urls(text, false)
          {:reductions, after_redact} = Process.info(self(), :reductions)
          refute redacted =~ "u:p@"
          after_redact - before
        end

        # A rescan of the rest per URL would cost a hundred times more for
        # ten times the input.
        assert cost.(50_000) < 30 * cost.(5_000), inspect({prefix, joiner})
      end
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

      # A patch without ops is refused and leaves the revision alone.
      for args <- [%{}, %{"ops" => nil}, %{"ops" => []}] do
        text =
          ctx.secret
          |> call_tool(
            "patch_widget_draft",
            Map.merge(%{"widget_id" => id, "base_revision" => 1}, args)
          )
          |> error_text()

        assert text =~ "non-empty array of ops"
      end

      assert %{"revision" => 1} =
               ctx.secret |> call_tool("get_widget_draft", %{"widget_id" => id}) |> ok!()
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

    test "upload_widget_asset derives the file name from the decoded URL", ctx do
      FakeClient.install()
      %{"widget" => %{"id" => id}} = create(ctx.secret)
      FakeClient.stub("https://images.test/brand/logo%2Epng", FakeClient.ok(@png, []))

      assert %{"reference" => "{{asset:images.logo}}"} =
               ctx.secret
               |> call_tool("upload_widget_asset", %{
                 "widget_id" => id,
                 "category" => "images",
                 "url" => "https://images.test/brand/logo%2Epng"
               })
               |> ok!()

      # A last segment that does not decode to a valid file name.
      text =
        ctx.secret
        |> call_tool("upload_widget_asset", %{
          "widget_id" => id,
          "category" => "images",
          "url" => "https://images.test/bad%FF"
        })
        |> error_text()

      assert text =~ "422"
      assert text =~ "Pass a filename"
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
    assert %{"pointer" => "/template", "entries" => %{"type" => "group"}} = template
    assert node["omitted"] =~ "node_id"
  end

  test "oversized sections stay readable by pointer and child_offset", %{secret: secret} do
    properties =
      Map.new(1..1_500, fn i ->
        {"field_#{i}", %{"type" => "string", "description" => String.duplicate("d", 80)}}
      end)

    long = String.duplicate("long é ", 30_000)
    schema = Map.put(properties, "huge", %{"type" => "string", "default" => long})

    %{"widget" => %{"id" => id}} = create(secret)

    secret
    |> call_tool("patch_widget_draft", %{
      "widget_id" => id,
      "base_revision" => 0,
      "ops" => [%{"op" => "replace", "path" => "/options_schema", "value" => schema}]
    })
    |> ok!()

    page = fn args ->
      secret |> call_tool("get_widget_draft", Map.put(args, "widget_id", id)) |> decoded_text!()
    end

    # The section is no longer omitted: its first page lists entries that fit.
    %{"options_schema" => first} = page.(%{"sections" => ["options_schema"]})
    assert %{"pointer" => "/options_schema", "entries" => %{} = entries} = first
    assert map_size(entries) > 0 and is_integer(first["next_child_offset"])

    # Paging the pointer reaches every key; oversized entries are listed by pointer.
    read_all = fn pointer, key ->
      Stream.unfold(0, fn
        nil ->
          nil

        offset ->
          result = page.(%{"pointer" => pointer, "child_offset" => offset})
          {result["value"], result["value"]["next_child_offset"]}
      end)
      |> Enum.flat_map(&Map.get(&1, key, []))
    end

    entries = read_all.("/options_schema", "entries")
    large = read_all.("/options_schema", "large_entries")
    assert Enum.map(large, & &1["pointer"]) == ["/options_schema/huge"]
    assert Map.new(entries) == Map.delete(schema, "huge")

    # A long string is paged by bytes and reassembles exactly.
    chunks =
      Stream.unfold(0, fn
        nil ->
          nil

        offset ->
          %{"value" => value} =
            page.(%{"pointer" => "/options_schema/huge/default", "child_offset" => offset})

          {value["text"], value["next_child_offset"]}
      end)

    assert Enum.join(chunks) == long

    assert %{"value" => %{"type" => "string"}, "pointer" => "/options_schema/field_7"} =
             page.(%{"pointer" => "/options_schema/field_7"})

    assert error_text(
             call_tool(secret, "get_widget_draft", %{"widget_id" => id, "pointer" => "/x"})
           ) =~
             "Invalid 'pointer'"

    assert error_text(
             call_tool(secret, "get_widget_draft", %{
               "widget_id" => id,
               "pointer" => "/options_schema/missing"
             })
           ) =~ "Nothing at pointer"

    # A missing pointer is echoed back clipped, within the result size cap.
    missing = "/options_schema/" <> String.duplicate("k", 150_000) <> "/tail"

    text =
      error_text(
        call_tool(secret, "get_widget_draft", %{"widget_id" => id, "pointer" => missing})
      )

    assert text =~ "Nothing at pointer '…/tail'"
    assert byte_size(text) < 2_000
  end

  test "a single grapheme over the result cap is paged by bytes", %{secret: secret} do
    # One grapheme of 120 KB: a base letter followed by combining accents.
    long = "e" <> String.duplicate("\u0301", 60_000)
    schema = %{"huge" => %{"type" => "string", "default" => long}}
    %{"widget" => %{"id" => id}} = create(secret)

    secret
    |> call_tool("patch_widget_draft", %{
      "widget_id" => id,
      "base_revision" => 0,
      "ops" => [%{"op" => "replace", "path" => "/options_schema", "value" => schema}]
    })
    |> ok!()

    read = fn offset ->
      %{"value" => value} =
        secret
        |> call_tool("get_widget_draft", %{
          "widget_id" => id,
          "pointer" => "/options_schema/huge/default",
          "child_offset" => offset
        })
        |> decoded_text!()

      value
    end

    chunks =
      Stream.unfold(0, fn
        nil -> nil
        offset -> with(value = read.(offset), do: {value["text"], value["next_child_offset"]})
      end)
      |> Enum.to_list()

    assert length(chunks) > 1
    assert Enum.join(chunks) == long

    # An offset inside a codepoint resumes at that codepoint's start.
    assert String.starts_with?(read.(2)["text"], "\u0301")
  end

  test "child_offset into a value that fits still pages it from the offset", %{secret: secret} do
    %{"widget" => %{"id" => id}} = create(secret)
    schema = Map.new(1..3, &{"field_#{&1}", %{"type" => "string"}})

    secret
    |> call_tool("patch_widget_draft", %{
      "widget_id" => id,
      "base_revision" => 0,
      "ops" => [%{"op" => "replace", "path" => "/options_schema", "value" => schema}]
    })
    |> ok!()

    args = %{"widget_id" => id, "pointer" => "/options_schema", "child_offset" => 1}

    assert %{"value" => %{"total" => 3, "entries" => entries} = value} =
             secret |> call_tool("get_widget_draft", args) |> decoded_text!()

    assert Map.keys(entries) == ["field_2", "field_3"]
    refute Map.has_key?(value, "next_child_offset")

    # Without an offset a value that fits is still returned whole.
    assert %{"value" => ^schema} =
             secret
             |> call_tool("get_widget_draft", Map.delete(args, "child_offset"))
             |> decoded_text!()
  end

  test "a continuation of a scalar or a short string is not an omission", %{secret: secret} do
    %{"widget" => %{"id" => id}} = create(secret)
    schema = %{"field" => %{"type" => "number", "default" => 5}}

    secret
    |> call_tool("patch_widget_draft", %{
      "widget_id" => id,
      "base_revision" => 0,
      "ops" => [%{"op" => "replace", "path" => "/options_schema", "value" => schema}]
    })
    |> ok!()

    read = fn pointer ->
      args = %{"widget_id" => id, "pointer" => pointer, "child_offset" => 1}
      secret |> call_tool("get_widget_draft", args) |> decoded_text!()
    end

    assert %{"value" => 5} = read.("/options_schema/field/default")

    assert %{"value" => %{"text" => "umber", "note" => "Paged" <> _} = page} =
             read.("/options_schema/field/type")

    refute Map.has_key?(page, "next_child_offset")
  end

  test "a deep pointer is clipped in the result instead of starving its value", %{
    secret: secret
  } do
    %{"widget" => %{"id" => id}} = create(secret)

    # 91 nested keys of the maximum length: the pointer alone is over the cap.
    keys = for i <- 1..91, do: String.pad_leading("#{i}", 1_000, "k")
    leaf = %{"n" => 5, "big" => Map.new(1..400, &{"f#{&1}", String.duplicate("v", 400)})}
    schema = keys |> Enum.reverse() |> Enum.reduce(leaf, &%{&1 => &2})

    Castmill.Widgets.WidgetDraft
    |> Castmill.Repo.get_by!(widget_id: id)
    |> Ecto.Changeset.change(options_schema: schema)
    |> Castmill.Repo.update!()

    pointer = "/options_schema/" <> Enum.join(keys, "/")
    assert byte_size(pointer) > 90_000

    read = fn args ->
      secret
      |> call_tool("get_widget_draft", Map.merge(%{"widget_id" => id}, args))
      |> decoded_text!()
    end

    result = read.(%{"pointer" => pointer <> "/n"})
    assert result["value"] == 5
    assert "…/" <> _ = result["pointer"]
    assert String.ends_with?(pointer <> "/n", String.trim_leading(result["pointer"], "…"))
    assert result["pointer_note"] =~ "clipped"

    # A paged value's metadata echoes the clipped pointer too, and the full
    # pointer still continues the paging.
    %{"value" => page} = read.(%{"pointer" => pointer <> "/big"})
    assert map_size(page["entries"]) > 0 and is_integer(page["next_child_offset"])
    assert byte_size(page["pointer"]) < 2_000

    %{"value" => next} =
      read.(%{"pointer" => pointer <> "/big", "child_offset" => page["next_child_offset"]})

    assert map_size(next["entries"]) > 0

    assert MapSet.disjoint?(
             MapSet.new(Map.keys(page["entries"])),
             MapSet.new(Map.keys(next["entries"]))
           )
  end

  test "object keys longer than a page can address are rejected", %{secret: secret} do
    %{"widget" => %{"id" => id}} = create(secret)
    long_key = String.duplicate("a", 100_000)

    assert secret
           |> call_tool("patch_widget_draft", %{
             "widget_id" => id,
             "base_revision" => 0,
             "ops" => [
               %{
                 "op" => "replace",
                 "path" => "/options_schema",
                 "value" => %{long_key => %{"type" => "string"}}
               }
             ]
           })
           |> error_text() =~ "object keys must be at most"
  end

  # A template whose outline alone is over the result cap.
  defp wide_template do
    text = fn i, j ->
      %{
        "type" => "text",
        "name" => "Cell #{i}-#{j} with a fairly long descriptive layer name",
        "style" => %{"font-size" => "2em", "color" => "#123456", "padding" => "0.5em"},
        "opts" => %{"text" => %{"key" => "options.cell_#{i}_#{j}"}}
      }
    end

    %{
      "type" => "group",
      "name" => "root",
      "fontScale" => true,
      "components" =>
        for i <- 1..30 do
          %{
            "type" => "group",
            "name" => "Row #{i}",
            "components" => for(j <- 1..30, do: text.(i, j))
          }
        end
    }
  end

  defp decoded_text!(result) do
    text = hd(result["content"])["text"]
    assert byte_size(text) < 100_000
    assert {:ok, decoded} = Jason.decode(text), "not valid JSON: " <> binary_part(text, 0, 200)
    decoded
  end

  test "an outline over the result cap stays traversable by node id", %{secret: secret} do
    created =
      secret
      |> call_tool("create_widget", %{"name" => "Wide", "template" => wide_template()})
      |> decoded_text!()

    assert %{"widget" => %{"id" => id}, "revision" => 0, "outline" => outline} = created
    assert outline["note"] =~ "node_id"
    assert [%{"id" => row_id, "child_count" => 30} | _] = outline["children"]
    assert length(outline["children"]) == 30

    # The root node is over the cap too: its outline is returned instead.
    root =
      secret
      |> call_tool("get_widget_draft", %{"widget_id" => id, "node_id" => outline["id"]})
      |> decoded_text!()

    assert root["node"]["omitted"] =~ "node_id"
    assert [%{"id" => ^row_id} | _] = root["node"]["outline"]["children"]

    assert %{"node" => %{"$id" => ^row_id, "components" => [_ | _]}} =
             secret
             |> call_tool("get_widget_draft", %{"widget_id" => id, "node_id" => row_id})
             |> decoded_text!()

    cloned =
      secret
      |> call_tool("clone_widget", %{"widget_id" => id, "name" => "Wide copy"})
      |> decoded_text!()

    assert %{"widget" => %{"id" => _}, "revision" => 0, "outline" => %{"note" => _}} = cloned
  end

  # A single chain of `depth` nested groups with long names.
  defp deep_template(depth) do
    Enum.reduce(depth..1//-1, nil, fn level, child ->
      %{
        "type" => "group",
        "$id" => "level#{level}",
        "name" => "Level #{level} " <> String.duplicate("x", 200)
      }
      |> Map.merge(if child, do: %{"components" => [child]}, else: %{})
    end)
  end

  test "cutting a deep outline to the result cap costs linear, not quadratic, work", %{
    secret: secret
  } do
    # Reductions spent reading the draft of a chain of `depth` groups, which is
    # over the cap: its outline is cut at the deepest level that fits. The
    # chain is deeper than authoring allows, so it is stored directly, like a
    # draft rebuilt from an older published widget.
    read_cost = fn depth ->
      %{"widget" => %{"id" => id}} = create(secret)

      Castmill.Widgets.WidgetDraft
      |> Castmill.Repo.get_by!(widget_id: id)
      |> Ecto.Changeset.change(template: deep_template(depth))
      |> Castmill.Repo.update!()

      {:reductions, before} = Process.info(self(), :reductions)

      %{"outline" => outline} =
        secret |> call_tool("get_widget_draft", %{"widget_id" => id}) |> decoded_text!()

      {:reductions, after_read} = Process.info(self(), :reductions)
      assert outline["note"] =~ "node_id"
      after_read - before
    end

    # Scanning every depth makes doubling the depth cost several times more.
    assert read_cost.(1600) < 3 * read_cost.(800)
  end

  test "a deep leaf read clips its node_path instead of omitting the leaf", %{secret: secret} do
    %{"widget" => %{"id" => id}} = create(secret)

    # 7000 nested groups (stored directly: building them op by op is slow),
    # so the leaf's JSON pointer alone is over the result cap.
    template =
      Enum.reduce(1..7000, %{"type" => "text", "$id" => "deepleaf"}, fn level, child ->
        %{"type" => "group", "$id" => "g#{level}", "components" => [child]}
      end)

    Castmill.Widgets.WidgetDraft
    |> Castmill.Repo.get_by!(widget_id: id)
    |> Ecto.Changeset.change(template: template)
    |> Castmill.Repo.update!()

    result =
      secret
      |> call_tool("get_widget_draft", %{
        "widget_id" => id,
        "node_id" => "deepleaf",
        "sections" => []
      })
      |> decoded_text!()

    assert %{"node" => %{"$id" => "deepleaf", "type" => "text"}} = result
    assert "…/" <> _ = path = result["node_path"]
    assert byte_size(path) < 2_000
    assert String.ends_with?(path, "/components/0")
    assert result["node_path_note"] =~ "node:deepleaf"
  end

  test "a node with more direct children than fit pages them by child_offset", %{
    secret: secret
  } do
    # One level of 1500 children: not even the root's children fit.
    cells =
      for i <- 1..1500 do
        %{
          "type" => "text",
          "name" => "Cell #{i} with a fairly long descriptive layer name",
          "opts" => %{"text" => %{"key" => "options.cell_#{i}"}}
        }
      end

    template = %{"type" => "group", "name" => "root", "components" => cells}

    assert %{"widget" => %{"id" => id}, "outline" => outline} =
             secret
             |> call_tool("create_widget", %{"name" => "Flat", "template" => template})
             |> decoded_text!()

    shown = length(outline["children"])
    assert shown > 0
    assert outline["omitted_children"] == 1500 - shown
    assert outline["next_child_offset"] == shown

    fetch = fn args ->
      secret
      |> call_tool("get_widget_draft", Map.merge(%{"widget_id" => id}, args))
      |> decoded_text!()
    end

    # Every child id is reachable by paging the root node with child_offset.
    ids =
      0
      |> Stream.unfold(fn
        nil ->
          nil

        offset ->
          args = %{"node_id" => outline["id"], "child_offset" => offset}
          page = fetch.(args)["node"]["outline"]
          {Enum.map(page["children"], & &1["id"]), page["next_child_offset"]}
      end)
      |> Enum.concat()

    assert length(ids) == 1500
    assert ids == Enum.uniq(ids)
    assert %{"node" => %{"$id" => _}} = fetch.(%{"node_id" => List.last(ids)})
  end

  test "following a node's next_child_offset with fewer sections still pages it", %{
    secret: secret
  } do
    # The node alone fits the result cap, but not beside the default outline.
    cells =
      for i <- 1..500 do
        %{
          "type" => "text",
          "name" => "Cell #{i} with a fairly long descriptive layer name",
          "opts" => %{"text" => %{"key" => "options.cell_#{i}"}}
        }
      end

    template = %{"type" => "group", "name" => "root", "components" => cells}

    assert %{"widget" => %{"id" => id}, "outline" => %{"id" => root_id}} =
             secret
             |> call_tool("create_widget", %{"name" => "Narrowed", "template" => template})
             |> decoded_text!()

    fetch = fn args ->
      args = Map.merge(%{"widget_id" => id, "node_id" => root_id}, args)
      secret |> call_tool("get_widget_draft", args) |> decoded_text!()
    end

    first = fetch.(%{})["node"]["outline"]
    offset = first["next_child_offset"]
    assert is_integer(offset) and offset > 0

    assert %{"node" => %{"outline" => page}} =
             fetch.(%{"child_offset" => offset, "sections" => []})

    ids = Enum.map(first["children"], & &1["id"]) ++ Enum.map(page["children"], & &1["id"])
    assert page["children"] != [] and ids == Enum.uniq(ids)

    # Even a node whose whole outline fits is paged from the offset.
    assert %{"node" => %{"outline" => %{"children" => tail}}} =
             fetch.(%{"child_offset" => 498, "sections" => []})

    assert length(tail) == 2

    # A stale offset into a node that fits is an empty page, not "over the cap".
    leaf =
      fetch.(%{"node_id" => hd(first["children"])["id"], "child_offset" => 3, "sections" => []})

    assert %{"node" => %{"outline" => %{"children" => []}} = node} = leaf
    refute Map.has_key?(node, "omitted")
    assert node["paged"] =~ "child_offset"
  end

  test "oversized node names cannot hide ids or stall child_offset paging", %{
    secret: secret
  } do
    long_name = fn i -> "#{i} " <> String.duplicate("n", 100_000) end
    # Names that are not even strings must not crowd ids out either.
    list_name = List.duplicate("n", 30_000)

    cells =
      for i <- 1..3,
          do: %{"type" => "text", "name" => if(i == 2, do: list_name, else: long_name.(i))}

    template = %{"type" => "group", "name" => long_name.(0), "components" => cells}

    assert %{"widget" => %{"id" => id}, "outline" => %{"id" => root_id}} =
             secret
             |> call_tool("create_widget", %{"name" => "Long names", "template" => template})
             |> decoded_text!()

    fetch = fn offset ->
      args = %{"widget_id" => id, "node_id" => root_id, "child_offset" => offset}
      secret |> call_tool("get_widget_draft", args) |> decoded_text!()
    end

    ids =
      0
      |> Stream.unfold(fn
        nil ->
          nil

        offset ->
          assert %{"id" => ^root_id, "children" => [_ | _] = children} =
                   outline = fetch.(offset)["node"]["outline"]

          assert outline["next_child_offset"] in [nil | Enum.to_list((offset + 1)..3)]
          {Enum.map(children, & &1["id"]), outline["next_child_offset"]}
      end)
      |> Enum.concat()

    assert length(Enum.uniq(ids)) == 3
  end

  test "a childless root with oversized fields keeps its id in every response", %{
    secret: secret
  } do
    huge = String.duplicate("n", 300_000)

    roots = [
      %{"type" => "text", "name" => huge},
      %{"type" => "text", "name" => List.duplicate("n", 60_000)},
      %{"type" => huge, "name" => "Huge type"},
      # Bindings are kept by the outline too.
      %{"type" => "text", "opts" => %{"text" => %{"key" => "options." <> huge}}}
    ]

    for {template, i} <- Enum.with_index(roots) do
      assert %{"widget" => %{"id" => id}, "outline" => %{"id" => root_id}} =
               secret
               |> call_tool("create_widget", %{"name" => "Childless #{i}", "template" => template})
               |> decoded_text!()

      assert is_binary(root_id)

      assert %{"outline" => %{"id" => ^root_id}} =
               secret |> call_tool("get_widget_draft", %{"widget_id" => id}) |> decoded_text!()

      assert %{"node" => %{"outline" => %{"id" => ^root_id}}} =
               secret
               |> call_tool("get_widget_draft", %{"widget_id" => id, "node_id" => root_id})
               |> decoded_text!()

      assert %{"outline" => %{"id" => clone_root}} =
               secret
               |> call_tool("clone_widget", %{"widget_id" => id, "name" => "Copy #{i}"})
               |> decoded_text!()

      assert is_binary(clone_root)
    end
  end

  test "omitted_findings counts the findings the report itself left out", %{secret: secret} do
    # More errors than a validation report lists.
    cells =
      for i <- 1..250 do
        %{"type" => "text", "opts" => %{"text" => %{"fmt" => "{unclosed #{i}"}}}
      end

    %{"widget" => %{"id" => id}} =
      secret
      |> call_tool("create_widget", %{
        "name" => "Many errors",
        "template" => %{"type" => "group", "components" => cells}
      })
      |> decoded_text!()

    report =
      secret
      |> call_tool("validate_widget", %{"widget_id" => id, "draft" => true})
      |> decoded_text!()

    assert %{"errors" => errors, "warnings" => warnings, "findings" => findings} = report
    assert errors + warnings > length(findings)
    assert length(findings) + report["omitted_findings"] == errors + warnings
  end

  test "reports with oversized findings stay valid JSON with their counts", %{secret: secret} do
    %{"widget" => %{"id" => id}, "outline" => outline} = create(secret)
    reference = "{{asset:images." <> String.duplicate("x", 120_000) <> "}}"

    patched =
      secret
      |> call_tool("patch_widget_draft", %{
        "widget_id" => id,
        "base_revision" => 0,
        "ops" => [
          %{
            "op" => "add",
            "path" => "node:#{outline["id"]}/components/-",
            "value" => %{"type" => "image", "opts" => %{"url" => reference}}
          }
        ]
      })
      |> decoded_text!()

    assert %{"report" => %{"valid" => false}} = patched

    report =
      secret
      |> call_tool("validate_widget", %{"widget_id" => id, "draft" => true})
      |> decoded_text!()

    assert %{"valid" => false, "errors" => errors, "findings" => findings} = report
    assert errors >= 1

    assert length(findings) + Map.get(report, "omitted_findings", 0) ==
             errors + report["warnings"]

    assert Enum.any?(findings, &(&1["rule"] == "asset"))
  end

  test "any oversized tool result is fitted into valid JSON", %{secret: secret} do
    %{"widget" => %{"id" => id}} =
      secret
      |> call_tool("create_widget", %{"name" => "Wide", "template" => wide_template()})
      |> decoded_text!()

    secret
    |> call_tool("publish_widget", %{"widget_id" => id, "base_revision" => 0})
    |> decoded_text!()

    assert %{"data" => %{"id" => ^id, "template" => _}} =
             secret |> call_tool("get_widget", %{"widget_id" => id}) |> decoded_text!()
  end

  test "an oversized active fixture cannot hide the outline ids", %{secret: secret} do
    %{"widget" => %{"id" => id}, "outline" => %{"id" => root_id}} =
      secret
      |> call_tool("create_widget", %{"name" => "Big fixture", "template" => wide_template()})
      |> decoded_text!()

    secret
    |> call_tool("set_widget_fixture", %{
      "widget_id" => id,
      "name" => "Big",
      "options" => %{"title" => String.duplicate("f", 200_000)},
      "active" => true
    })
    |> ok!()

    args = %{"widget_id" => id, "sections" => ["outline", "fixtures"]}

    assert %{
             "active_fixture" => "Big",
             "outline" => %{"id" => ^root_id, "children" => [_ | _]},
             "fixtures" => %{"large_entries" => [%{"pointer" => "/fixtures/" <> _}]}
           } = secret |> call_tool("get_widget_draft", args) |> decoded_text!()
  end

  test "fixture names and widget settings are bounded so they cannot hide outline ids", %{
    secret: secret
  } do
    fixture = &%{"name" => &1, "options" => %{}, "data" => %{}}
    args = %{"name" => "Long names", "template" => wide_template()}

    # Over-long names are rejected (they used to fail with a server error). The
    # limit counts codepoints like the database: 255 "e" + combining accent
    # graphemes are 510 codepoints.
    for long <- [String.duplicate("n", 95_000), String.duplicate("e\u0301", 255)],
        extra <- [
          %{"fixtures" => [fixture.(long)], "active_fixture" => long},
          %{"fixtures" => [fixture.("a"), fixture.(long)]},
          %{"description" => long},
          %{"aspect_ratio" => long}
        ] do
      assert error_text(call_tool(secret, "create_widget", Map.merge(args, extra))) =~
               "at most 255 characters"
    end

    assert error_text(
             call_tool(secret, "create_widget", %{
               args
               | "name" => String.duplicate("e\u0301", 255)
             })
           ) =~ "at most 255 character"

    name = String.duplicate("n", 255)
    others = for i <- 1..300, do: fixture.(String.pad_trailing("#{i}", 255, "f"))

    %{"widget" => %{"id" => id}, "outline" => %{"id" => root_id}} =
      secret
      |> call_tool(
        "create_widget",
        Map.merge(args, %{
          "fixtures" => [fixture.(name) | others],
          "active_fixture" => name,
          "description" => name
        })
      )
      |> decoded_text!()

    for sections <- [["outline"], ["outline", "fixtures"]] do
      args = %{"widget_id" => id, "sections" => sections}

      assert %{
               "widget_id" => ^id,
               "active_fixture" => ^name,
               "outline" => %{"id" => ^root_id, "children" => [%{"id" => _} | _]}
             } = secret |> call_tool("get_widget_draft", args) |> decoded_text!()
    end
  end

  test "agent writes reach open designers like dashboard writes", %{secret: secret} do
    %{"widget" => %{"id" => id}, "outline" => outline} = create(secret)
    Phoenix.PubSub.subscribe(Castmill.PubSub, Authoring.topic(id))
    op = %{"op" => "replace", "path" => "node:#{outline["id"]}/name", "value" => "Renamed"}

    secret
    |> call_tool("patch_widget_draft", %{"widget_id" => id, "base_revision" => 0, "ops" => [op]})
    |> ok!()

    assert_receive {:widget_draft, %{widget_id: ^id, revision: 1, ops: [_], actor_name: name}}
    assert name == "Designer"
  end

  test "strings that escape longer than their bytes are clipped in few encodings" do
    # Escaped newlines first, next to a value that leaves little room.
    body = %{
      "a" => String.duplicate("\n", 200) <> String.duplicate("x", 1_000_000),
      "b" => String.duplicate("y", 99_870)
    }

    :erlang.trace_pattern({Jason, :encode!, :_}, true, [:call_count])

    text =
      try do
        CastmillWeb.MCP.Tools.encode_text(body)
      after
        {:call_count, count} = :erlang.trace_info({Jason, :encode!, 1}, :call_count)
        :erlang.trace_pattern({Jason, :encode!, :_}, false, [:call_count])
        assert count < 100
      end

    assert byte_size(text) <= 100_000
    assert %{"a" => "\n" <> _, "b" => _} = Jason.decode!(text)
  end

  test "deeply nested oversized results are fitted encoding each value once" do
    # About 106 KB nested 1,000 levels deep, like a large widget schema.
    pad = String.duplicate("p", 90)
    body = Enum.reduce(1..1_000, %{"leaf" => pad}, &%{"pad" => pad, "level#{&1}" => &2})
    input_size = byte_size(Jason.encode!(body))
    assert input_size > 100_000

    # Sum the bytes every Jason.encode/encode! call returns while fitting
    # (the one-argument forms delegate to these).
    parent = self()

    task =
      Task.async(fn ->
        receive do: (:go -> send(parent, {:text, CastmillWeb.MCP.Tools.encode_text(body)}))
      end)

    :erlang.trace(task.pid, true, [:call])
    match_spec = [{:_, [], [{:return_trace}]}]
    :erlang.trace_pattern({Jason, :encode!, 2}, match_spec, [:local])
    :erlang.trace_pattern({Jason, :encode, 2}, match_spec, [:local])

    encoded =
      try do
        send(task.pid, :go)
        assert_receive {:text, text}, 30_000
        Task.await(task)
        assert byte_size(text) <= 100_000
        assert %{"pad" => ^pad, "level1000" => %{}} = Jason.decode!(text)
        encoded_bytes(0)
      after
        :erlang.trace_pattern({Jason, :encode!, 2}, false, [:local])
        :erlang.trace_pattern({Jason, :encode, 2}, false, [:local])
      end

    assert encoded < 4 * input_size
  end

  defp encoded_bytes(total) do
    receive do
      {:trace, _, :return_from, {Jason, _, _}, {:ok, json}} ->
        encoded_bytes(total + byte_size(json))

      {:trace, _, :return_from, {Jason, _, _}, json} when is_binary(json) ->
        encoded_bytes(total + byte_size(json))

      {:trace, _, :call, _} ->
        encoded_bytes(total)
    after
      0 -> total
    end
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
          {"patch_widget_draft",
           %{
             "base_revision" => 0,
             "ops" => [%{"op" => "test", "path" => "/template", "value" => %{}}]
           }},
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

  test "upload_widget_asset downloads nothing for widgets the organization does not own", ctx do
    FakeClient.install()
    other_org = organization_fixture(%{network_id: ctx.network.id, name: "Other org"})

    {:ok, _, other_secret} =
      Agents.create_agent(other_org.id, %{"name" => "Other", "role" => "admin"})

    %{"widget" => %{"id" => foreign_id}} = create(other_secret)
    system = Castmill.PlaylistsFixtures.widget_fixture()
    FakeClient.stub("https://images.test/a.png", FakeClient.ok(@png, []))

    for id <- [foreign_id, system.id, 2_000_000_000] do
      text =
        ctx.secret
        |> call_tool("upload_widget_asset", %{
          "widget_id" => id,
          "category" => "images",
          "url" => "https://images.test/a.png"
        })
        |> error_text()

      assert text =~ "HTTP status 404", "#{id}: #{text}"
    end

    refute_received {:safe_http_get, _, _, _}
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
    # The dashboard has no designer view that follows the draft yet.
    test "tools, prompts and docs do not promise a live designer view", %{secret: secret} do
      %{"result" => %{"tools" => tools}} = secret |> rpc("tools/list") |> json_response(200)

      docs =
        for uri <- ["castmill://docs/agent-guide", "castmill://docs/widget-authoring"] do
          %{"result" => %{"contents" => [%{"text" => text}]}} =
            secret |> rpc("resources/read", %{"uri" => uri}) |> json_response(200)

          text
        end

      prompts =
        for {name, args} <- [
              {"design_widget", %{"brief" => "x"}},
              {"make_responsive", %{"widget_id" => "1"}}
            ] do
          %{"result" => %{"messages" => [%{"content" => %{"text" => text}}]}} =
            secret
            |> rpc("prompts/get", %{"name" => name, "arguments" => args})
            |> json_response(200)

          text
        end

      for text <- Enum.map(tools, & &1["description"]) ++ prompts ++ docs do
        refute text =~ ~r/\b(watch|live)\b|share[^.]*designer_url|\(designer_url\)/i
      end

      # What the link does open is stated where agents read about it.
      create = Enum.find(tools, &(&1["name"] == "create_widget"))

      for text <- [create["description"], hd(docs)] do
        assert text =~ ~r/designer_url`? opens the widget in the dashboard/
      end

      # The public developer docs describe the link the same way.
      website = File.read!(Path.expand("../../../../website/docs/developers/mcp.md", __DIR__))
      assert website =~ ~r/designer_url`? that opens the widget in the dashboard/

      # No public page promises watching the draft live before the designer UI.
      for page <- Path.wildcard(Path.expand("../../../../website/docs/**/*.md", __DIR__)) do
        refute File.read!(page) =~
                 ~r/sees each change|link to the designer|links to the widget designer|watch the agent/i,
               page
      end
    end

    test "design_widget and make_responsive render the authoring workflows", %{
      secret: secret,
      organization: organization
    } do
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
      assert text =~ ~s(path: "node:<root $id>/fontScale")

      # The op the prompt suggests sets fontScale whether or not the root has it.
      %{"widget" => %{"id" => id}, "outline" => outline} = create(secret)
      path = "node:#{outline["id"]}/fontScale"
      add = %{"op" => "add", "path" => path, "value" => true}

      [[%{"op" => "remove", "path" => path}], [add], [add]]
      |> Enum.with_index()
      |> Enum.each(fn {ops, revision} ->
        secret
        |> call_tool("patch_widget_draft", %{
          "widget_id" => id,
          "base_revision" => revision,
          "ops" => ops
        })
        |> ok!()
      end)

      {:ok, draft} = Authoring.get_draft(organization.id, id)
      assert draft.template["fontScale"] == true

      # The $styles op the prompt suggests appends to an existing list, so a
      # starter's own breakpoint rules survive.
      assert text =~ ~s(path: "node:<$id>/$styles/-")

      %{"widget" => %{"id" => id}, "outline" => outline} =
        create(secret, %{"starter" => "headline-image"})

      copy = Enum.find(outline["children"], &(&1["name"] == "copy"))
      rule = %{"filter" => %{"@shape" => "portrait"}, "style" => %{"padding" => "3em"}}

      secret
      |> call_tool("patch_widget_draft", %{
        "widget_id" => id,
        "base_revision" => 0,
        "ops" => [%{"op" => "add", "path" => "node:#{copy["id"]}/$styles/-", "value" => rule}]
      })
      |> ok!()

      {:ok, draft} = Authoring.get_draft(organization.id, id)
      node = Enum.find(draft.template["components"], &(&1["name"] == "copy"))

      assert [%{"style" => %{"left" => "0", "top" => "50%", "height" => "50%"}}, ^rule] =
               node["$styles"]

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

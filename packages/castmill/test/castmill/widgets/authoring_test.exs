defmodule Castmill.Widgets.AuthoringTest do
  use Castmill.DataCase, async: false

  import Castmill.ChannelsFixtures
  import Castmill.DevicesFixtures
  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.PlaylistsFixtures

  alias Castmill.{Repo, Resources, Widgets}
  alias Castmill.Widgets.{Authoring, Packages, Widget, WidgetDraft, WidgetDraftOp, WidgetPackage}
  alias Castmill.Widgets.Authoring.Ops

  setup do
    network = network_fixture()
    organization = organization_fixture(%{network_id: network.id})
    user = user_fixture(%{organization_id: organization.id})
    %{network: network, organization: organization, user: user}
  end

  defp create(ctx, attrs \\ %{}) do
    attrs = Map.merge(%{"name" => "Promo #{System.unique_integer([:positive])}"}, attrs)

    attrs =
      if Map.has_key?(attrs, "template"),
        do: attrs,
        else: Map.put_new(attrs, "starter", "announcement")

    {:ok, result} = Authoring.create_widget(ctx.organization.id, ctx.user.id, attrs)
    result
  end

  defp ops(ctx, widget, base, ops),
    do: Authoring.apply_ops(ctx.organization.id, ctx.user.id, widget.id, base, ops)

  defp ids(template), do: for({_segs, node} <- Ops.nodes(template), do: node["$id"])

  # Uploads a PNG (whose bytes end in `content`) as the image asset `name`.
  defp put_png(ctx, widget, name, content, filename \\ "logo.png") do
    png = <<0x89, "PNG", 13, 10, 26, 10, content::binary>>

    Authoring.put_asset(
      ctx.organization.id,
      ctx.user.id,
      widget.id,
      "images",
      name,
      filename,
      png
    )
  end

  # A published organization widget whose items save a "title" option.
  defp published_widget(ctx, attrs \\ %{}) do
    widget_fixture(
      Map.merge(
        %{
          is_system: false,
          organization_id: ctx.organization.id,
          template: %{
            "type" => "group",
            "name" => "root",
            "components" => [%{"type" => "text", "name" => "t", "opts" => %{"text" => "Hi"}}]
          },
          options_schema: %{"title" => %{"type" => "string", "default" => "Hi"}}
        },
        attrs
      )
    )
  end

  describe "create_widget/3" do
    test "creates an unpublished organization widget with a draft from a starter", ctx do
      %{widget: widget, draft: draft, report: report} =
        create(ctx, %{"name" => "Lobby notice", "description" => "Front desk"})

      assert widget.organization_id == ctx.organization.id
      assert widget.published == false
      assert widget.name == "Lobby notice"
      assert widget.slug == "lobby-notice"
      assert widget.description == "Front desk"

      assert draft.widget_id == widget.id
      assert draft.revision == 0
      assert draft.updated_by_id == ctx.user.id
      assert draft.settings["description"] == "Front desk"
      assert draft.settings["aspect_ratio"] == "16:9"
      assert draft.active_fixture == "Default"
      assert draft.options_schema["title"]["type"] == "string"

      # Every node has a unique $id; the starter's name is not the widget's.
      node_ids = ids(draft.template)
      assert length(node_ids) == 5 and Enum.all?(node_ids, &is_binary/1)
      assert node_ids == Enum.uniq(node_ids)
      refute Map.has_key?(draft.translations["es"], "name")
      assert draft.translations["es"]["options"]["title"]["label"] == "Título"

      assert report.valid and report.errors == 0 and report.warnings == 0
    end

    test "makes names and slugs unique", ctx do
      %{widget: first} = create(ctx, %{"name" => "Menu board"})
      other = organization_fixture(%{network_id: ctx.network.id, name: "Other"})

      {:ok, %{widget: second}} =
        Authoring.create_widget(other.id, ctx.user.id, %{
          "name" => "Menu board",
          "starter" => "blank"
        })

      assert {first.name, first.slug} == {"Menu board", "menu-board"}
      assert {second.name, second.slug} == {"Menu board (2)", "menu-board-2"}
    end

    test "numbers a taken name with one lookup of its copies, however many there are", ctx do
      widget_queries = fn name ->
        test = self()
        id = "widget-queries-#{System.unique_integer()}"

        :telemetry.attach(
          id,
          [:castmill, :repo, :query],
          fn _, _, %{query: query}, _ ->
            if self() == test and query =~ ~r/FROM "widgets"/, do: send(test, :widget_query)
          end,
          nil
        )

        try do
          create(ctx, %{"name" => name, "starter" => "blank"})
        after
          :telemetry.detach(id)
        end

        Stream.repeatedly(fn -> receive do: (:widget_query -> 1), after: (0 -> nil) end)
        |> Enum.take_while(& &1)
        |> length()
      end

      few = "Few #{System.unique_integer([:positive])}"
      many = "Many #{System.unique_integer([:positive])}"
      widget_fixture(%{name: few})
      widget_fixture(%{name: many})
      for n <- 2..40, do: widget_fixture(%{name: "#{many} (#{n})"})

      assert widget_queries.(many) == widget_queries.(few)
      assert Repo.get_by!(Widget, name: "#{many} (41)")
    end

    test "allocates a free slug with one lookup of its numbered forms, however many", ctx do
      widget_queries = fn name ->
        test = self()
        id = "widget-queries-#{System.unique_integer()}"

        :telemetry.attach(
          id,
          [:castmill, :repo, :query],
          fn _, _, %{query: query}, _ ->
            if self() == test and query =~ ~r/FROM "widgets"/, do: send(test, :widget_query)
          end,
          nil
        )

        try do
          create(ctx, %{"name" => name, "starter" => "blank"})
        after
          :telemetry.detach(id)
        end

        Stream.repeatedly(fn -> receive do: (:widget_query -> 1), after: (0 -> nil) end)
        |> Enum.take_while(& &1)
        |> length()
      end

      # Names that are free, whose slugs are taken.
      few = "Few slugs #{System.unique_integer([:positive])}"
      many = "Many slugs #{System.unique_integer([:positive])}"
      few_slug = Packages.slugify(few)
      many_slug = Packages.slugify(many)
      widget_fixture(%{slug: few_slug})
      widget_fixture(%{slug: many_slug})
      for n <- 2..40, do: widget_fixture(%{slug: "#{many_slug}-#{n}"})

      assert widget_queries.(many) == widget_queries.(few)
      assert Repo.get_by!(Widget, name: many).slug == "#{many_slug}-41"
      assert Repo.get_by!(Widget, name: few).slug == "#{few_slug}-2"
    end

    test "refuses a template over the node budget of ops", ctx do
      name = "Big #{System.unique_integer([:positive])}"
      template = %{"type" => "group", "components" => List.duplicate(%{"type" => "text"}, 14_000)}

      assert {:error, {:invalid_document, "the template would exceed " <> _}} =
               Authoring.create_widget(ctx.organization.id, ctx.user.id, %{
                 "name" => name,
                 "template" => template
               })

      refute Repo.get_by(Widget, name: name)
    end

    test "counts the $ids its nodes get against the byte budget of ops", ctx do
      nodes = List.duplicate(%{"type" => "text"}, 13_000)
      # Just under the budget without the $ids, over it with them.
      text = String.duplicate("x", 8_000_000 - 13_000 * 16 - 1_000)

      assert {:error, {:invalid_document, "the draft would exceed " <> _}} =
               Authoring.create_widget(ctx.organization.id, ctx.user.id, %{
                 "name" => "Big #{System.unique_integer([:positive])}",
                 "template" => %{"type" => "group", "components" => nodes},
                 "fixtures" => [%{"name" => "Default", "data" => %{"text" => text}}]
               })
    end

    test "saves a draft with validation errors, which the report locates", ctx do
      template = %{
        "type" => "group",
        "components" => [%{"type" => "group", "style" => %{"display" => "grid"}}]
      }

      %{draft: draft, report: report} = create(ctx, %{"template" => template})

      refute report.valid
      [_root, child_id] = ids(draft.template)

      assert %{
               rule: "css-unsupported",
               node_id: ^child_id,
               path: "/template/components/0/style/display"
             } =
               Enum.find(report.findings, &(&1.severity == :error))
    end

    test "locates a binding error in a child component at that component", ctx do
      template = %{
        "type" => "group",
        "components" => [
          %{"type" => "text", "name" => "t", "opts" => %{"text" => %{"fmt" => "{"}}}
        ]
      }

      %{draft: draft, report: report} = create(ctx, %{"template" => template})
      [_root, child_id] = ids(draft.template)

      assert %{node_id: ^child_id, path: "/template/components/0/opts/text"} =
               Enum.find(report.findings, &(&1.rule == "bindings"))
    end

    test "unknown asset placeholders are clipped and kept within the report budget", ctx do
      name = String.duplicate("x", 70_000)

      template = %{
        "type" => "group",
        "style" => %{"background-image" => "url({{asset:images.#{name}}})"}
      }

      %{report: report} = create(ctx, %{"template" => template})

      assert [%{rule: "asset", message: message, params: %{"message" => message}}] =
               Enum.filter(report.findings, &(&1.rule == "asset"))

      assert String.length(message) <= 500
      assert byte_size(Jason.encode!(report)) < 100_000
    end

    test "reports every unresolvable asset placeholder where it is, malformed ones included",
         ctx do
      image = fn name, url -> %{"type" => "image", "name" => name, "opts" => %{"url" => url}} end

      template = %{
        "type" => "group",
        "components" => [
          image.("one", "{{asset:images.one}}"),
          image.("two", "{{asset:images.two}}"),
          image.("no-category", "{{asset:logo}}"),
          image.("space", "{{ asset:images.my logo }}")
        ]
      }

      %{widget: widget, draft: draft, report: report} =
        create(ctx, %{
          "template" => template,
          "options_schema" => %{
            "logo" => %{"type" => "url", "default" => "{{asset:images.def}}"}
          }
        })

      [_root | node_ids] = ids(draft.template)

      assert [
               %{path: "/options_schema/logo/default", node_id: nil} = default,
               %{path: "/template/components/0/opts/url"} = one,
               %{path: "/template/components/1/opts/url"} = two,
               %{path: "/template/components/2/opts/url"} = no_category,
               %{path: "/template/components/3/opts/url"} = space
             ] = Enum.filter(report.findings, &(&1.rule == "asset"))

      assert Enum.map([one, two, no_category, space], & &1.node_id) == node_ids
      assert default.message == "Unknown asset reference {{asset:images.def}}"
      assert two.message == "Unknown asset reference {{asset:images.two}}"
      assert no_category.message =~ "Malformed asset reference {{asset:logo}}"
      assert space.message =~ "Malformed asset reference {{ asset:images.my logo }}"

      # The placeholder default isn't also reported as a value of the wrong type.
      refute Enum.any?(report.findings, &(&1.rule == "options-schema"))

      assert {:error, "Unknown asset reference {{asset:images.def}}"} =
               Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, draft.revision)
    end

    test "a malformed asset placeholder is an error, not a literal URL", ctx do
      template = %{
        "type" => "group",
        "components" => [
          %{"type" => "image", "name" => "logo", "opts" => %{"url" => "{{asset:logo}}"}}
        ]
      }

      %{widget: widget, draft: draft, report: report} = create(ctx, %{"template" => template})

      assert %{valid: false, findings: [%{rule: "asset", severity: :error}]} = report

      assert {:error, "Malformed asset reference {{asset:logo}}" <> _} =
               Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, draft.revision)

      refute Repo.get!(Widget, widget.id).published
    end

    test "labels and widget settings are limited to 255 characters, counted like the database",
         ctx do
      org = ctx.organization.id
      # 255 graphemes, 510 codepoints: over the varchar(255) limit.
      long = String.duplicate("e\u0301", 255)
      template = %{"type" => "group"}

      assert {:error, {:invalid_document, _}} =
               Authoring.create_widget(org, ctx.user.id, %{
                 "name" => "x",
                 "template" => template,
                 "fixtures" => [%{"name" => long}],
                 "active_fixture" => long
               })

      assert {:error, {:invalid_document, _}} =
               Authoring.create_widget(org, ctx.user.id, %{
                 "name" => "x",
                 "template" => template,
                 "description" => long
               })

      assert {:error, %Ecto.Changeset{}} =
               Authoring.create_widget(org, ctx.user.id, %{"name" => long, "template" => template})
    end

    test "object keys longer than the key limit are refused anywhere in a draft", ctx do
      long = String.duplicate("k", 1_001)

      assert {:error, {:invalid_document, message}} =
               Authoring.create_widget(ctx.organization.id, ctx.user.id, %{
                 "name" => "x",
                 "template" => %{"type" => "group", "opts" => %{long => 1}}
               })

      assert message =~ "object keys"

      assert {:ok, _} =
               Authoring.create_widget(ctx.organization.id, ctx.user.id, %{
                 "name" => "y",
                 "template" => %{
                   "type" => "group",
                   "opts" => %{String.duplicate("k", 1_000) => 1}
                 }
               })
    end

    test "templates whose nodes nest too deep are refused before their $ids", ctx do
      chain = fn levels ->
        Enum.reduce(2..levels//1, %{"type" => "group"}, fn _, node ->
          %{"type" => "group", "components" => [node]}
        end)
      end

      assert {:error, {:invalid_document, "template nodes must nest at most 64 levels deep"}} =
               Authoring.create_widget(ctx.organization.id, ctx.user.id, %{
                 "name" => "x",
                 "template" => chain.(65)
               })

      assert {:ok, _} =
               Authoring.create_widget(ctx.organization.id, ctx.user.id, %{
                 "name" => "x",
                 "template" => chain.(64)
               })
    end

    test "rejects unknown starters and malformed documents", ctx do
      org = ctx.organization.id

      assert {:error, :unknown_starter} =
               Authoring.create_widget(org, ctx.user.id, %{"name" => "x", "starter" => "nope"})

      assert {:error, {:invalid_document, _}} =
               Authoring.create_widget(org, ctx.user.id, %{"name" => "x", "template" => "html"})

      assert {:error, {:invalid_document, _}} =
               Authoring.create_widget(org, ctx.user.id, %{
                 "name" => "x",
                 "template" => %{"type" => "group"},
                 "fixtures" => [%{"name" => "a"}, %{"name" => "a"}]
               })

      assert {:error, %Ecto.Changeset{}} =
               Authoring.create_widget(org, ctx.user.id, %{"starter" => "blank"})
    end

    test "the active fixture must name one of the fixtures", ctx do
      org = ctx.organization.id

      assert {:error, {:invalid_document, "active_fixture must be a fixture name"}} =
               Authoring.create_widget(org, ctx.user.id, %{
                 "name" => "x",
                 "template" => %{"type" => "group"},
                 "fixtures" => [%{"name" => "a"}],
                 "active_fixture" => "b"
               })

      %{widget: widget} = create(ctx)

      assert {:error, {:invalid_document, "active_fixture must be a fixture name"}} =
               ops(ctx, widget, 0, [
                 %{"op" => "replace", "path" => "/active_fixture", "value" => "Missing"}
               ])
    end

    test "sections can't be removed: the saved draft and the broadcast ops agree", ctx do
      %{widget: widget} = create(ctx)
      Phoenix.PubSub.subscribe(Castmill.PubSub, Authoring.topic(widget.id))
      remove = [%{"op" => "remove", "path" => "/active_fixture"}]

      assert {:error, {:invalid_document, "active_fixture can't be removed"}} =
               ops(ctx, widget, 0, remove)

      refute_received {:widget_draft, _}

      # No active fixture is null, as saved and as broadcast.
      unset = [%{"op" => "replace", "path" => "/active_fixture", "value" => nil}]
      assert {:ok, %{draft: %{revision: 1, active_fixture: nil}}} = ops(ctx, widget, 0, unset)
      assert_receive {:widget_draft, %{revision: 1, ops: ^unset}}
    end

    test "unpublished widgets are hidden from playlists but listed as drafts", ctx do
      %{widget: widget} = create(ctx)
      org = ctx.organization.id

      refute widget.id in Enum.map(Widgets.list_available_widgets(org), & &1.id)
      assert widget.id in Enum.map(Widgets.list_available_widgets(org, %{drafts: true}), & &1.id)

      assert Widgets.count_available_widgets(org, %{drafts: true}) ==
               Widgets.count_available_widgets(org) + 1

      refute Widgets.available?(org, widget.id)
      playlist = playlist_fixture(%{organization_id: org})

      assert {:error, :not_found} =
               Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 1000)
    end
  end

  describe "get_draft/2" do
    test "creates the draft of a published widget on first access", ctx do
      widget = published_widget(ctx, %{description: "Hello", aspect_ratio: "9:16"})

      assert {:ok, draft} = Authoring.get_draft(ctx.organization.id, widget.id)
      assert draft.revision == 0
      assert Ops.strip_ids(draft.template) == widget.template
      assert length(Enum.uniq(ids(draft.template))) == 2
      assert draft.fixtures == [%{"name" => "Default", "options" => %{}, "data" => %{}}]

      assert draft.settings == %{
               "description" => "Hello",
               "aspect_ratio" => "9:16",
               "update_interval_seconds" => 60
             }

      assert {:ok, %WidgetDraft{id: id}} = Authoring.get_draft(ctx.organization.id, widget.id)
      assert id == draft.id
    end

    test "only the owner organization has drafts", ctx do
      system = widget_fixture()
      other = organization_fixture(%{network_id: ctx.network.id, name: "Other"})
      %{widget: widget} = create(ctx)

      assert {:error, :not_found} = Authoring.get_draft(ctx.organization.id, system.id)
      assert {:error, :not_found} = Authoring.get_draft(other.id, widget.id)
      assert {:error, :not_found} = Authoring.get_draft(ctx.organization.id, "nope")
    end
  end

  describe "apply_ops/5" do
    setup ctx do
      %{widget: widget, draft: draft} = create(ctx)
      Phoenix.PubSub.subscribe(Castmill.PubSub, "widget_designer:#{widget.id}")
      %{widget: widget, draft: draft}
    end

    test "applies ops atomically, logs and broadcasts the write", ctx do
      ops = [
        %{"op" => "replace", "path" => "/options_schema/title/default", "value" => "Welcome"},
        %{"op" => "add", "path" => "/template/components/-", "value" => %{"type" => "group"}}
      ]

      assert {:ok, %{draft: draft, report: report, assigned_ids: [new_id]}} =
               ops(ctx, ctx.widget, 0, ops)

      assert draft.revision == 1
      assert draft.options_schema["title"]["default"] == "Welcome"
      assert List.last(draft.template["components"])["$id"] == new_id
      assert report.valid

      assert [%WidgetDraftOp{revision: 1, touched: touched, actor_id: actor}] =
               Repo.all(WidgetDraftOp)

      assert touched == ["/options_schema/title/default", "##{draft.template["$id"]}/components"]
      assert actor == ctx.user.id

      widget_id = ctx.widget.id
      user_id = ctx.user.id

      # The ops lack the $id given to the added node, so designers refetch.
      assert_receive {:widget_draft,
                      %{widget_id: ^widget_id, revision: 1, ops: nil, actor_id: ^user_id}}

      # Writes that assign no $ids are broadcast as they are.
      edit = [%{"op" => "replace", "path" => "/options_schema/title/default", "value" => "Hi"}]
      {:ok, %{assigned_ids: []}} = ops(ctx, ctx.widget, 1, edit)
      assert_receive {:widget_draft, %{revision: 2, ops: ^edit}}

      # Players never see drafts.
      assert Repo.get!(Widget, ctx.widget.id).template == %{"type" => "group", "components" => []}
    end

    test "a failing op writes nothing", ctx do
      assert {:error, {:invalid_op, 1, _}} =
               ops(ctx, ctx.widget, 0, [
                 %{"op" => "replace", "path" => "/settings/aspect_ratio", "value" => "1:1"},
                 %{"op" => "remove", "path" => "/settings/missing"}
               ])

      assert {:error, {:invalid_document, _}} =
               ops(ctx, ctx.widget, 0, [
                 %{"op" => "add", "path" => "/settings/update_interval_seconds", "value" => 1}
               ])

      assert {:error, {:invalid_op, nil, _}} = ops(ctx, ctx.widget, "0", [])
      assert Repo.get!(WidgetDraft, ctx.draft.id).revision == 0
      refute_received {:widget_draft, _}
    end

    test "rebases a stale write whose paths are disjoint from the writes since", ctx do
      [_root, _bar, content | _] = ids(ctx.draft.template)

      {:ok, _} =
        ops(ctx, ctx.widget, 0, [
          %{"op" => "replace", "path" => "/settings/aspect_ratio", "value" => "1:1"}
        ])

      {:ok, _} =
        ops(ctx, ctx.widget, 1, [
          %{"op" => "add", "path" => "/template/components/0", "value" => %{"type" => "group"}}
        ])

      # Based on revision 0, addressed by node: still where it was meant to go.
      assert {:ok, %{draft: draft}} =
               ops(ctx, ctx.widget, 0, [
                 %{"op" => "add", "path" => "node:#{content}/style/opacity", "value" => "0.9"},
                 %{"op" => "replace", "path" => "/options_schema/title/default", "value" => "Hi"}
               ])

      assert draft.revision == 3
      assert draft.settings["aspect_ratio"] == "1:1"
      assert Enum.at(draft.template["components"], 2)["style"]["opacity"] == "0.9"
    end

    test "a stale write that touches what changed since is a conflict", ctx do
      {:ok, _} =
        ops(ctx, ctx.widget, 0, [
          %{"op" => "replace", "path" => "/options_schema/title/default", "value" => "A"}
        ])

      assert {:error, :conflict, %WidgetDraft{revision: 1} = current} =
               ops(ctx, ctx.widget, 0, [
                 %{
                   "op" => "replace",
                   "path" => "/options_schema/title",
                   "value" => %{"type" => "string"}
                 }
               ])

      assert current.options_schema["title"]["default"] == "A"
    end

    test "a stale pointer into an array that changed since is a conflict", ctx do
      {:ok, _} =
        ops(ctx, ctx.widget, 0, [%{"op" => "remove", "path" => "/template/components/0"}])

      # /template/components/0 was the accent bar at revision 0; it is now the content.
      assert {:error, :conflict, %WidgetDraft{revision: 1}} =
               ops(ctx, ctx.widget, 0, [
                 %{
                   "op" => "add",
                   "path" => "/template/components/0/style/opacity",
                   "value" => "1"
                 }
               ])

      # An op that no longer applies to the current draft is a conflict too.
      assert {:error, :conflict, %WidgetDraft{revision: 1}} =
               ops(ctx, ctx.widget, 0, [
                 %{
                   "op" => "add",
                   "path" => "/template/components/1/style/opacity",
                   "value" => "1"
                 }
               ])
    end

    test "stale writes conflict with structural changes of the nodes they reach", ctx do
      text = fn name -> %{"type" => "text", "name" => name, "opts" => %{"text" => name}} end

      template = %{
        "type" => "group",
        "components" => [text.("a"), %{"type" => "group", "components" => [text.("c")]}]
      }

      %{widget: widget, draft: draft} = create(ctx, %{"template" => template})
      [_root, _a, b, c] = ids(draft.template)
      edit_c = %{"op" => "replace", "path" => "node:#{c}/opts/text", "value" => "edited"}

      # Each pair: a write at revision N, then a stale one based on N - 1.
      cases = [
        # Removing a node conflicts with a stale edit of a node inside it...
        {[edit_c], [%{"op" => "remove", "path" => "node:#{b}"}]},
        # ...and copying it with a stale copy of what changed inside it.
        {[edit_c],
         [%{"op" => "copy", "from" => "node:#{b}", "path" => "/template/components/-"}]},
        # Moving a node out of the template removes the nodes inside it.
        {[edit_c],
         [%{"op" => "move", "from" => "node:#{b}", "path" => "/fixtures/0/data/saved"}]},
        # A stale pointer reaching the node that replaced the one it meant.
        {[%{"op" => "replace", "path" => "/template/components/0", "value" => text.("d")}],
         [%{"op" => "replace", "path" => "/template/components/0/name", "value" => "x"}]},
        # A stale pointer reaching a replaced root.
        {[%{"op" => "replace", "path" => "/template", "value" => %{"type" => "group"}}],
         [%{"op" => "add", "path" => "/template/style", "value" => %{"color" => "red"}}]}
      ]

      Enum.reduce(cases, 0, fn {first, stale}, revision ->
        assert {:ok, %{draft: %{revision: current}}} = ops(ctx, widget, revision, first)

        assert {:error, :conflict, %WidgetDraft{revision: ^current}} =
                 ops(ctx, widget, revision, stale)

        current
      end)
    end

    test "writes based on revisions too old (or in the future) are conflicts", ctx do
      {:ok, _} =
        ops(ctx, ctx.widget, 0, [
          %{"op" => "replace", "path" => "/settings/aspect_ratio", "value" => "1:1"}
        ])

      Repo.delete_all(WidgetDraftOp)
      edit = [%{"op" => "replace", "path" => "/options_schema/title/default", "value" => "B"}]

      assert {:error, :conflict, %WidgetDraft{revision: 1}} = ops(ctx, ctx.widget, 0, edit)
      assert {:error, :conflict, %WidgetDraft{revision: 1}} = ops(ctx, ctx.widget, 5, edit)
      assert {:ok, %{draft: %{revision: 2}}} = ops(ctx, ctx.widget, 1, edit)
    end

    test "keeps the last 100 writes", ctx do
      for revision <- 0..101 do
        {:ok, _} =
          ops(ctx, ctx.widget, revision, [
            %{
              "op" => "replace",
              "path" => "/options_schema/title/default",
              "value" => "#{revision}"
            }
          ])
      end

      revisions = Repo.all(from(o in WidgetDraftOp, select: o.revision, order_by: o.revision))
      assert revisions == Enum.to_list(3..102)
    end

    test "other organizations can't write the draft", ctx do
      other = organization_fixture(%{network_id: ctx.network.id, name: "Other"})

      assert {:error, :not_found} =
               Authoring.apply_ops(other.id, ctx.user.id, ctx.widget.id, 0, [])
    end
  end

  describe "publish/4" do
    test "stores and publishes assets of a widget with a long slug", ctx do
      %{widget: widget} = create(ctx)
      # A valid slug; its asset keys are longer than 255 characters.
      Repo.update!(Ecto.Changeset.change(widget, slug: String.duplicate("s", 240)))

      assert {:ok, %{draft: draft}} = put_png(ctx, widget, "logo", "a")
      assert [key] = draft.asset_keys
      assert String.length(key) > 255
      assert Repo.get(Castmill.Widgets.WidgetStoredAsset, key)

      assert {:ok, %{version: version}} =
               Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, draft.revision)

      assert Repo.get_by!(WidgetPackage, widget_id: widget.id, version: version).asset_keys ==
               [key]
    end

    test "a removed setting is cleared on publish, not kept from the published version", ctx do
      %{widget: widget} = create(ctx, %{"description" => "Old", "aspect_ratio" => "1:1"})

      {:ok, %{draft: draft}} =
        ops(ctx, widget, 0, [
          %{"op" => "add", "path" => "/settings/update_interval_seconds", "value" => 300}
        ])

      {:ok, %{widget: published}} =
        Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, draft.revision)

      assert {published.description, published.aspect_ratio, published.update_interval_seconds} ==
               {"Old", "1:1", 300}

      {:ok, %{draft: draft}} =
        ops(
          ctx,
          widget,
          draft.revision,
          for(
            key <- ~w(description aspect_ratio update_interval_seconds),
            do: %{"op" => "remove", "path" => "/settings/#{key}"}
          )
        )

      {:ok, %{widget: published, version: version}} =
        Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, draft.revision)

      assert {published.description, published.aspect_ratio, published.update_interval_seconds} ==
               {nil, nil, 60}

      package = Repo.get_by!(WidgetPackage, widget_id: widget.id, version: version)

      assert Map.take(Jason.decode!(package.content), ~w(description aspect_ratio)) ==
               %{"description" => nil, "aspect_ratio" => nil}
    end

    test "publishes the compiled draft as a new version", ctx do
      %{widget: widget, draft: draft} = create(ctx, %{"starter" => "headline-image"})
      key = "widget-assets/#{widget.slug}/0123456789abcdef/images/logo.png"
      logo = "https://cdn.test/" <> key

      # The asset manifest is written by the asset API; placeholders stay in the draft.
      draft
      |> Ecto.Changeset.change(
        assets: %{
          "images" => %{"logo" => %{"path" => "images/logo.png", "url" => logo, "key" => key}}
        },
        asset_keys: [key]
      )
      |> Repo.update!()

      {:ok, %{draft: draft}} =
        ops(ctx, widget, 0, [
          %{
            "op" => "add",
            "path" => "/options_schema/image/default",
            "value" => "{{asset:images.logo}}"
          }
        ])

      assert {:ok, %{widget: published, version: 1, report: %{valid: true}}} =
               Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, draft.revision)

      assert published.published
      assert published.options_schema["image"]["default"] == logo
      refute published.template |> Jason.encode!() |> String.contains?("$id")
      assert published.template == Ops.strip_ids(draft.template)
      assert published.aspect_ratio == "16:9"
      assert Widgets.available?(ctx.organization.id, widget.id)

      package = Repo.get_by!(WidgetPackage, widget_id: widget.id, version: 1)
      assert package.asset_keys == [key]
      assert package.uploaded_by_id == ctx.user.id
      source = Jason.decode!(package.content)
      assert source["options_schema"]["image"]["default"] == "{{asset:images.logo}}"
      assert source["slug"] == widget.slug
      refute package.content =~ "$id"

      # The draft is kept as it was.
      assert Repo.get!(WidgetDraft, draft.id).revision == draft.revision
    end

    test "refuses drafts with validation errors or unknown assets", ctx do
      %{widget: widget} = create(ctx)

      {:ok, %{draft: draft}} =
        ops(ctx, widget, 0, [
          %{"op" => "add", "path" => "/template/style/display", "value" => "grid"}
        ])

      assert {:error, {:invalid, %{valid: false, errors: 1}}} =
               Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, draft.revision)

      {:ok, %{draft: draft, report: report}} =
        ops(ctx, widget, draft.revision, [
          %{"op" => "remove", "path" => "/template/style/display"},
          %{
            "op" => "add",
            "path" => "/template/style/background-image",
            "value" => "url({{asset:images.x}})"
          }
        ])

      assert [%{rule: "asset", severity: :error}] = report.findings

      assert {:error, "Unknown asset reference {{asset:images.x}}"} =
               Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, draft.revision)

      refute Repo.get!(Widget, widget.id).published
    end

    test "can remove the last field of a schema", ctx do
      widget = published_widget(ctx)
      {:ok, draft} = Authoring.get_draft(ctx.organization.id, widget.id)

      {:ok, %{draft: draft}} =
        ops(ctx, widget, draft.revision, [%{"op" => "remove", "path" => "/options_schema/title"}])

      assert {:ok, %{widget: published}} =
               Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, draft.revision)

      assert published.options_schema == %{}
    end

    test "sample data that doesn't match the data schema is a finding, not a crash", ctx do
      %{widget: widget} = create(ctx)

      {:ok, %{draft: draft}} =
        ops(ctx, widget, 0, [
          %{"op" => "add", "path" => "/data_schema/flag", "value" => "boolean"},
          %{"op" => "replace", "path" => "/fixtures/0/data", "value" => %{"flag" => "yes"}}
        ])

      assert %{valid: false, findings: findings} = Authoring.report(draft)
      assert Enum.any?(findings, &(&1.rule == "data"))

      assert {:error, {:invalid_fixture, "data: " <> _}} =
               Authoring.put_fixture(ctx.organization.id, ctx.user.id, widget.id, "Flags", %{
                 "data" => %{"flag" => "yes"}
               })

      assert {:error, {:invalid, _report}} =
               Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, draft.revision)
    end

    test "fixture values with unresolvable asset placeholders are an asset error", ctx do
      %{widget: widget} = create(ctx)
      missing = "{{asset:images.missing}}"

      {:ok, %{draft: draft}} =
        ops(ctx, widget, 0, [
          %{"op" => "add", "path" => "/data_schema/label", "value" => "string"},
          %{"op" => "replace", "path" => "/fixtures/0/data", "value" => %{"label" => missing}}
        ])

      message = "Unknown asset reference #{missing}"

      assert %{valid: false, findings: findings} = Authoring.report(draft)

      assert [%{severity: :error, path: "/data", params: %{"message" => ^message}}] =
               Enum.filter(findings, &(&1.rule == "asset"))

      assert {:error, {:invalid_fixture, "data: " <> ^message}} =
               Authoring.put_fixture(ctx.organization.id, ctx.user.id, widget.id, "Missing", %{
                 "data" => %{"label" => missing}
               })

      assert {:error, {:invalid_fixture, "options: " <> ^message}} =
               Authoring.put_fixture(ctx.organization.id, ctx.user.id, widget.id, "Missing", %{
                 "options" => %{"title" => missing}
               })

      assert {:error, {:invalid, _report}} =
               Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, draft.revision)
    end

    test "fixture options that don't match the options schema are a finding", ctx do
      %{widget: widget} = create(ctx)

      {:ok, %{draft: draft}} =
        ops(ctx, widget, 0, [
          %{"op" => "add", "path" => "/options_schema/flag", "value" => "boolean"},
          %{"op" => "replace", "path" => "/fixtures/0/options", "value" => %{"flag" => "yes"}}
        ])

      assert %{valid: false, findings: findings} = Authoring.report(draft)
      assert Enum.any?(findings, &(&1.rule == "options" and &1.severity == :error))

      assert {:error, {:invalid_fixture, "options: " <> _}} =
               Authoring.put_fixture(ctx.organization.id, ctx.user.id, widget.id, "Flags", %{
                 "options" => %{"flag" => "yes"}
               })

      assert {:error, {:invalid, _report}} =
               Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, draft.revision)
    end

    test "a fixture's asset placeholder defaults are checked as published", ctx do
      %{widget: widget, draft: draft} = create(ctx, %{"starter" => "headline-image"})
      key = "widget-assets/#{widget.slug}/0123456789abcdef/images/logo.png"

      draft
      |> Ecto.Changeset.change(
        assets: %{
          "images" => %{
            "logo" => %{
              "path" => "images/logo.png",
              "url" => "https://cdn.test/" <> key,
              "key" => key
            }
          }
        },
        asset_keys: [key]
      )
      |> Repo.update!()

      {:ok, _} =
        ops(ctx, widget, 0, [
          %{
            "op" => "add",
            "path" => "/options_schema/image/default",
            "value" => "{{asset:images.logo}}"
          }
        ])

      put = fn attrs ->
        Authoring.put_fixture(ctx.organization.id, ctx.user.id, widget.id, "Logo", attrs)
      end

      assert {:ok, %{draft: draft, report: %{valid: true}}} = put.(%{"active" => true})

      # The default stays a placeholder, following the asset.
      assert Enum.find(draft.fixtures, &(&1["name"] == "Logo"))["options"]["image"] ==
               "{{asset:images.logo}}"

      # Writing the fixture again keeps (and checks) its options.
      assert {:ok, %{draft: draft, report: %{valid: true}}} = put.(%{"data" => %{}})

      assert {:ok, _} =
               Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, draft.revision)
    end

    test "a fixture's asset placeholder options get the other defaults", ctx do
      %{widget: widget, draft: draft} = create(ctx, %{"starter" => "headline-image"})
      key = "widget-assets/#{widget.slug}/0123456789abcdef/images/logo.png"

      draft
      |> Ecto.Changeset.change(
        assets: %{
          "images" => %{
            "logo" => %{
              "path" => "images/logo.png",
              "url" => "https://cdn.test/" <> key,
              "key" => key
            }
          }
        },
        asset_keys: [key]
      )
      |> Repo.update!()

      assert {:ok, %{draft: draft, report: %{valid: true}}} =
               Authoring.put_fixture(ctx.organization.id, ctx.user.id, widget.id, "Logo", %{
                 "options" => %{"image" => "{{asset:images.logo}}"},
                 "active" => true
               })

      options = Enum.find(draft.fixtures, &(&1["name"] == "Logo"))["options"]
      assert options["image"] == "{{asset:images.logo}}"
      assert options["headline"] == "Your headline here"
      assert options["background"] == "#0f172a"
    end

    test "a fixture without options is checked as empty options", ctx do
      %{widget: widget} = create(ctx)

      {:ok, %{draft: draft}} =
        ops(ctx, widget, 0, [
          %{
            "op" => "add",
            "path" => "/options_schema/count",
            "value" => %{"type" => "number", "required" => true}
          },
          %{"op" => "remove", "path" => "/fixtures/0/options"}
        ])

      assert %{valid: false, findings: findings} = Authoring.report(draft)
      assert Enum.any?(findings, &(&1.rule == "options" and &1.severity == :error))

      assert {:error, {:invalid, _report}} =
               Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, draft.revision)
    end

    test "validates choices against the widget's integration, outside the draft", ctx do
      widget =
        published_widget(ctx, %{
          meta: %{
            "integration" => %{"fetcher" => "Castmill.Widgets.Integrations.Fetchers.TestChoices"}
          },
          options_schema: %{
            "title" => %{"type" => "string", "default" => "Hi"},
            "listing" => %{"type" => "string", "choices" => %{"list" => "listings"}}
          }
        })

      {:ok, draft} = Authoring.get_draft(ctx.organization.id, widget.id)
      assert %{valid: true, errors: 0} = Authoring.report(draft)

      assert {:ok, %{widget: published}} =
               Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, draft.revision)

      assert published.meta == widget.meta
    end

    test "every fixture of every starter can be activated as it is", ctx do
      for %{"id" => starter} <- Authoring.Starters.list() do
        %{widget: widget, draft: draft} = create(ctx, %{"starter" => starter})

        for %{"name" => name} <- draft.fixtures do
          assert {:ok, %{draft: %{active_fixture: ^name}}} =
                   Authoring.put_fixture(ctx.organization.id, ctx.user.id, widget.id, name, %{
                     "active" => true
                   }),
                 "#{starter}: #{name}"
        end
      end

      # Only sample data accepts them: saved items still need HTTP(S) URLs.
      png = "data:image/png;base64,iVBORw0KGgo="

      # The validation report accepts embedded images in the active fixture's
      # data too, so such a fixture can be published.
      %{widget: widget} = create(ctx, %{"starter" => "headline-image"})

      {:ok, _} =
        ops(ctx, widget, 0, [%{"op" => "add", "path" => "/data_schema/img", "value" => "url"}])

      assert {:ok, %{draft: draft}} =
               Authoring.put_fixture(ctx.organization.id, ctx.user.id, widget.id, "Default", %{
                 "active" => true,
                 "data" => %{"img" => png}
               })

      assert %{valid: true, errors: 0} = Authoring.report(draft)

      assert {:ok, _} =
               Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, draft.revision)

      schema = %{"image" => "url"}
      assert {:error, _} = Castmill.Widgets.Schema.validate_data(schema, %{"image" => png})

      assert {:ok, _} =
               Castmill.Widgets.Schema.validate_data(schema, %{"image" => png},
                 embedded_images: true
               )

      %{widget: widget} = create(ctx, %{"starter" => "headline-image"})

      for image <- [
            "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' onload='x()'/%3E",
            "data:text/html;base64,PGI+aGk8L2I+",
            "javascript:alert(1)"
          ] do
        assert {:error, {:invalid_fixture, "options: " <> _}} =
                 Authoring.put_fixture(ctx.organization.id, ctx.user.id, widget.id, "Unsafe", %{
                   "options" => %{"image" => image}
                 })
      end
    end

    test "new fixtures get the options schema defaults they don't set", ctx do
      %{widget: widget, draft: draft} = create(ctx, %{"starter" => "ticker"})
      defaults = hd(draft.fixtures)["options"]
      assert [_ | _] = defaults["messages"]

      assert {:ok, %{draft: draft}} =
               Authoring.put_fixture(ctx.organization.id, ctx.user.id, widget.id, "Short", %{
                 "options" => %{"label" => "SALE"}
               })

      assert Enum.find(draft.fixtures, &(&1["name"] == "Short"))["options"] ==
               Map.put(defaults, "label", "SALE")
    end

    test "new fixtures get nested defaults and keep values the schema doesn't name", ctx do
      %{widget: widget, draft: draft} = create(ctx)

      style = %{
        "type" => "map",
        "schema" => %{
          "color" => %{"type" => "color", "default" => "#ffffff"},
          "size" => %{"type" => "number", "default" => 12}
        }
      }

      {:ok, _} =
        ops(ctx, widget, draft.revision, [
          %{"op" => "add", "path" => "/options_schema/style", "value" => style}
        ])

      assert {:ok, %{draft: draft}} =
               Authoring.put_fixture(ctx.organization.id, ctx.user.id, widget.id, "Dark", %{
                 "options" => %{"style" => %{"color" => "#000000"}, "extra" => 1}
               })

      assert %{"style" => %{"color" => "#000000", "size" => 12}, "extra" => 1} =
               Enum.find(draft.fixtures, &(&1["name"] == "Dark"))["options"]
    end

    test "requires every font to have a name and a URL", ctx do
      %{widget: widget} = create(ctx)

      {:ok, %{draft: draft, report: report}} =
        ops(ctx, widget, 0, [%{"op" => "add", "path" => "/fonts/-", "value" => %{}}])

      # An incomplete font can stay in the draft, but not be published.
      assert %{valid: false} = report
      assert Enum.any?(report.findings, &(&1.path == "/fonts/0" and &1.severity == :error))

      assert {:error, {:invalid, _report}} =
               Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, draft.revision)

      {:ok, %{draft: draft, report: report}} =
        ops(ctx, widget, draft.revision, [
          %{
            "op" => "replace",
            "path" => "/fonts/0",
            "value" => %{
              "name" => "Brand",
              "url" => "https://cdn.test/brand.woff2",
              "optional" => true
            }
          }
        ])

      assert %{valid: true} = report

      assert {:ok, _} =
               Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, draft.revision)
    end

    test "refuses a stale revision", ctx do
      %{widget: widget} = create(ctx)

      {:ok, _} =
        ops(ctx, widget, 0, [
          %{"op" => "add", "path" => "/settings/aspect_ratio", "value" => "1:1"}
        ])

      assert {:error, :conflict, %WidgetDraft{revision: 1}} =
               Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, 0)
    end

    test "refuses versions that break saved playlist items and notifies devices", ctx do
      widget = published_widget(ctx)
      playlist = playlist_fixture(%{organization_id: ctx.organization.id, name: "Lobby"})

      {:ok, _} =
        Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 1000, %{
          "title" => "Hi"
        })

      {:ok, draft} = Authoring.get_draft(ctx.organization.id, widget.id)

      {:ok, %{draft: draft}} =
        ops(ctx, widget, draft.revision, [
          %{
            "op" => "add",
            "path" => "/options_schema/count",
            "value" => %{"type" => "number", "required" => true}
          },
          # The sample options must match the options schema too.
          %{"op" => "add", "path" => "/fixtures/0/options/count", "value" => 1}
        ])

      assert {:error, {:incompatible, [%{playlist_id: playlist_id}]}} =
               Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, draft.revision)

      assert playlist_id == playlist.id
      refute Map.has_key?(Repo.get!(Widget, widget.id).options_schema, "count")

      channel =
        channel_fixture(%{
          organization_id: ctx.organization.id,
          timezone: "UTC",
          default_playlist_id: playlist.id
        })

      {:ok, registration} = device_registration_fixture()

      {:ok, {device, _token}} =
        Castmill.Devices.register_device(ctx.organization.id, registration.pincode, %{
          name: "Lobby"
        })

      {:ok, _} = Castmill.Devices.add_channel(device.id, channel.id)
      Phoenix.PubSub.subscribe(Castmill.PubSub, "devices:#{device.id}")

      {:ok, %{draft: draft}} =
        ops(ctx, widget, draft.revision, [
          %{"op" => "replace", "path" => "/options_schema/count/required", "value" => false}
        ])

      assert {:ok, %{version: 1}} =
               Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, draft.revision)

      assert_receive %{event: "playlist_updated", playlist_id: ^playlist_id}
    end
  end

  describe "update_details/4" do
    test "keeps the draft's description, so publishing doesn't undo it", ctx do
      %{widget: widget} = create(ctx, %{"description" => "Old"})
      Phoenix.PubSub.subscribe(Castmill.PubSub, Authoring.topic(widget.id))

      assert {:ok, %{description: "New", name: "Renamed"}} =
               Authoring.update_details(ctx.organization.id, ctx.user.id, widget.id, %{
                 "name" => "Renamed",
                 "description" => "New"
               })

      {:ok, draft} = Authoring.get_draft(ctx.organization.id, widget.id)
      assert draft.settings["description"] == "New" and draft.revision == 1
      assert_receive {:widget_draft, %{revision: 1, ops: [%{"path" => "/settings/description"}]}}

      {:ok, %{widget: published}} =
        Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, draft.revision)

      assert published.description == "New"

      # A rename alone doesn't write the draft.
      {:ok, _} =
        Authoring.update_details(ctx.organization.id, ctx.user.id, widget.id, %{"name" => "Again"})

      assert {:ok, %{revision: 1}} = Authoring.get_draft(ctx.organization.id, widget.id)
    end

    test "a rename keeps an unpublished description edit in the draft", ctx do
      %{widget: widget} = create(ctx, %{"description" => "Old"})

      {:ok, _} =
        ops(ctx, widget, 0, [
          %{"op" => "replace", "path" => "/settings/description", "value" => "Draft edit"}
        ])

      assert {:ok, %{name: "Renamed", description: "Old"}} =
               Authoring.update_details(ctx.organization.id, ctx.user.id, widget.id, %{
                 "name" => "Renamed"
               })

      assert {:ok, %{revision: 1, settings: %{"description" => "Draft edit"}}} =
               Authoring.get_draft(ctx.organization.id, widget.id)
    end

    test "a rename can't take another widget's name, whatever its case", ctx do
      %{widget: widget} = create(ctx)
      taken = widget_fixture(%{name: "Taken #{System.unique_integer([:positive])}"})

      assert {:error, %Ecto.Changeset{errors: [name: {"has already been taken", _}]}} =
               Authoring.update_details(ctx.organization.id, ctx.user.id, widget.id, %{
                 "name" => String.upcase(taken.name)
               })

      # Its own name in another case is free.
      assert {:ok, %{name: name}} =
               Authoring.update_details(ctx.organization.id, ctx.user.id, widget.id, %{
                 "name" => String.upcase(widget.name)
               })

      assert name == String.upcase(widget.name)
    end

    test "system and network widgets may share an organization widget's name", ctx do
      %{widget: widget} = create(ctx)
      template = %{"type" => "text", "opts" => %{"text" => "Hi"}}

      for {slug, scope} <- [
            {"system-copy", %{is_system: true}},
            {"network-copy", %{is_system: false, network_id: ctx.network.id}}
          ] do
        assert {:ok, %{name: name}} =
                 %Widget{}
                 |> Widget.changeset(%{
                   "name" => String.upcase(widget.name),
                   "slug" => "#{slug}-#{System.unique_integer([:positive])}",
                   "template" => template
                 })
                 |> Widget.scope_changeset(scope)
                 |> Repo.insert()

        assert name == String.upcase(widget.name)
      end
    end

    test "only the owner organization can update its widgets", ctx do
      %{widget: widget} = create(ctx)
      other = organization_fixture(%{network_id: ctx.network.id, name: "Other"})

      assert {:error, :not_found} =
               Authoring.update_details(other.id, ctx.user.id, widget.id, %{"name" => "Mine"})

      assert {:error, %Ecto.Changeset{}} =
               Authoring.update_details(ctx.organization.id, ctx.user.id, widget.id, %{
                 "name" => ""
               })
    end
  end

  describe "discard_draft/3" do
    test "resets the draft to the published version", ctx do
      widget = published_widget(ctx)
      {:ok, draft} = Authoring.get_draft(ctx.organization.id, widget.id)
      edit = [%{"op" => "replace", "path" => "/options_schema/title/default", "value" => "B"}]
      {:ok, _} = ops(ctx, widget, 0, edit)

      assert {:ok, %{draft: discarded}} =
               Authoring.discard_draft(ctx.organization.id, ctx.user.id, widget.id)

      assert discarded.revision == 2
      assert discarded.options_schema == widget.options_schema
      assert Ops.strip_ids(discarded.template) == widget.template

      # Every write based on an older revision now conflicts.
      assert {:error, :conflict, _} =
               ops(ctx, widget, draft.revision + 1, [
                 %{"op" => "add", "path" => "/settings/aspect_ratio", "value" => "1:1"}
               ])
    end

    test "restores the published source with its asset placeholders and node ids", ctx do
      Castmill.PublicStorage.Fake.install()
      %{widget: widget} = create(ctx)
      put_logo = &put_png(ctx, widget, "logo", &1)

      {:ok, %{draft: draft}} = put_logo.("v1")

      {:ok, %{draft: draft}} =
        ops(ctx, widget, draft.revision, [
          %{
            "op" => "add",
            "path" => "/template/components/-",
            "value" => %{"type" => "image", "opts" => %{"url" => "{{asset:images.logo}}"}}
          }
        ])

      {:ok, %{widget: published}} =
        Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, draft.revision)

      v1 = draft.assets["images"]["logo"]["url"]
      assert Jason.encode!(published.template) =~ v1

      {:ok, %{draft: draft}} =
        ops(ctx, widget, draft.revision, [
          %{"op" => "replace", "path" => "/settings/aspect_ratio", "value" => "1:1"}
        ])

      {:ok, %{draft: discarded}} =
        Authoring.discard_draft(ctx.organization.id, ctx.user.id, widget.id)

      assert discarded.revision == draft.revision + 1
      assert discarded.assets == draft.assets
      assert Jason.encode!(discarded.template) =~ "{{asset:images.logo}}"
      refute Jason.encode!(discarded.template) =~ v1

      # Every node has an id again, so node addresses work.
      assert Enum.all?(ids(discarded.template), &is_binary/1)

      assert {:ok, _} =
               ops(ctx, widget, discarded.revision, [
                 %{
                   "op" => "add",
                   "path" => "node:#{discarded.template["$id"]}/style",
                   "value" => %{"color" => "red"}
                 }
               ])

      # Replacing the asset changes what the next version shows.
      {:ok, %{draft: draft}} = put_logo.("v2")
      v2 = draft.assets["images"]["logo"]["url"]

      {:ok, %{widget: published}} =
        Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, draft.revision)

      assert Jason.encode!(published.template) =~ v2
      refute Jason.encode!(published.template) =~ v1
    end

    test "never-published widgets have nothing to reset to", ctx do
      %{widget: widget} = create(ctx)

      assert {:error, :not_published} =
               Authoring.discard_draft(ctx.organization.id, ctx.user.id, widget.id)

      assert {:error, :not_found} =
               Authoring.discard_draft(ctx.organization.id, ctx.user.id, widget_fixture().id)
    end
  end

  describe "clone/4" do
    test "refuses a source over the node budget of ops", ctx do
      source = widget_fixture()
      nodes = List.duplicate(%{"type" => "group", "components" => []}, 14_000)
      # Older than the template size limit widget rows now keep.
      Repo.update_all(Ecto.Query.where(Widget, id: ^source.id),
        set: [template: %{"type" => "group", "components" => nodes}]
      )

      name = "Big clone #{System.unique_integer([:positive])}"

      assert {:error, {:invalid_document, "the template would exceed " <> _}} =
               Authoring.clone(ctx.organization.id, ctx.user.id, source.id, name)

      refute Repo.get_by(Widget, name: name)
    end

    test "clones an available system widget into an unpublished organization widget", ctx do
      source =
        widget_fixture(%{
          name: "Clock #{System.unique_integer([:positive])}",
          meta: %{"note" => "x"},
          translations: %{
            "es" => %{"name" => "Reloj", "options" => %{"title" => %{"label" => "Título"}}},
            "sv" => %{"name" => "Klocka"}
          }
        })

      assert {:ok, %{widget: clone, draft: draft, report: %{valid: true}}} =
               Authoring.clone(ctx.organization.id, ctx.user.id, source.id)

      assert clone.organization_id == ctx.organization.id
      assert clone.published == false
      assert clone.name == source.name <> " (2)"
      assert clone.slug != source.slug
      assert clone.meta == nil
      assert Ops.strip_ids(draft.template) == source.template
      # The clone's own name is not hidden behind the source's translations.
      assert draft.translations == %{
               "es" => %{"options" => %{"title" => %{"label" => "Título"}}},
               "sv" => %{}
             }

      {:ok, %{widget: named}} =
        Authoring.clone(ctx.organization.id, ctx.user.id, source.id, "Mine")

      assert named.name == "Mine"
    end

    test "clones the organization's draft of its own widget, sharing its assets", ctx do
      %{widget: widget, draft: draft} = create(ctx)
      Repo.update!(Ecto.Changeset.change(draft, asset_keys: ["widget-assets/x/1/a.png"]))

      {:ok, _} =
        ops(ctx, widget, 0, [
          %{"op" => "replace", "path" => "/options_schema/title/default", "value" => "Edited"}
        ])

      assert {:ok, %{draft: cloned}} =
               Authoring.clone(ctx.organization.id, ctx.user.id, widget.id)

      assert cloned.options_schema["title"]["default"] == "Edited"
      assert cloned.asset_keys == ["widget-assets/x/1/a.png"]
    end

    test "shortens a full-length name to fit the uniqueness suffix", ctx do
      # 255 codepoints; the two-codepoint grapheme straddles the cut and is dropped whole.
      base = String.pad_trailing("#{System.unique_integer([:positive])}", 250, "a")
      source = widget_fixture(%{name: base <> "é" <> "bcd"})

      assert {:ok, %{widget: clone}} =
               Authoring.clone(ctx.organization.id, ctx.user.id, source.id)

      assert clone.name == base <> " (2)"

      assert {:ok, %{widget: again}} =
               Authoring.clone(ctx.organization.id, ctx.user.id, source.id)

      assert again.name == base <> " (3)"

      # A clone of the shortened clone keeps numbering its base.
      assert {:ok, %{widget: third}} =
               Authoring.clone(ctx.organization.id, ctx.user.id, clone.id)

      assert third.name == base <> " (4)"
    end

    test "numbers a clone's clone from the base name, ignoring case", ctx do
      name = "Clock #{System.unique_integer([:positive])}"
      source = widget_fixture(%{name: name})
      widget_fixture(%{name: String.upcase(name) <> " (2)"})

      assert {:ok, %{widget: clone}} =
               Authoring.clone(ctx.organization.id, ctx.user.id, source.id)

      assert clone.name == name <> " (3)"

      assert {:ok, %{widget: again}} =
               Authoring.clone(ctx.organization.id, ctx.user.id, clone.id)

      assert again.name == name <> " (4)"

      assert {:ok, %{widget: lower}} =
               Authoring.clone(ctx.organization.id, ctx.user.id, source.id, String.downcase(name))

      assert lower.name == String.downcase(name) <> " (5)"
    end

    test "keeps a trailing number that belongs to the name", ctx do
      name = "Report #{System.unique_integer([:positive])} (2024)"
      source = widget_fixture(%{name: name})

      assert {:ok, %{widget: clone}} =
               Authoring.clone(ctx.organization.id, ctx.user.id, source.id)

      assert clone.name == name <> " (2)"
    end

    test "widgets that are not available can't be cloned", ctx do
      other = organization_fixture(%{network_id: ctx.network.id, name: "Other"})
      %{widget: widget} = create(ctx)
      assert {:error, :not_found} = Authoring.clone(other.id, ctx.user.id, widget.id)
    end
  end

  test "assets whose names differ only by an extension keep their own files", ctx do
    Castmill.PublicStorage.Fake.install()
    %{widget: widget} = create(ctx)
    {:ok, _} = put_png(ctx, widget, "logo", "a")
    {:ok, %{draft: draft}} = put_png(ctx, widget, "logo.png", "b")

    %{"logo" => logo, "logo.png" => logo_png} = draft.assets["images"]
    assert logo["path"] != logo_png["path"]

    {:ok, %{draft: draft}} =
      ops(ctx, widget, draft.revision, [
        %{
          "op" => "add",
          "path" => "/template/components/-",
          "value" => %{"type" => "image", "opts" => %{"url" => "{{asset:images.logo}}"}}
        },
        %{
          "op" => "add",
          "path" => "/template/components/-",
          "value" => %{"type" => "image", "opts" => %{"url" => "{{asset:images.logo.png}}"}}
        }
      ])

    {:ok, %{widget: published}} =
      Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, draft.revision)

    urls =
      for %{"type" => "image", "opts" => %{"url" => url}} <- published.template["components"],
          do: url

    assert Enum.take(urls, -2) == [logo["url"], logo_png["url"]]
  end

  test "assets a draft uses are not released", ctx do
    %{widget: widget, draft: draft} = create(ctx)
    key = "widget-assets/#{widget.slug}/0123456789abcdef/images/a.png"
    Repo.update!(Ecto.Changeset.change(draft, asset_keys: [key]))
    test = self()

    Packages.release_assets(widget.slug, [key],
      delete: fn key ->
        send(test, {:deleted, key})
        :ok
      end
    )

    refute_received {:deleted, ^key}

    Repo.delete_all(WidgetDraft)

    Packages.release_assets(widget.slug, [key],
      delete: fn key ->
        send(test, {:deleted, key})
        :ok
      end
    )

    assert_received {:deleted, ^key}
  end

  test "the outline tolerates malformed style bindings kept in a draft" do
    template = %{"$id" => "a", "type" => "text", "style" => %{"color" => %{"key" => %{}}}}

    assert %{"style" => "color:…"} = Authoring.outline(template)
  end

  test "the outline of a weather-size template stays compact" do
    weather =
      Path.expand("../../../../player/tests/fixtures/weather-template.json", __DIR__)
      |> File.read!()
      |> Jason.decode!()

    {template, _ids} = Ops.assign_ids(weather)

    # Agents get it by default, through the MCP result size cap (100 KB).
    assert byte_size(Jason.encode!(Authoring.outline(template))) < 80_000
  end
end

defmodule Castmill.Widgets.MessagesWidgetTest do
  use Castmill.DataCase

  import Castmill.MediasFixtures
  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.PlaylistsFixtures

  alias Castmill.{Resources, Widgets}
  alias Castmill.Repo.Migrations.AddMessagesWidget
  alias Castmill.Widgets.{Schema, TemplateBindings, TemplateLint}

  @migrations Path.expand("../../../priv/repo/migrations", __DIR__)
  @copy [%{"text" => "  السلام عليكم\n世界", "support" => "<b>Welcome!</b>"}]

  unless Code.ensure_loaded?(AddMessagesWidget) do
    Code.require_file("20261227090000_add_messages_widget.exs", @migrations)
  end

  setup do
    %{widget: Widgets.get_widget_by_slug("messages")}
  end

  test "migration is reversible and registers the frozen, compatible template", %{widget: widget} do
    assert widget.is_system and widget.published and not widget.restricted

    assert widget.template ==
             Path.join(@migrations, "data/20261227090000_messages_template.json")
             |> File.read!()
             |> Jason.decode!()

    assert TemplateBindings.validate(widget.template) == :ok
    findings = TemplateLint.check(widget)
    assert findings == [], Enum.map_join(findings, "\n", &TemplateLint.describe/1)

    assert Enum.map(widget.fonts, & &1["name"]) ==
             ~w(CastmillNewsSerif CastmillMessageBold CastmillMessageRegular)

    assert Enum.all?(widget.fonts, & &1["optional"])

    for path <- [widget.icon, widget.small_icon] ++ Enum.map(widget.fonts, & &1["url"]) do
      assert File.exists?(Path.join([:code.priv_dir(:castmill), "static", path]))
    end

    migrate(:backward, :down)
    refute Widgets.get_widget_by_slug("messages")
    migrate(:forward, :up)
    restored = Widgets.get_widget_by_slug("messages")
    assert restored.description == widget.description
    assert restored.fonts == widget.fonts
    assert restored.template == widget.template
    assert restored.options_schema == widget.options_schema
    assert restored.translations == widget.translations
  end

  test "rollback unlinks first, adjacent and last Messages items", %{widget: widget} do
    org = organization_fixture(%{network_id: network_fixture().id})
    playlist = playlist_fixture(%{organization_id: org.id})
    other = widget_fixture()

    add = fn prev, w ->
      options = if w == widget, do: %{"messages" => @copy}, else: %{}
      {:ok, item} = Resources.insert_item_into_playlist(playlist.id, prev, w.id, 0, 1000, options)
      item.id
    end

    first = add.(nil, widget)
    a = add.(first, other)
    middle = add.(a, widget)
    b = add.(add.(middle, widget), other)
    add.(b, widget)

    migrate(:backward, :down)

    assert [
             %{id: ^a, prev_item_id: nil, next_item_id: ^b},
             %{id: ^b, prev_item_id: ^a, next_item_id: nil}
           ] =
             Resources.get_playlist_items(playlist.id)

    assert Repo.aggregate(
             from(i in Castmill.Resources.PlaylistItem, where: i.playlist_id == ^playlist.id),
             :count
           ) == 2
  end

  test "an installed package keeps its slug and the system widget still owns its timing" do
    migrate(:backward, :down)
    network = network_fixture()
    custom = widget_fixture(%{slug: "messages", network_id: network.id, is_system: false})
    migrate(:forward, :up)
    assert Widgets.get_widget_by_slug("messages").id == custom.id

    system =
      Repo.get_by!(Castmill.Widgets.Widget,
        is_system: true,
        meta: %{"system_widget" => "messages"}
      )

    org = organization_fixture(%{network_id: network.id})
    playlist = playlist_fixture(%{organization_id: org.id})

    assert {:ok, item} =
             Resources.insert_item_into_playlist(playlist.id, nil, system.id, 0, 1, %{
               "messages" => @copy
             })

    assert item.duration == 10_000
    assert [resolved] = Resources.get_playlist(playlist.id).items
    assert resolved.widget.scope == "system"
  end

  defp migrate(direction, op) do
    Ecto.Migration.Runner.run(
      Repo,
      Repo.config(),
      20_261_227_090_000,
      AddMessagesWidget,
      direction,
      op,
      op,
      log: false
    )
  end

  test "new messages use editorial layout and subtle overlays without overriding explicit choices",
       %{widget: widget} do
    schema = widget.options_schema
    assert {:ok, plain} = Schema.validate_data(schema, %{"messages" => @copy})
    refute Map.has_key?(plain, "overlay")
    assert plain["layout"] == "editorial"
    refute Map.has_key?(plain, "photo_motion")

    for kind <- ~w(image video) do
      options = %{"messages" => @copy, "background" => kind, kind => 123}
      assert {:ok, %{"overlay" => "subtle"}} = Schema.validate_data(schema, options)

      for preset <- ~w(none subtle themed) do
        assert {:ok, %{"overlay" => ^preset}} =
                 Schema.validate_data(schema, Map.put(options, "overlay", preset))
      end

      explicit = %{"layout" => "centered", "photo_motion" => false, "overlay" => "themed"}

      options =
        Map.merge(explicit, %{"messages" => @copy, "background" => "image", "image" => 123})

      assert {:ok, validated} = Schema.validate_data(schema, options)
      assert Map.take(validated, Map.keys(explicit)) == explicit

      assert {:error, _} = Schema.validate_data(schema, Map.put(options, "overlay", "invalid"))
    end
  end

  test "translates every setting and choice in all dashboard languages", %{widget: widget} do
    assert widget.description == widget.translations["en"]["description"]
    assert widget.description =~ "announcements and messages"

    for locale <- ~w(en es sv de fr zh ar ko ja) do
      t = widget.translations[locale]
      assert t["name"] =~ ~r/\S/
      assert t["description"] =~ ~r/\S/

      for {key, field} <- widget.options_schema do
        option = t["options"][key]
        assert option["label"] =~ ~r/\S/
        assert option["description"] =~ ~r/\S/
        for value <- field["enum"] || [], do: assert(option["values"][value] =~ ~r/\S/)
      end
    end
  end

  test "validates ordered copy, durations and choices, preserving plain text", %{widget: widget} do
    schema = widget.options_schema
    assert {:ok, _} = Schema.validate_schema(schema, visible_when: true)

    assert {:ok, %{"messages" => @copy, "page_duration" => 10, "background" => "none"}} =
             Schema.validate_data(schema, %{"messages" => @copy})

    for count <- [1, 10], seconds <- [5, 60] do
      assert {:ok, _} =
               Schema.validate_data(schema, %{
                 "messages" => List.duplicate(%{"text" => "Hello"}, count),
                 "page_duration" => seconds
               })
    end

    for invalid <- [
          %{"messages" => []},
          %{"messages" => List.duplicate(hd(@copy), 11)},
          %{"messages" => ["Hello"]},
          %{"messages" => [%{}]},
          %{"messages" => [%{"text" => " \t\n "}]},
          %{"messages" => [%{"text" => "Hello", "support" => 2}]},
          %{"page_duration" => 4.99},
          %{"page_duration" => 61},
          %{"page_duration" => "10"},
          %{"background" => "video"},
          %{"background" => "image"},
          %{"background" => "audio"},
          %{"layout" => "poster"},
          %{"motion" => "slow"},
          %{"theme" => "dark"},
          %{"accent" => "invalid"},
          %{"photo_motion" => "false"}
        ] do
      assert {:error, _} =
               Schema.validate_data(schema, Map.merge(%{"messages" => @copy}, invalid))
    end
  end

  test "validates library media, removes inactive refs and expands only the active one", %{
    widget: widget
  } do
    network = network_fixture()
    org = organization_fixture(%{network_id: network.id})
    other = organization_fixture(%{network_id: network.id, name: "Other organization"})
    playlist = playlist_fixture(%{organization_id: org.id})
    image = media_fixture(%{organization_id: org.id, mimetype: "image/png"})
    video = media_fixture(%{organization_id: org.id})
    foreign = media_fixture(%{organization_id: other.id})
    options = %{"messages" => @copy, "background" => "video", "image" => image.id}

    for id <- [image.id, foreign.id, "bad", -1, 0, 1.5, "9999999999999999999999999"] do
      assert {:error, %Ecto.Changeset{}} =
               Resources.insert_item_into_playlist(
                 playlist.id,
                 nil,
                 widget.id,
                 0,
                 1,
                 Map.put(options, "video", id)
               )
    end

    assert Resources.get_playlist_items(playlist.id) == []

    assert {:ok, item} =
             Resources.insert_item_into_playlist(
               playlist.id,
               nil,
               widget.id,
               0,
               90_000,
               Map.put(options, "video", video.id)
             )

    assert item.duration == 10_000
    config = Widgets.get_widget_config(playlist.id, item.id)
    refute Castmill.Widgets.WidgetConfig.changeset(config, %{options: nil}).valid?
    refute Map.has_key?(Widgets.get_widget_config(playlist.id, item.id).options, "image")
    assert [resolved] = Resources.get_playlist(playlist.id).items
    assert resolved.config.options["video"].id == video.id

    assert {:error, _} =
             Widgets.update_widget_config(
               playlist.id,
               item.id,
               Map.put(options, "video", foreign.id),
               nil
             )

    assert {:ok, _} =
             Widgets.update_widget_config(
               playlist.id,
               item.id,
               %{options | "background" => "image"},
               nil
             )

    assert [resolved] = Resources.get_playlist(playlist.id).items
    assert resolved.config.options["image"].id == image.id
    assert resolved.config.options["photo_motion"] == true
    refute resolved.config.options["video"]
  end
end

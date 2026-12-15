defmodule Castmill.Widgets.RssNewsWidgetTest do
  @moduledoc """
  The system RSS News widget, as the RedesignRssNewsWidget migration leaves
  it: the editorial template (rendered by packages/player/tests/rss-news.spec.ts),
  which must pass Castmill.Widgets.TemplateLint (Chrome 38 players) with no
  findings, template-only options that accept items saved before the
  redesign, and the unchanged RSS integration.
  """
  use Castmill.DataCase

  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.PlaylistsFixtures

  alias Castmill.{Resources, Widgets}
  alias Castmill.Repo.Migrations.RedesignRssNewsWidget
  alias Castmill.Widgets.Integrations
  alias Castmill.Widgets.Integrations.Fetchers.Rss
  alias Castmill.Widgets.{Schema, TemplateBindings, TemplateLint, Widget}

  unless Code.ensure_loaded?(RedesignRssNewsWidget) do
    Code.require_file(
      "../../../priv/repo/migrations/20261215090000_redesign_rss_news_widget.exs",
      __DIR__
    )
  end

  @locales ~w(en es sv de fr zh ar ko ja)
  @options ~w(feed_url max_items layout theme accent motion page_duration show_image)

  # The player renders this fixture in packages/player/tests/rss-news.spec.ts.
  @template_fixture Path.expand(
                      "../../../../player/tests/fixtures/rss-news-template.json",
                      __DIR__
                    )
  @previous Path.expand(
              "../../../priv/repo/migrations/data/20261215090000_rss_news_previous.json",
              __DIR__
            )

  setup do
    %{widget: Widgets.get_widget_by_slug("rss-news")}
  end

  defp run_migration(direction) do
    {dir, op} = if direction == :up, do: {:forward, :up}, else: {:backward, :down}

    Ecto.Migration.Runner.run(
      Repo,
      Repo.config(),
      20_261_215_090_000,
      RedesignRssNewsWidget,
      dir,
      op,
      op,
      log: false
    )
  end

  describe "options" do
    test "are a valid flat schema with a required feed URL", %{widget: widget} do
      schema = widget.options_schema
      assert {:ok, _} = Schema.validate_schema(schema, choices: true, visible_when: true)

      assert %{"type" => "url", "required" => true} = schema["feed_url"]
      assert %{"min" => 1, "max" => 100, "default" => 10} = schema["max_items"]
      assert schema["layout"]["enum"] == ~w(auto spotlight frontpage river poster ticker)
      assert schema["theme"]["enum"] == ~w(night poster brand)
      assert schema["motion"]["enum"] == ~w(full calm still)
      assert schema["accent"]["visible_when"] == %{"theme" => ["brand"]}
      # The previous widget's range: saved values stay valid.
      assert %{"min" => 3, "max" => 60, "default" => 12} = schema["page_duration"]

      for key <- @options -- ["feed_url"] do
        refute schema[key]["required"], "#{key} is required"
      end

      assert Enum.sort_by(Map.keys(schema), &schema[&1]["order"]) == @options
    end

    test "accept the options saved before the redesign", %{widget: widget} do
      old = %{
        "feed_url" => "https://example.com/feed.xml",
        "max_items" => 5,
        "page_size" => 3,
        "page_duration" => 3,
        "card_layout" => "row",
        "show_ticker" => true,
        "bg_color" => "#1a1a2e"
      }

      assert {:ok, options} = Schema.validate_data(widget.options_schema, old)
      assert options["page_duration"] == 3
      assert options["layout"] == "auto"
      assert options["theme"] == "night"
    end

    test "are labelled in every dashboard language", %{widget: widget} do
      for locale <- @locales, key <- Map.keys(widget.options_schema) do
        assert is_binary(get_in(widget.translations, [locale, "options", key, "label"])),
               "no #{locale} label for #{key}"
      end

      for locale <- @locales,
          {key, %{"enum" => values}} <- widget.options_schema,
          value <- values do
        assert is_binary(get_in(widget.translations, [locale, "options", key, "values", value])),
               "no #{locale} label for #{key}=#{value}"
      end

      for locale <- @locales do
        t = widget.translations[locale]
        assert t["description"] =~ ~r/\S/
        # Earlier translations are kept, the removed options' labels go.
        assert is_binary(t["name"])
        assert is_binary(t["options"]["feed_url"]["label"])
        assert Enum.sort(Map.keys(t["options"])) == Enum.sort(@options)
      end

      for locale <- @locales -- ["en"] do
        refute widget.translations[locale]["options"]["layout"] ==
                 widget.translations["en"]["options"]["layout"],
               "#{locale} layout is not translated"
      end

      assert widget.translations["en"]["options"]["feed_url"]["label"] == "Feed URL"
      assert widget.translations["sv"]["name"] == "RSS-nyheter"
    end
  end

  describe "data schema" do
    test "is valid and accepts the fetcher's payload", %{widget: widget} do
      assert {:ok, _} = Schema.validate_schema(widget.data_schema)
      assert {:ok, _} = Schema.validate_data(widget.data_schema, fetcher_output())
    end

    test "has no imageCount default, which would pick the poster for older payloads",
         %{widget: widget} do
      assert widget.data_schema["imageCount"] == "number"
    end
  end

  describe "template" do
    test "is the one the player renders, with valid bindings", %{widget: widget} do
      assert widget.template == @template_fixture |> File.read!() |> Jason.decode!()
      assert TemplateBindings.validate(widget.template) == :ok
      assert widget.template["fontScale"] == true
    end

    test "binds only keys the fetcher emits", %{widget: widget} do
      data = fetcher_output()
      {data_keys, item_keys} = bound_keys(widget.template)

      for path <- data_keys, not String.starts_with?(path, "items[") do
        assert Map.has_key?(data, path |> String.split(".") |> hd()),
               "the fetcher does not emit data.#{path}"
      end

      [item | _] = data["items"]

      for key <- item_keys do
        assert Map.has_key?(item, key), "the fetcher's items have no #{key}"
      end
    end

    test "loads its fonts as optional", %{widget: widget} do
      assert [%{"name" => "CastmillNewsSerif"}, %{"name" => "CastmillWeatherNumerals"}] =
               widget.fonts

      for %{"optional" => true, "url" => url} <- widget.fonts do
        assert File.exists?(Path.join([:code.priv_dir(:castmill), "static", url])), url
      end

      assert length(for(%{"optional" => true} <- widget.fonts, do: true)) == 2
    end

    # Chrome 38 CSS, switch defaults, timeline-safe animations, autofit floors,
    # the 240 KB size cap and the optional fonts (see WIDGET-TEMPLATE-LINT.md).
    test "passes the template lint with no findings", %{widget: widget} do
      findings = TemplateLint.check(widget, data: fetcher_output())
      assert findings == [], Enum.map_join(findings, "\n", &TemplateLint.describe/1)
    end
  end

  test "keeps fetching its feed through the RSS integration", %{widget: widget} do
    assert [integration] = Integrations.list_integrations(widget_id: widget.id)

    assert %{
             name: "rss",
             integration_type: "pull",
             discriminator_type: "widget_option",
             discriminator_key: "feed_url",
             refresh_mode: "on_demand",
             pull_config: %{"fetcher_module" => "Castmill.Widgets.Integrations.Fetchers.Rss"}
           } = integration
  end

  test "can be added to a playlist with a feed URL, not without one", %{widget: widget} do
    network = network_fixture()
    organization = organization_fixture(%{network_id: network.id})
    playlist = playlist_fixture(%{organization_id: organization.id})

    assert {:error, _} =
             Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 10_000, %{
               "max_items" => 3
             })

    assert {:ok, item} =
             Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 10_000, %{
               "feed_url" => "https://example.com/feed.xml",
               "max_items" => 3,
               "layout" => "frontpage",
               "theme" => "brand",
               "accent" => "#FFD166",
               "motion" => "calm",
               "page_duration" => 20,
               "show_image" => false
             })

    assert [%{id: id}] = Resources.get_playlist_items(playlist.id)
    assert id == item.id
  end

  test "down restores the previous widget and up applies the redesign again", %{widget: widget} do
    previous = @previous |> File.read!() |> Jason.decode!()
    integrations = Integrations.list_integrations(widget_id: widget.id)

    run_migration(:down)
    down = Repo.get!(Widget, widget.id)

    assert down.template == previous["template"]
    assert down.options_schema == previous["options_schema"]
    assert down.data_schema == previous["data_schema"]
    assert down.description == previous["description"]
    assert down.translations == previous["translations"]
    assert down.fonts == []
    assert down.options_schema["page_size"]
    assert down.translations["en"]["description"] == "Display an RSS news feed."

    run_migration(:up)
    up = Repo.get!(Widget, widget.id)

    assert up.template == widget.template
    assert up.options_schema == widget.options_schema
    assert up.data_schema == widget.data_schema
    assert up.fonts == widget.fonts
    assert up.translations == widget.translations
    assert up.description == widget.description

    # The integration (discriminator, fetcher, refresh) is never touched.
    assert Integrations.list_integrations(widget_id: widget.id) == integrations

    # Running up twice is harmless.
    run_migration(:up)
    assert Repo.get!(Widget, widget.id).translations == widget.translations
  end

  test "does nothing without an RSS News widget", %{widget: widget} do
    Repo.update!(Ecto.Changeset.change(widget, slug: "rss-news-renamed"))

    run_migration(:down)
    run_migration(:up)

    unchanged = Repo.get!(Widget, widget.id)
    assert unchanged.template == widget.template
    assert unchanged.translations == widget.translations
  end

  # --- The fetcher's real output ------------------------------------------------

  @rss """
  <?xml version="1.0" encoding="UTF-8"?>
  <rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/">
    <channel>
      <title>Example News</title>
      <description>Latest headlines</description>
      <link>https://news.example.com/</link>
      <language>en</language>
      <item>
        <title>City council approves night trains</title>
        <link>https://news.example.com/1</link>
        <description>The trial runs for twelve months.</description>
        <category>Local</category>
        <pubDate>Tue, 15 Dec 2026 09:00:00 GMT</pubDate>
        <media:content url="https://news.example.com/1.jpg" medium="image"/>
      </item>
      <item>
        <title>Salmon return to the river</title>
        <link>https://news.example.com/2</link>
        <description>Volunteers counted four thousand fish.</description>
        <pubDate>Tue, 15 Dec 2026 08:00:00 GMT</pubDate>
      </item>
    </channel>
  </rss>
  """

  defp fetcher_output do
    {:ok, data} = Rss.parse(@rss, base_url: "https://news.example.com/feed.xml")
    data
  end

  # --- Template walkers -----------------------------------------------------------

  # Every "data.…" path and every "$.…" item key the template reads, from
  # bindings, `$styles` filters and `fmt` strings.
  defp bound_keys(template) do
    keys =
      template
      |> collect(fn
        {"key", key} when is_binary(key) ->
          [key]

        {"filter", filter} when is_map(filter) ->
          Map.keys(filter)

        {"fmt", fmt} when is_binary(fmt) ->
          Regex.scan(~r/\{([\w$.\[\]@]+)/, fmt, capture: :all_but_first) |> List.flatten()

        _ ->
          []
      end)
      |> Enum.uniq()

    data = for "data." <> path <- keys, do: path
    items = for "$." <> key <- keys, uniq: true, do: key |> String.split(~r/[.\[]/) |> hd()
    {data, items}
  end

  defp collect(map, fun) when is_map(map),
    do: Enum.flat_map(map, fn {_k, v} = pair -> fun.(pair) ++ collect(v, fun) end)

  defp collect(list, fun) when is_list(list), do: Enum.flat_map(list, &collect(&1, fun))
  defp collect(_other, _fun), do: []
end

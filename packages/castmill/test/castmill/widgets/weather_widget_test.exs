defmodule Castmill.Widgets.WeatherWidgetTest do
  @moduledoc """
  The system Weather widget ("Thermochrome"), as the RedesignWeatherWidget
  and WeatherDaylight migrations leave it: optional template-only options, data defaults that keep
  older payloads rendering, the generated template (rendered with those
  defaults by packages/player/tests/weather.spec.ts) and the lint rules that
  keep that template playable on Chrome 38 players.
  """
  use Castmill.DataCase

  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.PlaylistsFixtures

  alias Castmill.{Resources, Widgets}
  alias Castmill.Repo.Migrations.{RedesignWeatherWidget, WeatherDaylight}
  alias Castmill.Widgets.Integrations
  alias Castmill.Widgets.Integrations.Fetchers.OpenMeteo
  alias Castmill.Widgets.{Schema, TemplateBindings, Widget}

  unless Code.ensure_loaded?(RedesignWeatherWidget) do
    Code.require_file(
      "../../../priv/repo/migrations/20261210120000_redesign_weather_widget.exs",
      __DIR__
    )
  end

  unless Code.ensure_loaded?(WeatherDaylight) do
    Code.require_file(
      "../../../priv/repo/migrations/20261214090000_weather_daylight.exs",
      __DIR__
    )
  end

  @locales ~w(en es sv de fr zh ar ko ja)
  @new_options ~w(wind_unit theme accent content motion display_duration)

  @template_fixture Path.expand(
                      "../../../../player/tests/fixtures/weather-template.json",
                      __DIR__
                    )
  @defaults_fixture Path.expand(
                      "../../../../player/tests/fixtures/weather-defaults.json",
                      __DIR__
                    )
  @previous Path.expand(
              "../../../priv/repo/migrations/data/20261210120000_weather_previous.json",
              __DIR__
            )
  @redesign_template Path.expand(
                       "../../../priv/repo/migrations/data/20261210120000_weather_template.json",
                       __DIR__
                     )

  setup do
    %{widget: Widgets.get_widget_by_slug("weather")}
  end

  defp run_migration(direction, migration \\ RedesignWeatherWidget) do
    {dir, op} = if direction == :up, do: {:forward, :up}, else: {:backward, :down}

    version =
      if migration == WeatherDaylight, do: 20_261_214_090_000, else: 20_261_210_120_000

    Ecto.Migration.Runner.run(Repo, Repo.config(), version, migration, dir, op, op, log: false)
  end

  describe "options" do
    test "are a valid flat schema with optional template-only options", %{widget: widget} do
      schema = widget.options_schema
      assert {:ok, _} = Schema.validate_schema(schema, choices: true, visible_when: true)

      assert schema["wind_unit"]["enum"] == ~w(auto kmh mph ms kn)
      assert schema["theme"]["enum"] == ~w(poster night brand)
      assert schema["content"]["enum"] == ~w(full now)
      assert schema["motion"]["enum"] == ~w(full calm still)
      assert schema["accent"]["visible_when"] == %{"theme" => ["brand"]}
      assert %{"min" => 10, "max" => 600, "default" => 30} = schema["display_duration"]

      for key <- @new_options do
        refute schema[key]["required"], "#{key} is required"
      end

      assert Enum.sort_by(Map.keys(schema), &schema[&1]["order"]) ==
               ~w(location fahrenheit) ++ @new_options
    end

    test "accept the options saved before the redesign", %{widget: widget} do
      old = %{"location" => %{"lat" => 59.3, "lng" => 18.1}, "fahrenheit" => true}
      assert {:ok, options} = Schema.validate_data(widget.options_schema, old)
      assert options["wind_unit"] == "auto"
      assert options["theme"] == "poster"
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
        # Earlier translations are kept.
        assert is_binary(t["name"])
        assert is_binary(t["options"]["location"]["label"])
      end

      for locale <- @locales -- ["en"] do
        refute widget.translations[locale]["options"]["theme"] ==
                 widget.translations["en"]["options"]["theme"],
               "#{locale} theme is not translated"
      end

      assert widget.translations["en"]["options"]["wind_unit"]["values"]["auto"] == "Automatic"
      assert widget.translations["en"]["options"]["fahrenheit"]["description"] =~ "mph"
      assert widget.translations["en"]["options"]["fahrenheit"]["label"] == "Use Fahrenheit"
      assert widget.translations["sv"]["name"] == "Väder"
    end
  end

  describe "data schema" do
    test "is valid and never defaults v", %{widget: widget} do
      schema = widget.data_schema
      assert {:ok, _} = Schema.validate_schema(schema)

      # A default would be merged under old payloads and open the story.
      refute Map.has_key?(schema["v"], "default")
      # Defaults would hide the older keys the template falls back to.
      refute Map.has_key?(schema["temp_number"], "default")
      refute Map.has_key?(schema["condition_detail"], "default")

      for key <- ~w(hours week wind_arrow_deg wind_caption sun_up sun_caption) do
        refute Map.has_key?(schema[key], "default"), key
      end

      assert schema["band"]["default"] == "mild"
      assert schema["attribution"]["default"] == "Open-Meteo"
      assert schema["temperature"]["default"] == "—"
    end

    test "defaults are the data the player renders without weather", %{widget: widget} do
      # Resources merges these under every payload; with no data they must
      # render the neutral scene, never a real condition.
      defaults =
        for {key, %{"default" => value}} <- widget.data_schema, into: %{}, do: {key, value}

      assert defaults == @defaults_fixture |> File.read!() |> Jason.decode!()
      refute Map.has_key?(defaults, "condition_key")
      refute Map.has_key?(defaults, "weather_code")
    end

    test "accepts the fetcher's payload", %{widget: widget} do
      assert {:ok, _} = Schema.validate_data(widget.data_schema, fetcher_output())
    end
  end

  describe "template" do
    test "is the one the player renders, with valid bindings", %{widget: widget} do
      assert widget.template == @template_fixture |> File.read!() |> Jason.decode!()
      assert TemplateBindings.validate(widget.template) == :ok
      assert widget.template["fontScale"] == true
      assert widget.template["style"]["font-size"] == "1em"
      # Above the spec's 120 KB estimate (three story layouts, two motion
      # branches per glyph layer); this guard keeps it from growing further.
      # (Check with Jason's encoding: the frozen file is the generator's.)
      assert byte_size(Jason.encode!(widget.template)) < 240_000
    end

    test "binds only keys the fetcher emits", %{widget: widget} do
      data = fetcher_output()
      {data_keys, item_keys} = bound_keys(widget.template)

      for path <- data_keys do
        assert resolve(data, path) != nil, "the fetcher does not emit data.#{path}"
      end

      [hour | _] = data["hours"]
      [day | _] = data["week"]

      for key <- item_keys do
        assert Map.has_key?(hour, key) or Map.has_key?(day, key),
               "no hours[] or week[] item has #{key}"
      end
    end

    test "loads its numeral font as optional", %{widget: widget} do
      assert [%{"name" => "CastmillWeatherNumerals", "optional" => true, "url" => url}] =
               widget.fonts

      assert File.exists?(Path.join([:code.priv_dir(:castmill), "static", url]))
    end

    test "every switch has a default", %{widget: widget} do
      assert switches_without_default(widget.template) == []
    end

    test "uses only CSS a Chrome 38 player supports", %{widget: widget} do
      assert css_findings(widget.template) == []
    end

    test "animates groups only, as the timeline rules require", %{widget: widget} do
      assert animation_findings(widget.template) == []
    end

    test "never shrinks text below its floor", %{widget: widget} do
      refute Jason.encode!(widget.template) =~ "minSize"
    end
  end

  test "keeps the open-meteo integration", %{widget: widget} do
    assert [integration] = Integrations.list_integrations(widget_id: widget.id)

    assert %{
             name: "open-meteo",
             integration_type: "pull",
             discriminator_type: "widget_option",
             pull_interval_seconds: 900,
             pull_config: %{
               "fetcher_module" => "Castmill.Widgets.Integrations.Fetchers.OpenMeteo"
             }
           } = integration
  end

  test "can be added to a playlist with the saved options of an older item", %{widget: widget} do
    network = network_fixture()
    organization = organization_fixture(%{network_id: network.id})
    playlist = playlist_fixture(%{organization_id: organization.id})

    assert {:ok, item} =
             Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 10_000, %{
               "location" => %{"lat" => 51.5, "lng" => -0.1, "address" => "London"},
               "fahrenheit" => false
             })

    assert [%{id: id}] = Resources.get_playlist_items(playlist.id)
    assert id == item.id

    assert {:ok, _} =
             Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 1, 30_000, %{
               "location" => %{"lat" => 51.5, "lng" => -0.1},
               "theme" => "brand",
               "accent" => "#1A237E",
               "content" => "now",
               "motion" => "calm",
               "wind_unit" => "kn",
               "display_duration" => 45
             })
  end

  test "has no fixed aspect ratio, so it fills portrait and wide screens", %{widget: widget} do
    Repo.update!(Ecto.Changeset.change(widget, aspect_ratio: "16:9"))

    run_migration(:up)

    assert Repo.get!(Widget, widget.id).aspect_ratio == nil
  end

  test "down restores the previous widget and up applies the redesign again", %{widget: widget} do
    previous = @previous |> File.read!() |> Jason.decode!()
    integrations = Integrations.list_integrations(widget_id: widget.id)

    run_migration(:down)
    down = Repo.get!(Widget, widget.id)

    assert down.template == previous["template"]
    assert down.template["style"]["font-size"] == "1.944em"
    assert down.template["fontScale"] == true
    assert down.options_schema == previous["options_schema"]
    assert down.data_schema == previous["data_schema"]
    assert down.description == previous["description"]
    assert down.fonts == []

    for locale <- @locales do
      options = down.translations[locale]["options"]
      assert Map.keys(options) |> Enum.sort() == ~w(fahrenheit location)

      refute options["fahrenheit"]["description"] ==
               widget.translations[locale]["options"]["fahrenheit"]["description"]
    end

    assert down.translations["en"]["description"] == "Display weather information."
    assert down.translations["en"]["name"] == "Weather"

    run_migration(:up)
    up = Repo.get!(Widget, widget.id)

    # The redesign's own template; WeatherDaylight replaces it.
    assert up.template == @redesign_template |> File.read!() |> Jason.decode!()
    run_migration(:up, WeatherDaylight)
    up = Repo.get!(Widget, widget.id)

    assert up.template == widget.template
    assert up.options_schema == widget.options_schema
    assert up.data_schema == widget.data_schema
    assert up.fonts == widget.fonts
    assert up.translations == widget.translations
    assert up.description == widget.description

    # The integration (discriminator, fetcher, auth) is never touched.
    assert Integrations.list_integrations(widget_id: widget.id) == integrations

    # Running up twice is harmless.
    run_migration(:up)
    assert Repo.get!(Widget, widget.id).translations == widget.translations
  end

  test "the daylight template comes and goes with WeatherDaylight", %{widget: widget} do
    redesign = @redesign_template |> File.read!() |> Jason.decode!()
    refute widget.template == redesign

    run_migration(:down, WeatherDaylight)
    down = Repo.get!(Widget, widget.id)
    assert down.template == redesign
    # Only the template changes.
    assert down.data_schema == widget.data_schema
    assert down.options_schema == widget.options_schema
    assert down.translations == widget.translations

    run_migration(:up, WeatherDaylight)
    assert Repo.get!(Widget, widget.id).template == widget.template
  end

  test "does nothing without a weather widget", %{widget: widget} do
    Repo.update!(Ecto.Changeset.change(widget, slug: "weather-renamed"))

    run_migration(:down, WeatherDaylight)
    run_migration(:down)
    run_migration(:up)
    run_migration(:up, WeatherDaylight)

    unchanged = Repo.get!(Widget, widget.id)
    assert unchanged.template == widget.template
    assert unchanged.translations == widget.translations
  end

  # --- The fetcher's real output ------------------------------------------------

  defp pad(n), do: n |> Integer.to_string() |> String.pad_leading(2, "0")

  defp fetcher_output do
    times = for day <- 10..16, hour <- 0..23, do: "2026-12-#{day}T#{pad(hour)}:00"
    days = for day <- 10..16, do: "2026-12-#{day}"

    response = %{
      "current" => %{
        "time" => "2026-12-10T14:15",
        "temperature_2m" => 18.4,
        "apparent_temperature" => 17.6,
        "relative_humidity_2m" => 72,
        "weather_code" => 61,
        "wind_speed_10m" => 11.2,
        "wind_direction_10m" => 225,
        "is_day" => 1
      },
      "current_units" => %{"temperature_2m" => "°C", "wind_speed_10m" => "km/h"},
      "hourly" => %{
        "time" => times,
        "temperature_2m" => for(i <- 0..167, do: 10.0 + rem(i, 24) * 0.5),
        "weather_code" => List.duplicate(61, 18) ++ List.duplicate(3, 150),
        "precipitation_probability" => List.duplicate(60, 168),
        "is_day" => for(i <- 0..167, do: if(rem(i, 24) in 8..15, do: 1, else: 0)),
        "uv_index" => List.duplicate(4.0, 168)
      },
      "daily" => %{
        "time" => days,
        "weather_code" => [61, 61, 1, 0, 2, 71, 95],
        "temperature_2m_max" => [21.5, 19.4, 22.2, 15.0, 12.0, 5.0, 26.0],
        "temperature_2m_min" => [10.0, 11.8, 13.1, 8.0, 3.0, -2.0, 18.0],
        "sunrise" => Enum.map(days, &"#{&1}T08:00"),
        "sunset" => Enum.map(days, &"#{&1}T16:00"),
        "precipitation_probability_max" => [80, 80, 10, 0, 5, 60, 90]
      },
      "daily_units" => %{"temperature_2m_max" => "°C"},
      "utc_offset_seconds" => 0
    }

    {:ok, data} = OpenMeteo.transform(response, %{"address" => "London"}, %{})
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
    items = for "$." <> key <- keys, do: key
    {data, items}
  end

  defp resolve(data, path) do
    path
    |> String.split(".")
    |> Enum.flat_map(fn part ->
      case Regex.run(~r/^(\w+)\[(\d+)\]$/, part) do
        [_, key, index] -> [key, String.to_integer(index)]
        nil -> [part]
      end
    end)
    |> Enum.reduce(data, fn
      _step, nil -> nil
      index, list when is_integer(index) and is_list(list) -> Enum.at(list, index)
      key, map when is_map(map) -> Map.get(map, key)
      _step, _ -> nil
    end)
  end

  # Applies fun to every {key, value} pair of every map, depth first.
  defp collect(map, fun) when is_map(map),
    do: Enum.flat_map(map, fn {_k, v} = pair -> fun.(pair) ++ collect(v, fun) end)

  defp collect(list, fun) when is_list(list), do: Enum.flat_map(list, &collect(&1, fun))
  defp collect(_other, _fun), do: []

  defp switches_without_default(template) do
    collect(template, fn
      {"switch", %{"cases" => cases} = switch} when is_map(cases) ->
        if Map.has_key?(cases, "default"), do: [], else: [switch["key"]]

      {"switch", other} ->
        [other]

      _ ->
        []
    end)
  end

  defp nodes(%{} = node) do
    children = Map.get(node, "components", []) ++ List.wrap(node["component"])
    [node | Enum.flat_map(children, &nodes/1)]
  end

  @forbidden_props ~w(gap row-gap column-gap aspect-ratio inset backdrop-filter mix-blend-mode
                      filter clip-path mask animation grid-template-columns grid-template-rows
                      grid-area)
  @forbidden_values [
    {~r/\bgrid\b/, "grid"},
    {~r/var\(/, "var()"},
    {~r/\b(clamp|min|max)\(/, "clamp/min/max"},
    {~r/conic-gradient/, "conic-gradient"},
    {~r/#[0-9a-fA-F]{8}\b|#[0-9a-fA-F]{4}\b/, "#rrggbbaa"},
    {~r/\bsticky\b/, "sticky"},
    {~r/\d(px|rem|vw|vh|vmin|vmax)\b/, "px/rem/viewport unit"}
  ]

  defp strings(value) when is_binary(value), do: [value]
  defp strings(value) when is_map(value), do: value |> Map.values() |> Enum.flat_map(&strings/1)
  defp strings(value) when is_list(value), do: Enum.flat_map(value, &strings/1)
  defp strings(_value), do: []

  defp css_findings(template) do
    for node <- nodes(template),
        style <- [node["style"] | Enum.map(node["$styles"] || [], & &1["style"])],
        {prop, value} <- style || %{},
        finding <- css_finding(prop, value) do
      "#{node["name"] || node["type"]}: #{finding}"
    end
  end

  defp css_finding(prop, value) do
    prop_findings = if prop in @forbidden_props, do: [prop], else: []

    value_findings =
      for s <- strings(value),
          # Inline images are base64, not CSS.
          s = Regex.replace(~r/url\([^)]*\)/, s, "url()"),
          {regex, name} <- @forbidden_values,
          Regex.match?(regex, s),
          do: "#{prop}: #{name}"

    prop_findings ++ value_findings
  end

  # Groups that may play a one-shot entrance (they are never mounted late).
  @one_shot_groups ~w(slab pop hero-location hero-roll hero-unit hero-condition hero-sentence
                      hero-hilo colophon)

  defp animation_findings(template), do: animation_findings(template, false)

  defp animation_findings(node, conditioned) do
    name = node["name"] || node["type"]
    conditioned = conditioned or Map.has_key?(node, "when") or Map.has_key?(node, "filter")
    animations = node["animations"] || []

    own =
      Enum.flat_map(animations, fn a ->
        repeat = get_in(a, ["init", "repeat"])

        [
          node["type"] == "text" && "#{name}: animated text",
          Map.has_key?(a, "start") && "#{name}: start",
          a["coast"] != true && "#{name}: no coast",
          get_in(a, ["init", "repeatDelay"]) && "#{name}: repeatDelay",
          (!repeat and name not in @one_shot_groups) && "#{name}: one-shot on #{name}",
          (!repeat and conditioned) && "#{name}: one-shot under when/filter",
          repeat && !a["decorative"] && abs(loop_seconds(a["keyframes"]) - 30) > 1.0e-6 &&
            "#{name}: loop of #{loop_seconds(a["keyframes"])} s"
        ]
      end) ++
        [
          animations != [] && Jason.encode!(node["style"] || %{}) =~ "data:image" &&
            "#{name}: data URI on an animated group",
          animations != [] && Map.has_key?(node["style"] || %{}, "transform") &&
            "#{name}: animated group with a transform style"
        ]

    children = Map.get(node, "components", []) ++ List.wrap(node["component"])
    Enum.filter(own, & &1) ++ Enum.flat_map(children, &animation_findings(&1, conditioned))
  end

  defp loop_seconds(keyframes) do
    Enum.reduce(keyframes, 0, fn frame, sum ->
      {kind, v} = Enum.find(frame, fn {k, _} -> k in ~w(to from set) end)
      duration = if kind == "set", do: 0, else: v["duration"] || 0
      sum + (v["delay"] || 0) + duration
    end)
  end
end

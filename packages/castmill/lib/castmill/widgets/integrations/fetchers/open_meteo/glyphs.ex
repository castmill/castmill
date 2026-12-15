defmodule Castmill.Widgets.Integrations.Fetchers.OpenMeteo.Glyphs do
  @moduledoc """
  Mini weather glyphs for the weather widget's hours and week strips.

  The SVG sources live in `priv/static/widgets/weather/art/mini/` and are read at
  compile time. Each glyph is authored with the ink placeholder `#FFFFFF`; the
  `deep` variant (for light temperature grounds) swaps it (and the cream moon
  `#F3F0E0`) for `#0B1B3A`, and translucent ink for a solid slate `#5A6C93`. Glyphs
  are emitted as base64 `data:` URIs so the cached payload works offline.
  """

  @dir Path.expand("../../../../../../priv/static/widgets/weather/art/mini", __DIR__)
  @names ~w(clear-day clear-night partly-day partly-night dawn dusk cloudy fog drizzle rain sleet snow storm unknown)

  for name <- @names do
    @external_resource Path.join(@dir, name <> ".svg")
  end

  # Translucent ink (the back cloud) over a light ground turns olive in navy,
  # so the deep variant draws it in a solid cool slate; other ink is navy.
  # The template generator applies the same rule to the hero art. The cream
  # moon (#F3F0E0) vanishes on the light grounds too, so it turns navy.
  deep = fn svg ->
    svg
    |> String.replace(~r/#FFFFFF" fill-opacity="\.[67]"/, "#5A6C93\"")
    |> String.replace(["#FFFFFF", "#F3F0E0"], "#0B1B3A")
  end

  @uris Map.new(@names, fn name ->
          svg = File.read!(Path.join(@dir, name <> ".svg"))
          encode = &("data:image/svg+xml;base64," <> Base.encode64(&1))

          {name,
           %{
             "light" => encode.(svg),
             "deep" => encode.(deep.(svg))
           }}
        end)

  @doc "Names of all mini glyphs."
  def names, do: @names

  @doc """
  Returns the data URI for a WMO weather `code`, Open-Meteo `is_day` flag
  (`0` means night; anything else means day) and art variant (`"light"` or
  `"deep"`).
  """
  def uri(code, is_day, art), do: uri(name(code, is_day), art)

  @doc "Returns the data URI of a mini glyph by name and art variant."
  def uri(name, art) do
    variant = if art == "deep", do: "deep", else: "light"
    @uris |> Map.fetch!(name) |> Map.fetch!(variant)
  end

  @doc """
  Maps a WMO weather code to a mini glyph name, given the daylight `phase`:
  clear and mostly clear skies at "dawn" or "dusk" (around sunrise and
  sunset) show the sun on the horizon. Partly cloudy skies keep their cloud,
  like the template's main weather picture, which only uses the horizon sun
  for clear and mostly clear skies.
  """
  def name(code, _is_day, phase) when code in [0, 1] and phase in ["dawn", "dusk"],
    do: phase

  def name(code, is_day, _phase), do: name(code, is_day)

  @doc "Maps a WMO weather code to a mini glyph name."
  def name(0, 0), do: "clear-night"
  def name(0, _is_day), do: "clear-day"
  def name(code, 0) when code in [1, 2], do: "partly-night"
  def name(code, _is_day) when code in [1, 2], do: "partly-day"
  def name(3, _is_day), do: "cloudy"
  def name(code, _is_day) when code in [45, 48], do: "fog"
  def name(code, _is_day) when code in [56, 57, 66, 67, 77], do: "sleet"
  def name(code, _is_day) when code in 51..55, do: "drizzle"
  def name(code, _is_day) when code in 61..65 or code in 80..82, do: "rain"
  def name(code, _is_day) when code in 71..75 or code in 85..86, do: "snow"
  def name(code, _is_day) when code in 95..99, do: "storm"
  def name(_code, _is_day), do: "unknown"
end

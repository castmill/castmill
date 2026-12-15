defmodule Castmill.Widgets.Integrations.Fetchers.OpenMeteoTest do
  use ExUnit.Case, async: true

  alias Castmill.Widgets.Integrations.Fetchers.OpenMeteo
  alias Castmill.Widgets.Integrations.Fetchers.OpenMeteo.Glyphs

  test "rejects a missing or invalid location" do
    assert {:error, :invalid_location, %{}} = OpenMeteo.fetch(%{}, %{})

    assert {:error, :invalid_location, %{}} =
             OpenMeteo.fetch(%{}, %{"location" => %{"lat" => "51.5", "lng" => -0.09}})
  end

  test "transforms Open-Meteo current conditions and forecast" do
    response = %{
      "current" => %{
        "temperature_2m" => 18.4,
        "apparent_temperature" => 17.6,
        "relative_humidity_2m" => 72,
        "weather_code" => 3,
        "wind_speed_10m" => 11.2
      },
      "current_units" => %{
        "temperature_2m" => "°C",
        "wind_speed_10m" => "km/h"
      },
      "daily" => %{
        "time" => ["2026-08-03", "2026-08-04", "2026-08-05"],
        "weather_code" => [3, 61, 1],
        "temperature_2m_max" => [20.1, 19.4, 22.2],
        "temperature_2m_min" => [12.0, 11.8, 13.1]
      },
      "daily_units" => %{"temperature_2m_max" => "°C"}
    }

    assert {:ok, data} = OpenMeteo.transform(response, %{"address" => "London, United Kingdom"})

    assert data["location"] == "London, United Kingdom"
    assert data["display_locale"] == "en"
    assert data["temperature"] == "18°C"
    assert data["condition"] == "Overcast"
    assert data["condition_key"] == "overcast"
    assert data["weather_code"] == 3
    assert data["icon"] == "☁️"
    assert data["humidity"] == "Humidity 72%"
    assert data["wind"] == "Wind 11 km/h"
    assert data["forecast_title"] == "5-day forecast"

    assert data["forecast"] == [
             %{
               "date" => "2026-08-04",
               "day" => "Tue",
               "weather_code" => 61,
               "condition_key" => "rain",
               "icon" => "🌧️",
               "condition" => "Rain",
               "temperature" => "19°C / 12°C"
             },
             %{
               "date" => "2026-08-05",
               "day" => "Wed",
               "weather_code" => 1,
               "condition_key" => "mostly_clear",
               "icon" => "🌤️",
               "condition" => "Mostly clear",
               "temperature" => "22°C / 13°C"
             }
           ]
  end

  test "localizes display strings for an explicit display locale" do
    response = %{
      "current" => %{
        "temperature_2m" => 18.4,
        "apparent_temperature" => 17.6,
        "relative_humidity_2m" => 72,
        "weather_code" => 3,
        "wind_speed_10m" => 11.2
      },
      "current_units" => %{
        "temperature_2m" => "°C",
        "wind_speed_10m" => "km/h"
      },
      "daily" => %{
        "time" => ["2026-08-03", "2026-08-04"],
        "weather_code" => [3, 61],
        "temperature_2m_max" => [20.1, 19.4],
        "temperature_2m_min" => [12.0, 11.8]
      },
      "daily_units" => %{"temperature_2m_max" => "°C"}
    }

    assert {:ok, data} =
             OpenMeteo.transform(response, %{}, %{"display_locale" => "es-MX"})

    assert data["display_locale"] == "es"
    assert data["location"] == "Ubicación seleccionada"
    assert data["condition"] == "Cubierto"
    assert data["feels_like"] == "Sensación 18°C"
    assert data["humidity"] == "Humedad 72%"
    assert data["wind"] == "Viento 11 km/h"
    assert data["forecast_title"] == "Pronóstico de 5 días"
    assert [%{"day" => "mar", "condition" => "Lluvia"}] = data["forecast"]
  end

  test "builds Fahrenheit query params when configured" do
    fahrenheit_params =
      OpenMeteo.query_params(%{
        "location" => %{"lat" => 51.505, "lng" => -0.09},
        "fahrenheit" => true
      })

    celsius_params =
      OpenMeteo.query_params(%{
        "location" => %{"lat" => 51.505, "lng" => -0.09}
      })

    assert fahrenheit_params["temperature_unit"] == "fahrenheit"
    assert celsius_params["temperature_unit"] == "celsius"
  end

  test "extracts the optional commercial API key from credentials or options" do
    assert OpenMeteo.api_key(%{"apikey" => "secret"}) == "secret"
    assert OpenMeteo.api_key(%{apikey: "secret"}) == "secret"
    assert OpenMeteo.api_key(%{}, %{"apikey" => "from-options"}) == "from-options"

    # Blank or missing keys fall back to nil (free non-commercial tier).
    assert OpenMeteo.api_key(%{"apikey" => "  "}) == nil
    assert OpenMeteo.api_key(%{}) == nil
    assert OpenMeteo.api_key(%{}, %{}) == nil
  end

  test "rejects malformed API data" do
    assert {:error, :invalid_response} = OpenMeteo.transform(%{"current" => %{}}, %{})
  end

  # --- Thermochrome data contract (spec §5) ------------------------------------

  # Keys emitted before the Thermochrome redesign (they may still be nil).
  @legacy_keys ~w(display_locale location temperature temperature_value temperature_unit
                  feels_like feels_like_value condition condition_key weather_code icon
                  humidity humidity_value wind wind_value wind_unit forecast_title forecast
                  last_updated)

  # Seven days of hourly data starting 2026-12-10T00:00; "now" is 14:15, so the
  # current hour (i0) is index 14.
  defp hourly_times do
    for day <- 10..16, hour <- 0..23, do: "2026-12-#{day}T#{pad(hour)}:00"
  end

  defp pad(number), do: number |> Integer.to_string() |> String.pad_leading(2, "0")

  defp hourly(overrides \\ %{}) do
    Map.merge(
      %{
        "time" => hourly_times(),
        "temperature_2m" => for(i <- 0..167, do: 10.0 + rem(i, 24) * 0.5),
        "weather_code" => List.duplicate(3, 168),
        "precipitation_probability" => List.duplicate(10, 168),
        "is_day" => for(i <- 0..167, do: if(rem(i, 24) in 8..15, do: 1, else: 0)),
        "uv_index" => List.duplicate(1.0, 168)
      },
      overrides
    )
  end

  defp put_at(list, pairs),
    do: Enum.reduce(pairs, list, fn {index, value}, acc -> List.replace_at(acc, index, value) end)

  defp full_response(overrides \\ %{}) do
    days = for day <- 10..16, do: "2026-12-#{day}"

    base = %{
      "current" => %{
        "time" => "2026-12-10T14:15",
        "temperature_2m" => 18.4,
        "apparent_temperature" => 17.6,
        "relative_humidity_2m" => 72,
        "weather_code" => 3,
        "wind_speed_10m" => 11.2,
        "wind_direction_10m" => 225,
        "is_day" => 1
      },
      "current_units" => %{"temperature_2m" => "°C", "wind_speed_10m" => "km/h"},
      "hourly" => hourly(),
      "daily" => %{
        "time" => days,
        "weather_code" => [3, 61, 1, 0, 2, 71, 95],
        "temperature_2m_max" => [21.5, 19.4, 22.2, 15.0, 12.0, 5.0, 26.0],
        "temperature_2m_min" => [10.0, 11.8, 13.1, 8.0, 3.0, -2.0, 18.0],
        "sunrise" => Enum.map(days, &"#{&1}T08:00"),
        "sunset" => Enum.map(days, &"#{&1}T16:00"),
        "precipitation_probability_max" => [30, 80, 10, 0, 5, 60, 90]
      },
      "daily_units" => %{"temperature_2m_max" => "°C"},
      "utc_offset_seconds" => 0
    }

    Map.merge(base, overrides, fn
      key, left, right when key in ["current", "daily"] -> Map.merge(left, right)
      _key, _left, right -> right
    end)
  end

  defp transform!(response, options \\ %{}) do
    assert {:ok, data} = OpenMeteo.transform(response, %{"address" => "London"}, options)
    # New keys are emitted only when computable, never as nil.
    refute Enum.any?(data, fn {key, value} -> key not in @legacy_keys and is_nil(value) end)
    data
  end

  defp decode_glyph("data:image/svg+xml;base64," <> encoded), do: Base.decode64!(encoded)

  test "requests the Thermochrome variables in one call" do
    params = OpenMeteo.query_params(%{"location" => %{"lat" => 51.505, "lng" => -0.09}})

    assert params["forecast_days"] == 7
    assert params["wind_speed_unit"] == "kmh"
    assert params["timezone"] == "auto"

    assert params["current"] ==
             "temperature_2m,relative_humidity_2m,apparent_temperature,weather_code," <>
               "wind_speed_10m,is_day,wind_direction_10m"

    assert params["hourly"] ==
             "temperature_2m,weather_code,precipitation_probability,is_day,uv_index," <>
               "apparent_temperature"

    assert params["daily"] ==
             "weather_code,temperature_2m_max,temperature_2m_min,sunrise,sunset," <>
               "precipitation_probability_max"

    refute Map.has_key?(params, "forecast_hours")
  end

  test "emits the full Thermochrome payload" do
    data = transform!(full_response())

    # Existing keys keep their meaning.
    assert data["temperature"] == "18°C"
    assert data["wind"] == "Wind 11 km/h"
    assert length(data["forecast"]) == 5
    assert hd(data["forecast"])["temperature"] == "19°C / 12°C"

    assert data["v"] == 2
    assert data["is_day"] == 1
    assert data["band"] == "warm"
    assert data["art"] == "deep"
    assert data["phase"] == "day"
    assert data["intensity"] == 2
    assert data["freezing"] == 0
    assert data["hail"] == 0
    assert data["condition_detail"] == "Overcast"
    assert data["temp_number"] == "18"
    assert data["temp_digits"] == "18"
    assert data["temp_minus"] == 0
    assert data["feels"] == "18°"
    assert data["today_high"] == "22°"
    assert data["today_low"] == "10°"
    assert data["hilo"] == "H 22° · L 10°"
    assert data["headline"] == "Dry for the next 12 hours"
    assert data["headline_key"] == "dry_ahead"
    assert data["wind_arrow_deg"] == 45
    assert data["wind_caption"] == "Wind\nSW"
    assert data["rain_chance"] == "10%"
    assert data["rain_chance_value"] == 10
    assert data["sun_up"] == true
    assert data["sun_time"] == "16:00"
    assert data["sun_caption"] == "Sunset"
    assert data["sun_x_pct"] == 80.9
    assert data["sun_y_pct"] == 41.2
    assert data["observed_at"] == "2026-12-10T14:15"
    assert data["attribution"] == "Open-Meteo · Updated 14:15"

    assert data["labels"] == %{
             "now" => "Now",
             "next_hours" => "Next hours",
             "week" => "This week",
             "feels" => "Feels like",
             "rain" => "Rain",
             "today" => "Today",
             "wind" => "Wind",
             "sunrise" => "Sunrise",
             "sunset" => "Sunset",
             "uv" => "UV"
           }
  end

  test "slices hours from the current hour and normalises the stems" do
    data = transform!(full_response())

    assert Enum.map(data["hours"], & &1["label"]) ==
             ["Now", "17:00", "20:00", "23:00", "02:00", "05:00"]

    # "Now" is the observed temperature (18.4), like the hero numeral.
    assert Enum.map(data["hours"], & &1["temp"]) == ["18°", "19°", "20°", "22°", "11°", "13°"]
    # min 10, max 21.5 over the current value and i0..i0+15
    assert Enum.map(data["hours"], & &1["stem_pct"]) == [66, 67, 76, 85, 21, 30]
    assert Enum.map(data["hours"], & &1["pop"]) == List.duplicate(10, 6)
    assert Enum.map(data["hours"], & &1["is_now"]) == [true, false, false, false, false, false]

    [now | _] = data["hours"]
    assert now["glyph"] == Glyphs.uri(3, 1, "deep")
    # The night and brand themes are always dark: deep days carry the light one.
    assert now["glyph_light"] == Glyphs.uri(3, 1, "light")

    gaps =
      transform!(
        full_response(%{
          "hourly" =>
            hourly(%{"temperature_2m" => put_at(hourly()["temperature_2m"], [{17, nil}])})
        })
      )

    assert Enum.at(gaps["hours"], 1)["temp"] == "—"
    refute Map.has_key?(Enum.at(gaps["hours"], 1), "stem_pct")

    flat =
      transform!(
        full_response(%{
          "current" => %{"temperature_2m" => 4.0},
          "hourly" => hourly(%{"temperature_2m" => List.duplicate(4.0, 168)})
        })
      )

    assert Enum.map(flat["hours"], & &1["stem_pct"]) == List.duplicate(50, 6)
    assert Enum.map(flat["hours"], & &1["temp"]) == List.duplicate("4°", 6)
  end

  test "\"Now\" takes its glyph from the current observation, not the forecast hour" do
    # The 14:00 forecast says rain by day; at 14:15 it is clear and dark.
    hourly =
      hourly(%{
        "weather_code" => codes([{14, 61}]),
        "is_day" => List.duplicate(1, 168)
      })

    data =
      transform!(
        full_response(%{
          "current" => %{"weather_code" => 0, "is_day" => 0},
          "hourly" => hourly
        })
      )

    [now, next | _] = data["hours"]
    assert now["glyph"] == Glyphs.uri(0, 0, "light")
    assert next["glyph"] == Glyphs.uri(3, 1, "light")

    # Without current values the forecast hour is the fallback.
    fallback =
      transform!(
        full_response(%{
          "current" => %{"weather_code" => nil, "is_day" => nil},
          "hourly" => hourly
        })
      )

    assert hd(fallback["hours"])["glyph"] == Glyphs.uri(61, 1, fallback["art"])
  end

  test "omits hours when the current hour is not in the hourly series" do
    data = transform!(full_response(%{"current" => %{"time" => "2026-12-20T14:15"}}))

    refute Map.has_key?(data, "hours")
    refute Map.has_key?(data, "v")
    refute Map.has_key?(data, "headline")
    assert length(data["week"]) == 7
  end

  test "normalises the week over the global range" do
    data = transform!(full_response())
    [today, tomorrow | _] = week = data["week"]

    assert length(week) == 7
    assert today["day"] == "Today"
    assert today["is_today"] == true
    assert tomorrow["day"] == "Fri"
    assert tomorrow["is_today"] == false
    assert today["high"] == "22°"
    assert today["low"] == "10°"
    assert today["pop"] == "30%"
    assert today["band"] == "warm"
    # global min −2, max 26
    assert today["low_pct"] == 43
    assert today["span_pct"] == 41
    assert Enum.at(week, 5)["low_pct"] == 0
    assert Enum.at(week, 5)["low"] == "−2°"
    assert Enum.at(week, 5)["band"] == "cold"
    assert Enum.at(week, 6)["band"] == "hot"
    assert Enum.at(week, 6)["glyph"] == Glyphs.uri(95, 1, "deep")
    assert Enum.at(week, 6)["glyph_light"] == Glyphs.uri(95, 1, "light")

    assert Enum.all?(week, &(&1["low_pct"] + &1["span_pct"] <= 100 and &1["span_pct"] >= 4))

    flat =
      transform!(
        full_response(%{
          "daily" => %{
            "temperature_2m_max" => List.duplicate(5.0, 7),
            "temperature_2m_min" => List.duplicate(5.0, 7),
            "precipitation_probability_max" => nil
          }
        })
      )

    assert %{"low_pct" => 48, "span_pct" => 4} = hd(flat["week"])
    refute Map.has_key?(hd(flat["week"]), "pop")
  end

  test "computes temperature bands from Celsius" do
    for {celsius, band} <- [
          {-25, "frigid"},
          {-10, "frigid"},
          {-9.9, "freezing"},
          {0, "freezing"},
          {0.1, "cold"},
          {9.9, "cold"},
          {10, "mild"},
          {17.9, "mild"},
          {18, "warm"},
          {25.9, "warm"},
          {26, "hot"},
          {33.9, "hot"},
          {34, "scorching"},
          {41, "scorching"}
        ] do
      assert OpenMeteo.band(celsius) == band, "#{celsius} °C should be #{band}"
    end

    assert OpenMeteo.band(nil) == nil
  end

  test "converts Fahrenheit to Celsius for bands and uses mph and 12-hour times for English" do
    options = %{"fahrenheit" => true}

    fahrenheit = fn temperature ->
      full_response(%{
        "current" => %{"temperature_2m" => temperature},
        "current_units" => %{"temperature_2m" => "°F", "wind_speed_10m" => "km/h"}
      })
      |> transform!(options)
    end

    assert fahrenheit.(14.0)["band"] == "frigid"
    assert fahrenheit.(32.0)["band"] == "freezing"
    assert fahrenheit.(50.0)["band"] == "mild"
    assert fahrenheit.(64.4)["band"] == "warm"
    assert fahrenheit.(93.2)["band"] == "scorching"

    data = fahrenheit.(64.4)
    assert data["wind_labels"]["auto"] == "7 mph"
    assert data["sun_time"] == "4 PM"
    assert data["attribution"] == "Open-Meteo · Updated 2:15 PM"

    assert Enum.map(data["hours"], & &1["label"]) ==
             ["Now", "5 PM", "8 PM", "11 PM", "2 AM", "5 AM"]

    # 24-hour clock for other locales, even in Fahrenheit.
    german =
      full_response(%{"current_units" => %{"temperature_2m" => "°F"}})
      |> transform!(Map.put(options, "display_locale", "de"))

    assert german["sun_time"] == "16:00"
  end

  test "converts wind speeds for every unit" do
    data = transform!(full_response())

    assert data["wind_labels"] == %{
             "auto" => "11 km/h",
             "kmh" => "11 km/h",
             "mph" => "7 mph",
             "ms" => "3 m/s",
             "kn" => "6 kn"
           }

    north = transform!(full_response(%{"current" => %{"wind_direction_10m" => 350}}))
    assert north["wind_arrow_deg"] == 170
    assert north["wind_caption"] == "Wind\nN"

    no_wind =
      transform!(
        full_response(%{"current" => %{"wind_speed_10m" => nil, "wind_direction_10m" => nil}})
      )

    refute Map.has_key?(no_wind, "wind_labels")
    refute Map.has_key?(no_wind, "wind_caption")
    refute Map.has_key?(no_wind, "wind_arrow_deg")
  end

  test "picks the art variant from band and day/night" do
    art = fn temperature, is_day ->
      transform!(
        full_response(%{"current" => %{"temperature_2m" => temperature, "is_day" => is_day}})
      )["art"]
    end

    assert art.(20.0, 1) == "deep"
    assert art.(-5.0, 1) == "deep"
    assert art.(20.0, 0) == "light"
    assert art.(-5.0, 0) == "light"
    assert art.(14.0, 1) == "light"
    assert art.(30.0, 1) == "light"
  end

  test "derives the phase from sunrise, sunset and is_day" do
    phase = fn time, is_day ->
      transform!(full_response(%{"current" => %{"time" => time, "is_day" => is_day}}))["phase"]
    end

    # Dawn and dusk last 30 minutes either side of sunrise (08:00) and sunset
    # (16:00).
    assert phase.("2026-12-10T07:30", 0) == "dawn"
    assert phase.("2026-12-10T08:15", 1) == "dawn"
    assert phase.("2026-12-10T08:30", 1) == "day"
    assert phase.("2026-12-10T15:30", 1) == "dusk"
    assert phase.("2026-12-10T16:15", 0) == "dusk"
    assert phase.("2026-12-10T16:30", 0) == "night"
    assert phase.("2026-12-10T07:15", 0) == "night"
    assert phase.("2026-12-10T12:00", 1) == "day"
    assert phase.("2026-12-10T22:00", 0) == "night"
    # Tomorrow's sunrise after midnight.
    assert phase.("2026-12-11T07:45", 0) == "dawn"
  end

  # Stockholm on 2026-12-14: sunrise 08:35, sunset 14:48 (UTC+1); tomorrow
  # 08:36 and 14:48. The 15-minute observation is the 08:30 slot, still night.
  defp stockholm_response(current \\ %{}, extra \\ %{}) do
    times = for day <- 14..20, hour <- 0..23, do: "2026-12-#{day}T#{pad(hour)}:00"
    days = for day <- 14..20, do: "2026-12-#{day}"

    full_response(
      Map.merge(
        %{
          "current" =>
            Map.merge(
              %{
                "time" => "2026-12-14T08:30",
                "temperature_2m" => -3.2,
                "apparent_temperature" => -7.4,
                "weather_code" => 0,
                "is_day" => 0
              },
              current
            ),
          "hourly" =>
            hourly(%{
              "time" => times,
              "temperature_2m" => List.duplicate(-3.0, 168),
              "weather_code" => List.duplicate(0, 168),
              "is_day" => for(i <- 0..167, do: if(rem(i, 24) in 9..14, do: 1, else: 0))
            }),
          "daily" => %{
            "time" => days,
            "temperature_2m_max" => List.duplicate(-1.0, 7),
            "temperature_2m_min" => List.duplicate(-6.0, 7),
            "sunrise" => ["2026-12-14T08:35" | Enum.map(Enum.drop(days, 1), &"#{&1}T08:36")],
            "sunset" => Enum.map(days, &"#{&1}T14:48")
          },
          "timezone" => "Europe/Stockholm",
          "utc_offset_seconds" => 3600
        },
        extra
      )
    )
  end

  defp utc_ms(iso),
    do: iso |> DateTime.from_iso8601() |> elem(1) |> DateTime.to_unix(:millisecond)

  test "schedules the daylight changes after the observation in $at" do
    data = transform!(stockholm_response())

    # The 08:30 observation: night by Open-Meteo, but already dawn.
    assert data["is_day"] == 0
    assert data["phase"] == "dawn"
    assert data["art"] == "light"
    assert hd(data["hours"])["glyph"] == Glyphs.uri("dawn", "light")

    entries = data["$at"]
    froms = Enum.map(entries, & &1["from"])
    assert froms == Enum.sort(froms)

    # Sunrise at 08:35 local is 07:35 UTC: day, deep art on the freezing
    # ground, the sun on the arc and the sunset caption.
    [sunrise | _] = entries
    assert sunrise["from"] == utc_ms("2026-12-14T07:35:00Z")
    set = sunrise["set"]
    assert set["is_day"] == 1
    refute Map.has_key?(set, "phase")
    assert set["art"] == "deep"
    assert set["sun_up"] == true
    assert set["sun_caption"] == "Sunset"
    assert set["sun_time"] == "14:48"
    assert set["sun_x_pct"] == 10.0
    assert set["hours[0].glyph"] == Glyphs.uri("dawn", "deep")
    assert set["hours[0].glyph_light"] == Glyphs.uri("dawn", "light")
    # Light art now, deep later: the other glyphs switch to the variants the
    # payload carries.
    assert set["hours[1].glyph"] == %{"key" => "data.hours[1].glyph_deep"}
    assert set["hours[1].glyph_light"] == %{"key" => "data.hours[1].glyph"}
    assert set["week[0].glyph"] == %{"key" => "data.week[0].glyph_deep"}
    refute Map.has_key?(set, "hours[0].glyph_deep")
    assert Enum.at(data["hours"], 1)["glyph_deep"] =~ "data:image/svg+xml"

    by_time = Map.new(entries, &{&1["from"], &1["set"]})

    # Dawn ends 30 minutes after sunrise.
    day = by_time[utc_ms("2026-12-14T08:05:00Z")]
    assert day["phase"] == "day"
    assert day["hours[0].glyph"] == Glyphs.uri("clear-day", "deep")

    # Dusk from 14:18, night from 14:48 (no sun on the arc, next sunrise) and
    # the end of dusk at 15:18.
    assert by_time[utc_ms("2026-12-14T13:18:00Z")]["phase"] == "dusk"
    sunset = by_time[utc_ms("2026-12-14T13:48:00Z")]
    # (Entries apply over the payload: night values like it are left out.)
    assert sunset["phase"] == "dusk"
    refute Map.has_key?(sunset, "is_day")
    refute Map.has_key?(sunset, "sun_caption")
    assert sunset["sun_time"] == "08:36"
    assert by_time[utc_ms("2026-12-14T14:18:00Z")]["phase"] == "night"

    assert by_time[utc_ms("2026-12-14T14:18:00Z")]["hours[0].glyph"] ==
             Glyphs.uri("clear-night", "light")

    # Tomorrow's dawn is within the 24-hour horizon, its sunrise is not. At
    # dawn the payload applies again, but with tomorrow's sunrise.
    assert by_time[utc_ms("2026-12-15T07:06:00Z")] == %{"sun_time" => "08:36"}
    assert List.last(froms) == utc_ms("2026-12-15T07:06:00Z")
  end

  test "places $at in time with the zone's DST rules, else the UTC offset" do
    # New York switches to summer time on 2027-03-14 at 02:00.
    days = for day <- 13..19, do: "2027-03-#{day}"
    times = for day <- 13..19, hour <- 0..23, do: "2027-03-#{day}T#{pad(hour)}:00"

    response = fn zone ->
      full_response(%{
        "current" => %{"time" => "2027-03-13T22:15", "is_day" => 0},
        "hourly" => hourly(%{"time" => times}),
        "daily" => %{
          "time" => days,
          "sunrise" => Enum.map(days, &"#{&1}T07:10"),
          "sunset" => Enum.map(days, &"#{&1}T19:05")
        },
        "timezone" => zone,
        "utc_offset_seconds" => -18_000
      })
    end

    sunrise = fn data ->
      Enum.find(data["$at"], &(&1["set"]["is_day"] == 1))["from"]
    end

    # 07:10 EDT (UTC−4) on the 14th, though the offset at fetch was UTC−5.
    assert sunrise.(transform!(response.("America/New_York"))) ==
             utc_ms("2027-03-14T11:10:00Z")

    assert sunrise.(transform!(response.(nil))) == utc_ms("2027-03-14T12:10:00Z")
  end

  test "schedules nothing without sunrise and sunset" do
    polar = %{
      "daily" => %{"sunrise" => List.duplicate(nil, 7), "sunset" => List.duplicate(nil, 7)}
    }

    data = transform!(stockholm_response(%{}, polar))

    refute Map.has_key?(data, "$at")
    # The observation's is_day is kept.
    assert data["is_day"] == 0
    assert data["phase"] == "night"
    assert hd(data["hours"])["glyph"] == Glyphs.uri("clear-night", "light")

    # Local times that cannot be placed in time schedule nothing either.
    no_zone =
      transform!(stockholm_response(%{}, %{"timezone" => nil, "utc_offset_seconds" => nil}))

    refute Map.has_key?(no_zone, "$at")
    assert no_zone["phase"] == "dawn"
  end

  test "shows the dawn and dusk glyphs for clear hours around sunrise and sunset" do
    data = transform!(stockholm_response(%{"time" => "2026-12-14T06:30", "is_day" => 0}))

    # 06:30 is night; the 09:00 slot is within dawn (until 09:05).
    assert data["phase"] == "night"
    [now, nine | _] = data["hours"]
    assert now["glyph"] == Glyphs.uri("clear-night", "light")
    assert nine["glyph"] == Glyphs.uri("dawn", "light")

    # Overcast skies keep the cloud.
    cloudy = transform!(stockholm_response(%{"weather_code" => 3}))
    assert hd(cloudy["hours"])["glyph"] == Glyphs.uri("cloudy", "light")

    # Partly cloudy skies keep the cloud too, like the main weather picture.
    partly = transform!(stockholm_response(%{"time" => "2026-12-14T08:30", "weather_code" => 2}))
    assert partly["phase"] == "dawn"
    assert hd(partly["hours"])["glyph"] == Glyphs.uri("partly-night", "light")

    sunrise = Enum.find(partly["$at"], &(&1["set"]["is_day"] == 1))["set"]
    assert sunrise["hours[0].glyph"] == Glyphs.uri("partly-day", "deep")

    dusk = transform!(stockholm_response(%{"time" => "2026-12-14T14:30", "is_day" => 1}))
    assert dusk["phase"] == "dusk"
    assert hd(dusk["hours"])["glyph"] == Glyphs.uri("dusk", "deep")
  end

  test "deep-art days switch the other glyphs to their light variant at sunset" do
    data = transform!(stockholm_response(%{"time" => "2026-12-14T12:00", "is_day" => 1}))
    assert data["art"] == "deep"
    refute Map.has_key?(hd(data["week"]), "glyph_deep")

    sunset = Enum.find(data["$at"], &(&1["set"]["is_day"] == 0))["set"]
    assert sunset["art"] == "light"
    assert sunset["hours[1].glyph"] == %{"key" => "data.hours[1].glyph_light"}
    assert sunset["week[6].glyph"] == %{"key" => "data.week[6].glyph_light"}
    refute Map.has_key?(sunset, "hours[1].glyph_light")
    assert sunset["hours[0].glyph"] == Glyphs.uri("dusk", "light")
    assert sunset["hours[0].glyph_light"] == nil
  end

  test "falls back to the hourly feels-like temperature" do
    hourly_feels = %{"apparent_temperature" => List.duplicate(-6.4, 168)}

    data =
      transform!(
        stockholm_response(%{"apparent_temperature" => nil}, %{
          "hourly" => Map.merge(stockholm_response()["hourly"], hourly_feels)
        })
      )

    assert data["feels"] == "−6°"
    assert data["feels_like_value"] == -6.4
    assert data["feels_like"] == "Feels like -6°C"

    # Never invented when neither is known.
    none = transform!(stockholm_response(%{"apparent_temperature" => nil}))
    refute Map.has_key?(none, "feels")
    # No "Feels like --°C" line either.
    assert Map.has_key?(none, "feels_like")
    assert none["feels_like"] == nil
  end

  test "places the sun on the arc at sunrise, noon and sunset" do
    sunrise = ~N[2026-12-10 08:00:00]
    sunset = ~N[2026-12-10 16:00:00]

    assert OpenMeteo.sun_position(sunrise, sunrise, sunset) == %{
             "sun_x_pct" => 10.0,
             "sun_y_pct" => 92.0
           }

    assert OpenMeteo.sun_position(~N[2026-12-10 12:00:00], sunrise, sunset) == %{
             "sun_x_pct" => 50.0,
             "sun_y_pct" => 12.0
           }

    assert OpenMeteo.sun_position(sunset, sunrise, sunset) == %{
             "sun_x_pct" => 90.0,
             "sun_y_pct" => 92.0
           }

    # Clamped outside daylight.
    assert OpenMeteo.sun_position(~N[2026-12-10 06:00:00], sunrise, sunset)["sun_x_pct"] == 10.0
  end

  test "shows the next sunrise at night and the UV index by day" do
    night =
      transform!(full_response(%{"current" => %{"time" => "2026-12-10T22:15", "is_day" => 0}}))

    assert night["sun_up"] == false
    assert night["sun_time"] == "08:00"
    assert night["sun_caption"] == "Sunrise"
    refute Map.has_key?(night, "sun_x_pct")

    early =
      transform!(full_response(%{"current" => %{"time" => "2026-12-10T05:15", "is_day" => 0}}))

    assert early["sun_caption"] == "Sunrise"
    assert early["sun_time"] == "08:00"

    sunny =
      transform!(full_response(%{"hourly" => hourly(%{"uv_index" => List.duplicate(6.4, 168)})}))

    # UV takes its own line, kept in one piece.
    assert sunny["sun_caption"] == "Sunset\nUV\u00A06"
  end

  test "handles polar day and night without sunrise or sunset" do
    polar = %{
      "daily" => %{"sunrise" => List.duplicate(nil, 7), "sunset" => List.duplicate(nil, 7)}
    }

    polar_day = transform!(full_response(polar))
    assert polar_day["sun_up"] == false
    refute Map.has_key?(polar_day, "sun_caption")
    refute Map.has_key?(polar_day, "sun_time")
    refute Map.has_key?(polar_day, "sun_x_pct")
    assert polar_day["phase"] == "day"

    polar_night =
      transform!(full_response(Map.put(polar, "current", %{"is_day" => 0})))

    assert polar_night["sun_up"] == false
    refute Map.has_key?(polar_night, "sun_caption")
    assert polar_night["phase"] == "night"

    # Some polar days report sunrise == sunset (at midnight) instead of null.
    days = Enum.map(0..6, &Date.to_iso8601(Date.add(~D[2026-12-10], &1)))
    equal = Enum.map(days, &"#{&1}T00:00")

    midnight =
      transform!(
        full_response(%{
          "current" => %{"time" => "2026-12-10T00:15", "is_day" => 0},
          "daily" => %{"sunrise" => equal, "sunset" => equal}
        })
      )

    assert midnight["sun_up"] == false
    refute Map.has_key?(midnight, "sun_caption")
    assert midnight["phase"] == "night"
  end

  defp headline(current, hourly_overrides, options \\ %{}) do
    data =
      full_response(%{"current" => current, "hourly" => hourly(hourly_overrides)})
      |> transform!(options)

    {data["headline_key"], data["headline"]}
  end

  defp codes(pairs), do: put_at(List.duplicate(3, 168), pairs)

  describe "headline rules" do
    test "1. storms easing or ongoing" do
      assert headline(%{"weather_code" => 95}, %{
               "weather_code" => codes(Enum.map(14..16, &{&1, 95}))
             }) == {"storms_until", "Storms easing by 17:00"}

      assert headline(%{"weather_code" => 95}, %{"weather_code" => List.duplicate(95, 168)}) ==
               {"storms_ongoing", "Thunderstorms for the next hours"}
    end

    test "2. storms later" do
      assert headline(%{}, %{"weather_code" => codes([{18, 96}])}) ==
               {"storms_from", "Storms likely from 18:00"}

      assert headline(%{}, %{"weather_code" => codes([{18, 96}])}, %{"fahrenheit" => true}) ==
               {"storms_from", "Storms likely from 6 PM"}
    end

    test "3. precipitation easing" do
      assert headline(%{"weather_code" => 61}, %{
               "weather_code" => codes([{14, 61}, {15, 61}])
             }) == {"rain_until", "Rain easing by 16:00"}

      assert headline(%{"weather_code" => 71}, %{
               "weather_code" => codes(Enum.map(14..19, &{&1, 71}))
             }) == {"snow_until", "Snow easing by 20:00"}

      assert headline(%{"weather_code" => 61}, %{
               "weather_code" => List.duplicate(61, 168),
               "precipitation_probability" => List.duplicate(40, 168)
             }) == {"rain_ongoing", "Rain for the next hours"}

      assert headline(%{"weather_code" => 73}, %{"weather_code" => List.duplicate(71, 168)}) ==
               {"snow_ongoing", "Snow for the next hours"}
    end

    test "3b. precipitation changing kind" do
      # Rain until 16:00, then snow for the rest of the window: not "rain ongoing".
      assert headline(%{"weather_code" => 61}, %{
               "weather_code" => List.duplicate(61, 16) ++ List.duplicate(71, 152)
             }) == {"rain_to_snow", "Rain turning to snow by 16:00"}

      # Rain until 16:00, snow until 20:00, then dry: the rain ends at 16:00, not 20:00.
      assert headline(%{"weather_code" => 63}, %{
               "weather_code" => codes(Enum.map(14..15, &{&1, 63}) ++ Enum.map(16..19, &{&1, 73}))
             }) == {"rain_to_snow", "Rain turning to snow by 16:00"}

      assert headline(%{"weather_code" => 71}, %{
               "weather_code" => codes([{14, 71}, {15, 71}, {16, 61}])
             }) == {"snow_to_rain", "Snow turning to rain by 16:00"}

      # Showers and steady rain are the same kind.
      assert headline(%{"weather_code" => 80}, %{
               "weather_code" => codes([{14, 80}, {15, 61}])
             }) == {"rain_until", "Rain easing by 16:00"}
    end

    test "4. precipitation later" do
      pops = List.duplicate(10, 168) |> put_at([{17, 40}, {19, 70}, {16, 60}])

      assert headline(%{}, %{
               "weather_code" => codes([{17, 61}, {19, 63}]),
               "precipitation_probability" => pops
             }) == {"rain_from", "Rain likely from 19:00"}

      assert headline(%{}, %{
               "weather_code" => codes([{16, 73}]),
               "precipitation_probability" => pops
             }) == {"snow_from", "Snow likely from 16:00"}

      cold = hourly()["temperature_2m"] |> put_at([{16, 0.4}])

      assert headline(%{}, %{
               "weather_code" => codes([{16, 61}]),
               "precipitation_probability" => pops,
               "temperature_2m" => cold
             }) == {"snow_from", "Snow likely from 16:00"}
    end

    test "future onsets ignore the current-hour slot" do
      # Clear at 14:15; only the 14:00 slot (already past) predicts weather.
      assert headline(%{"weather_code" => 0}, %{"weather_code" => codes([{14, 95}])}) ==
               {nil, nil}

      assert headline(%{"weather_code" => 0}, %{
               "weather_code" => codes([{14, 61}]),
               "precipitation_probability" => put_at(List.duplicate(10, 168), [{14, 80}])
             }) == {nil, nil}

      # A heat peak or a bitter low confined to the 14:00 slot has passed.
      hot = hourly()["temperature_2m"] |> put_at([{14, 33.0}])

      assert headline(%{"weather_code" => 3}, %{"temperature_2m" => hot}) ==
               {"dry_ahead", "Dry for the next 12 hours"}

      cold = List.duplicate(-8.0, 168) |> put_at([{14, -15.0}])

      assert headline(%{"weather_code" => 3}, %{"temperature_2m" => cold}) ==
               {"dry_ahead", "Dry for the next 12 hours"}
    end

    test "no headline when an hourly code in the window is unknown" do
      unknown_next = fn code -> codes([{14, code}, {15, nil}]) end

      assert headline(%{"weather_code" => 61}, %{"weather_code" => unknown_next.(61)}) ==
               {nil, nil}

      assert headline(%{"weather_code" => 95}, %{"weather_code" => unknown_next.(95)}) ==
               {nil, nil}

      assert headline(%{"weather_code" => 45}, %{"weather_code" => unknown_next.(45)}) ==
               {nil, nil}

      # A gap later in the window counts too, as does a missing time.
      assert headline(%{"weather_code" => 61}, %{"weather_code" => codes([{14, 61}, {25, nil}])}) ==
               {nil, nil}

      assert headline(%{}, %{"time" => put_at(hourly_times(), [{20, nil}])}) == {nil, nil}
    end

    test "5. fog lifting" do
      assert headline(%{"weather_code" => 45}, %{
               "weather_code" => codes(Enum.map(14..16, &{&1, 48}))
             }) == {"fog_lifting", "Fog lifting by 17:00"}
    end

    test "6. peak heat" do
      temperatures = hourly()["temperature_2m"] |> put_at([{20, 31.2}])

      assert headline(%{}, %{"temperature_2m" => temperatures}) ==
               {"peak_heat", "Up to 31° at 20:00"}

      assert headline(%{}, %{"temperature_2m" => temperatures}, %{"display_locale" => "ar"}) ==
               {"peak_heat", "حتى \u200E31°\u200E عند 20:00"}
    end

    test "7. bitter cold with a typographic minus" do
      temperatures = List.duplicate(-12.0, 168) |> put_at([{22, -15.4}])

      assert headline(%{}, %{"temperature_2m" => temperatures}) ==
               {"bitter_cold", "Bitter cold, down to −15°"}
    end

    test "8. clearing by day" do
      assert headline(%{}, %{"weather_code" => codes([{15, 1}])}) ==
               {"clearing_by", "Clearing by 15:00"}

      # Not at night.
      assert headline(%{"is_day" => 0}, %{"weather_code" => codes([{15, 1}])}) ==
               {"dry_ahead", "Dry for the next 12 hours"}
    end

    test "9. clear night" do
      assert headline(
               %{"time" => "2026-12-10T22:15", "is_day" => 0, "weather_code" => 0},
               %{"weather_code" => List.duplicate(1, 168)}
             ) == {"clear_night", "Clear skies tonight"}
    end

    test "10. dry ahead, and no headline rather than a wrong one" do
      assert headline(%{}, %{}) == {"dry_ahead", "Dry for the next 12 hours"}

      # Never "dry" without codes, or next to a real rain chance.
      assert headline(%{}, %{"weather_code" => List.duplicate(nil, 168)}) == {nil, nil}

      refute Map.has_key?(
               transform!(full_response(%{"current" => %{"weather_code" => nil}})),
               "headline"
             )

      assert headline(%{}, %{"precipitation_probability" => List.duplicate(40, 168)}) ==
               {nil, nil}

      # Unknown rain chances are not a 0% chance: never "dry" without them.
      assert headline(%{}, %{"precipitation_probability" => List.duplicate(nil, 168)}) ==
               {nil, nil}

      assert headline(%{}, %{
               "precipitation_probability" => put_at(List.duplicate(10, 168), [{20, nil}])
             }) == {nil, nil}

      refute Map.has_key?(
               transform!(
                 full_response(%{
                   "hourly" => Map.delete(hourly(), "precipitation_probability")
                 })
               ),
               "headline"
             )

      # A missing chance is no evidence of rain either.
      assert headline(%{}, %{
               "weather_code" => codes([{17, 61}]),
               "precipitation_probability" => put_at(List.duplicate(10, 168), [{17, nil}])
             }) == {nil, nil}
    end
  end

  test "uses a typographic minus for negative temperatures" do
    data =
      transform!(
        full_response(%{
          "current" => %{"temperature_2m" => -4.4, "apparent_temperature" => -9.6},
          "hourly" => hourly(%{"temperature_2m" => List.duplicate(-3.0, 168)})
        })
      )

    assert data["temp_number"] == "−4"
    # The hero draws the sign itself in front of the bare digits.
    assert data["temp_digits"] == "4"
    assert data["temp_minus"] == 1
    assert data["feels"] == "−10°"
    assert data["band"] == "freezing"
    assert hd(data["hours"])["temp"] == "−4°"
    assert Enum.at(data["hours"], 1)["temp"] == "−3°"

    # Rounding to zero never shows a minus.
    zero = transform!(full_response(%{"current" => %{"temperature_2m" => -0.3}}))
    assert zero["temp_number"] == "0"
    assert zero["temp_digits"] == "0"
    assert zero["temp_minus"] == 0
  end

  test "maps intensity, freezing, hail and the finer condition text" do
    detail = fn code ->
      data = transform!(full_response(%{"current" => %{"weather_code" => code}}))
      {data["condition_detail"], data["intensity"], data["freezing"], data["hail"]}
    end

    assert detail.(61) == {"Light rain", 1, 0, 0}
    assert detail.(63) == {"Rain", 2, 0, 0}
    assert detail.(65) == {"Heavy rain", 3, 0, 0}
    assert detail.(67) == {"Freezing rain", 2, 1, 0}
    assert detail.(56) == {"Freezing drizzle", 2, 1, 0}
    assert detail.(80) == {"Rain showers", 1, 0, 0}
    assert detail.(81) == {"Rain showers", 2, 0, 0}
    assert detail.(82) == {"Violent showers", 3, 0, 0}
    assert detail.(85) == {"Snow showers", 1, 0, 0}
    assert detail.(86) == {"Snow showers", 3, 0, 0}
    assert detail.(95) == {"Thunderstorm", 2, 0, 0}
    assert detail.(99) == {"Thunderstorm with hail", 3, 0, 1}
    assert detail.(0) == {"Clear", 2, 0, 0}
    assert detail.(48) == {"Rime fog", 2, 0, 0}
    assert detail.(77) == {"Snow grains", 2, 0, 0}
  end

  test "keeps the hero keys when hourly data is missing" do
    data = transform!(Map.delete(full_response(), "hourly"))

    refute Map.has_key?(data, "v")
    refute Map.has_key?(data, "hours")
    refute Map.has_key?(data, "headline")
    refute Map.has_key?(data, "rain_chance")
    assert data["temp_number"] == "18"
    assert data["band"] == "warm"
    assert data["hilo"] == "H 22° · L 10°"
    assert data["sun_caption"] == "Sunset"
    assert length(data["week"]) == 7
  end

  test "treats null UV and precipitation probabilities as zero" do
    data =
      transform!(
        full_response(%{
          "hourly" =>
            hourly(%{
              "uv_index" => List.duplicate(nil, 168),
              "precipitation_probability" => List.duplicate(nil, 168)
            })
        })
      )

    assert data["rain_chance"] == "0%"
    assert Enum.map(data["hours"], & &1["pop"]) == List.duplicate(0, 6)
    assert data["sun_caption"] == "Sunset"
    assert data["v"] == 2

    missing =
      transform!(
        full_response(%{
          "hourly" => Map.drop(hourly(), ["precipitation_probability", "uv_index"])
        })
      )

    refute Map.has_key?(missing, "rain_chance")
    assert Enum.map(missing["hours"], & &1["pop"]) == List.duplicate(0, 6)
  end

  test "survives broken blocks without losing the payload" do
    data =
      transform!(
        full_response(%{
          "hourly" => %{"time" => "not a list", "temperature_2m" => 3},
          "daily" => %{"sunrise" => "bad", "precipitation_probability_max" => "bad"}
        })
      )

    assert data["temperature"] == "18°C"
    assert data["temp_number"] == "18"
    refute Map.has_key?(data, "hours")
    refute Map.has_key?(data, "week")
    refute Map.has_key?(data, "v")
  end

  test "keeps old-shape responses working and adds only computable keys" do
    response = %{
      "current" => %{"temperature_2m" => 18.4, "weather_code" => 3, "wind_speed_10m" => 11.2},
      "current_units" => %{},
      "daily" => %{
        "time" => ["2026-08-03", "2026-08-04"],
        "weather_code" => [3, 61],
        "temperature_2m_max" => [20.1, 19.4],
        "temperature_2m_min" => [12.0, 11.8]
      },
      "daily_units" => %{}
    }

    data = transform!(response)

    assert data["band"] == "warm"
    assert data["art"] == "deep"
    assert data["phase"] == "day"
    assert data["sun_up"] == false
    assert data["attribution"] == "Open-Meteo"
    assert length(data["week"]) == 2
    refute Map.has_key?(data, "is_day")
    refute Map.has_key?(data, "v")
    refute Map.has_key?(data, "sun_caption")
    refute Map.has_key?(data, "feels")
  end

  test "shows the city instead of the full address" do
    location = %{
      "address" => "Mungia, Biscay, Autonomous Community of the Basque Country, 48100, Spain",
      "city" => "Mungia"
    }

    assert {:ok, data} = OpenMeteo.transform(full_response(), location)
    assert data["location"] == "Mungia"

    assert {:ok, data} =
             OpenMeteo.transform(full_response(), %{"address" => "Mungia, Spain", "city" => " "})

    assert data["location"] == "Mungia, Spain"
  end

  test "truncates long locations to 40 characters" do
    long = String.duplicate("Llanfair ", 8)
    assert {:ok, data} = OpenMeteo.transform(full_response(), %{"address" => long})
    assert String.length(data["location"]) == 40
    assert String.ends_with?(data["location"], "…")
  end

  test "every glyph data URI decodes to an SVG with a viewBox" do
    samples = %{
      "clear-day" => {0, 1},
      "clear-night" => {0, 0},
      "partly-day" => {2, 1},
      "partly-night" => {2, 0},
      "dawn" => {0, 1, "dawn"},
      "dusk" => {1, 0, "dusk"},
      "cloudy" => {3, 1},
      "fog" => {45, 1},
      "drizzle" => {51, 1},
      "rain" => {61, 1},
      "sleet" => {66, 1},
      "snow" => {71, 1},
      "storm" => {95, 1},
      "unknown" => {nil, 1}
    }

    assert Enum.sort(Map.keys(samples)) == Enum.sort(Glyphs.names())

    for {name, sample} <- samples, art <- ["light", "deep"] do
      {code, is_day, phase} =
        case sample do
          {code, is_day} -> {code, is_day, nil}
          triple -> triple
        end

      assert Glyphs.name(code, is_day, phase) == name
      svg = decode_glyph(Glyphs.uri(name, art))
      assert svg =~ "<svg"
      assert svg =~ ~r/viewBox="0 0 48 48"/
    end

    # Partly cloudy skies keep their cloud at dawn and dusk.
    assert Glyphs.name(2, 0, "dawn") == "partly-night"
    assert Glyphs.name(2, 1, "dusk") == "partly-day"

    expected = %{
      0 => "clear-day",
      2 => "partly-day",
      3 => "cloudy",
      45 => "fog",
      53 => "drizzle",
      57 => "sleet",
      77 => "sleet",
      63 => "rain",
      81 => "rain",
      73 => "snow",
      86 => "snow",
      95 => "storm",
      99 => "storm",
      7 => "unknown"
    }

    for {code, name} <- expected, do: assert(Glyphs.name(code, 1) == name)
    assert Glyphs.name(0, 0) == "clear-night"
    assert Glyphs.name(1, 0) == "partly-night"
    assert Glyphs.name(nil, nil) == "unknown"

    light = decode_glyph(Glyphs.uri(61, 1, "light"))
    deep = decode_glyph(Glyphs.uri(61, 1, "deep"))
    assert light =~ "#FFFFFF"
    refute deep =~ "#FFFFFF"
    assert deep =~ "#0B1B3A"

    # The cream moon would vanish on the light grounds: navy there.
    assert decode_glyph(Glyphs.uri(0, 0, "light")) =~ "#F3F0E0"
    deep_moon = decode_glyph(Glyphs.uri(0, 0, "deep"))
    refute deep_moon =~ "#F3F0E0"
    assert deep_moon =~ "#0B1B3A"
  end

  test "glyph URIs in the payload decode to SVG" do
    data = transform!(full_response())

    for item <- data["hours"] ++ data["week"] do
      svg = decode_glyph(item["glyph"])
      assert svg =~ "<svg" and svg =~ "viewBox"
    end

    # Light-art days need no second variant.
    night = transform!(full_response(%{"current" => %{"is_day" => 0}}))
    refute Enum.any?(night["hours"] ++ night["week"], &Map.has_key?(&1, "glyph_light"))
  end

  test "localizes the Thermochrome strings" do
    spanish = transform!(full_response(), %{"display_locale" => "es"})
    assert spanish["headline"] == "Sin lluvia en las próximas 12 horas"
    assert spanish["hilo"] == "Máx. 22° · Mín. 10°"
    assert spanish["wind_caption"] == "Viento\nSO"
    assert spanish["labels"]["now"] == "Ahora"
    assert hd(spanish["week"])["day"] == "Hoy"
    assert Enum.at(spanish["week"], 1)["day"] == "vie"
    assert spanish["attribution"] == "Open-Meteo · Actualizado 14:15"

    german =
      transform!(full_response(%{"current" => %{"weather_code" => 65}}), %{
        "display_locale" => "de"
      })

    assert german["condition_detail"] == "Starker Regen"
    assert german["wind_caption"] == "Wind\nSW"
    assert german["labels"]["next_hours"] == "Nächste Stunden"
    # A soft hyphen lets the long word break in a narrow tile.
    assert german["labels"]["sunset"] == "Sonnen\u00ADuntergang"

    arabic = transform!(full_response(), %{"display_locale" => "ar"})
    assert arabic["headline"] == "جاف خلال الساعات الـ12 القادمة"
    assert hd(arabic["week"])["day"] == "اليوم"
    # The compass point stays whole on its line.
    assert arabic["wind_caption"] == "الرياح\nجنوب\u00A0غرب"
    assert hd(arabic["hours"])["label"] == "الآن"
    # Temperatures are wrapped in left-to-right marks so "22°" never renders
    # as "°22" inside right-to-left text.
    assert arabic["hilo"] == "العظمى \u200E22°\u200E · الصغرى \u200E10°\u200E"
    refute String.contains?(spanish["hilo"], "\u200E")

    japanese = transform!(full_response(), %{"display_locale" => "ja"})
    assert japanese["headline"] == "この先12時間は降水なし"
    assert japanese["hilo"] == "最高 22° · 最低 10°"
    assert japanese["sun_caption"] == "日の入り"
    assert japanese["attribution"] == "Open-Meteo · 14:15 更新"
  end

  test "every locale translates the Thermochrome strings" do
    english = transform!(full_response(%{"current" => %{"weather_code" => 65}}))

    for locale <- ~w(es sv de fr zh ar ko ja) do
      localized =
        transform!(full_response(%{"current" => %{"weather_code" => 65}}), %{
          "display_locale" => locale
        })

      assert localized["display_locale"] == locale
      refute localized["headline"] == english["headline"]
      refute localized["condition_detail"] == english["condition_detail"]
      refute localized["labels"]["next_hours"] == english["labels"]["next_hours"]
      refute localized["hilo"] == english["hilo"]
    end
  end
end

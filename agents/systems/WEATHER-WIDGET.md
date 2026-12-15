# Weather widget ("Thermochrome")

The system `weather` widget shows the current weather, the next hours and the
week for one location. Data comes from [Open-Meteo](https://open-meteo.com)
through the `open-meteo` pull integration. The template is generated, frozen
in a migration and rendered by every player, including the Chrome 38 legacy
Android player and old WebOS players.

| Piece | Location |
|---|---|
| Migration (in-place replacement) | `packages/castmill/priv/repo/migrations/20261210120000_redesign_weather_widget.exs` |
| Frozen template / previous row | `priv/repo/migrations/data/20261210120000_weather_{template,previous}.json` |
| Template generator | `packages/castmill/scripts/build-weather-template.cjs` (`yarn build:weather-template`) |
| Fetcher | `packages/castmill/lib/castmill/widgets/integrations/fetchers/open_meteo.ex` (+ `open_meteo/glyphs.ex`) |
| Art, font, chooser icons | `packages/castmill/priv/static/widgets/weather/{art/hero,art/mini,fonts,icon.svg,icon-small.svg}` |
| Server tests | `test/castmill/widgets/weather_widget_test.exs`, `test/castmill/widgets/integrations/fetchers/open_meteo_test.exs` |
| Player tests | `packages/player/tests/weather.spec.ts` (+ `fixtures/weather-{template,data}.json`), `template-shape.spec.ts`, `template-widget-fonts.spec.ts` |

## Concept

The screen behaves like thermochromic ink: the whole ground takes the colour
of the temperature band (cobalt cold, teal mild, saffron warm, vermilion hot;
deep versions of the same hues at night), so "hot" or "freezing" reads from a
distance before any digit does.

- **Hero:** a large condensed numeral that rolls into place, the location,
  the condition, one plain-language forecast sentence ("Rain likely from
  15:00", "Clearing by 17:00") and today's high/low.
- **Stage:** a glyph built from flat SVG layers (turning rays, drifting
  clouds, falling rain or snow tiles, a soft bolt) plus a falling texture on
  rain or snow days.
- **Story:** three chapters, **Now** (feels like, wind, rain chance, sun arc),
  **Next hours** (temperature stems over rain-chance bars) and **Week**
  (range capsules coloured by each day's band). Landscape and square screens
  page through them every 10 s; portrait and strip screens show them docked.
- The first 10 s are a complete poster, because playlist items saved before
  the redesign keep their 10 s duration. New items default to 30 s
  (`display_duration`).

`previewTime: 2500` on the template root makes paused dashboard previews show
the settled poster at 0:00 (after every entrance, before chapter 2 at 10 s);
playback still starts with the entrance.

Never fake weather: with no data the widget shows neutral "—" placeholders, a
mild ground and a dim cloud, and no sentence. The backend and the dashboard
preview merge the `data_schema` defaults under every payload, so they must
render exactly that: no default for `condition_key` or `weather_code` (a
missing key selects the neutral scene). The Open-Meteo attribution (with the
observation time) is always shown.

## Options

All new options are template-only and optional, so saved items keep working,
and the discriminator stays `location,fahrenheit,display_locale`. Labels,
descriptions and enum values are localized in the 9 dashboard languages
(merged into `translations[locale]["options"]`).

| key | values (default) | effect |
|---|---|---|
| `location` | location (London) | fetch |
| `fahrenheit` | boolean (false) | fetch; also wind in mph when Wind unit is Automatic |
| `wind_unit` | `auto`, `kmh`, `mph`, `ms`, `kn` (`auto`) | picks a precomputed `wind_labels` entry |
| `theme` | `poster`, `night`, `brand` (`poster`) | temperature colours, always the dark night palette, or a dark ground with `accent` |
| `accent` | colour (`#FFB81C`), visible for `brand` | highlights only; numerals and body text stay in ink |
| `content` | `full`, `now` (`full`) | `now` shows the hero only |
| `motion` | `full`, `calm`, `still` (`full`) | `calm` drops textures and the bolt; `still` drops every ambient loop |
| `display_duration` | 10–600 s (30) | item duration for new items |

Use `motion: "calm"` on weak players (Cherry Trail, Rockchip-class); the
template cannot detect the device.

## Responsive layout

The template uses the engine's reactive `@shape` (`portrait < 0.8 ≤ square <
1.3 ≤ landscape ≤ 2.4 < wide ≤ 4 < ultrawide`) and `@size` (`compact` under a
4 px base font, roughly below 768×432 on the screen; dashboard previews pass
`screenScale` so a small preview shows the full-screen design) globals; see
`packages/player/src/widgets/template/README.md`. Panels (`hero-shift` >
`hero`, `stage`, `story-paged`, `story-docked-portrait`, `story-docked-strip`)
are absolutely positioned inside a safe box, with rects from ordered `$styles`
lists filtered on `@shape`, `@size`, `data.v`, `options.content` and
`data.display_locale` (every horizontal rect has an Arabic RTL twin). The
unfiltered style is the hero-only landscape poster, and `{"data.v": 2}` is the
landscape split, so older players without `@shape` render the landscape
composition everywhere, and payloads cached before the redesign (no `v`)
render the hero-only poster.

## Data contract (fetcher output)

One Open-Meteo call per discriminator every 900 s:
`current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m,is_day,wind_direction_10m`,
`hourly=temperature_2m,weather_code,precipitation_probability,is_day,uv_index,apparent_temperature`,
`daily=weather_code,temperature_2m_max,temperature_2m_min,sunrise,sunset,precipitation_probability_max`,
`forecast_days=7`, `timezone=auto`, `wind_speed_unit=kmh`. With an `apikey`
credential the fetcher uses the commercial `customer-api` endpoint. The free
tier is non-commercial and CC BY, hence the permanent attribution.

All keys from before the redesign keep their meaning (`temperature`,
`condition`, `condition_key`, `forecast[]`, ...). New keys are emitted only when
computable (never `nil`, because a binding `default` only applies to missing
keys), each block in its own nil-safe function:

| key | example | notes |
|---|---|---|
| `v` | `2` | only with 6 hours and 7 days; opens the story. **Never give it a data_schema default** (defaults are merged under old payloads) |
| `band`, `is_day`, `art`, `phase` | `"warm"`, `1`, `"deep"`, `"dusk"` | band from °C (≤−10 frigid, ≤0 freezing, <10 cold, <18 mild, <26 warm, <34 hot, else scorching); `art` is `deep` (navy art) on light grounds by day; `phase` is `dawn`/`dusk` within 30 min (`@twilight_minutes`) of sunrise/sunset, else `day`/`night` |
| `$at` | `[{"from": 1765697700000, "set": {"is_day": 1}}]` | daylight schedule, see below; omitted without sunrise/sunset (polar day or night) or a time zone/UTC offset |
| `intensity`, `freezing`, `hail` | `2`, `0`, `0` | from the WMO code |
| `condition_detail` | `"Light rain"` | finer text; the template reads `first: [condition_detail, condition]` |
| `temp_number`, `temp_digits`, `temp_minus` | `"−4"`, `"4"`, `1` | U+2212 minus, no negative zero |
| `today_high`, `today_low`, `hilo`, `feels` | `"21°"`, `"H 21° · L 12°"` | `feels` (and `feels_like`) fall back to the current hour's forecast when the 15-minute slot has no `apparent_temperature`; without a value the whole tile (label included) is left out and the other tiles share the row, and `feels_like` is `nil` |
| `headline`, `headline_key` | `"Rain likely from 15:00"`, `"rain_from"` | rules below |
| `wind_labels`, `wind_arrow_deg`, `wind_caption` | `{"auto": "11 km/h", ...}`, `45`, `"Wind\nSW"` | `auto` is mph with Fahrenheit; the caption puts the compass point on its own line (`pre-line`) |
| `rain_chance`, `rain_chance_value` | `"40%"`, `40` | max over the next 3 h |
| `sun_up`, `sun_x_pct`, `sun_y_pct`, `sun_time`, `sun_caption` | | sunset by day (with "UV n" when ≥ 3), next sunrise at night; omitted in polar day/night (null or equal sunrise/sunset) |
| `labels` | `{"now": "Now", ...}` | chapter titles and tile labels |
| `hours[6]` | `{label, temp, stem_pct, pop, glyph, glyph_light?, glyph_deep?, is_now}` | every 3 h from the current hour; clear and mostly clear hours at dawn or dusk get the `dawn`/`dusk` glyph (sun on the horizon), matching the main picture; partly cloudy hours keep their cloud |
| `week[7]` | `{date, day, glyph, glyph_light?, glyph_deep?, high, low, band, low_pct, span_pct, pop, is_today}` | percentages over the week's range |
| `observed_at`, `attribution` | `"Open-Meteo · Updated 14:00"` | |

Mini glyphs are base64 SVG data URIs (offline-safe in the cached payload).
`glyph` follows `art`; on deep-art days the fetcher also sends `glyph_light`,
which the template uses for the `night` and `brand` themes (the theme is
template-only, so the fetcher cannot know it). When the art turns deep later
in the schedule (a light-art night before a freezing or warm day), items also
carry `glyph_deep`. A payload is about 16 KB, about 29 KB on deep-art days,
plus 5 to 15 KB of `$at`.

### Daylight schedule (`$at`)

The payload describes Open-Meteo's 15-minute observation (`current.time`), so
its `is_day` can be a few minutes behind (the 08:30 slot is night with sunrise
at 08:35), and refetches come every 15 minutes. So the fetcher also sends
`$at`, the player's generic time-phased data
(`packages/player/src/widgets/template/data/timed.ts`, documented in the
template README): at each dawn start (sunrise − 30 min), sunrise, dawn end,
dusk start, sunset and dusk end after the observation and within 24 hours,
the values that differ from the payload: `is_day`, `phase`, `art`, the `sun_*`
keys, `headline`/`headline_key`, the "Now" glyph (`hours[0].glyph`,
`hours[0].glyph_light`) and, when `art` changes, `{"key": …}` copies that
switch the other hour and day glyphs to the variant the payload carries.
Entries apply over the payload (they do not stack); `nil` clears a key.

- Sunrise and sunset are Open-Meteo's local `daily` times (today, then
  tomorrow after midnight), placed in time with the response `timezone`
  (Tzdata, so DST changes are right), else `utc_offset_seconds`.
- The player applies the entry in force on its minute tick, so the hero turns
  to day at sunrise without a refetch. Players without `$at` support show the
  payload, as before.
- The hero shows the sun on the horizon (`sun-horizon`, one variant for both
  grounds) for clear and mostly clear skies at dawn and dusk; the `sky` group
  holding the sun and the moon is hidden then. The ground colours still switch
  on `is_day`, at the real sunrise and sunset.

Times are `HH:mm`, or `h A` for `en` with Fahrenheit. Strings are localized in
`en es sv de fr zh ar ko ja`; Arabic wraps numeric parameters in LRM marks.

### Headline rules (first match over the next 12 hourly slots)

1. Storm now: `storms_until {time}` when it ends, else `storms_ongoing`.
2. A later storm: `storms_from {time}`.
3. Precipitation now: `rain_to_snow`/`snow_to_rain {time}` at the first hour
   it changes kind, `rain_until`/`snow_until {time}` when it stops, else
   `rain_ongoing`/`snow_ongoing`.
4. A later slot with a known rain chance ≥ 50% and a precipitation code:
   `rain_from` / `snow_from {time}` (snow for snow codes or ≤ 0.5 °C).
5. Fog now that lifts: `fog_lifting {time}`.
6. Later max ≥ 30 °C: `peak_heat {temp} {time}`. 7. Later min ≤ −10 °C:
   `bitter_cold {temp}`. Rules 2, 4, 6 and 7 skip the current-hour slot,
   which has already started.
8. Overcast now, clear later, by day: `clearing_by {time}`.
9. Night and every code ≤ 1: `clear_night`.
10. `dry_ahead` only when every code is known, none is precipitation or storm,
    and every rain chance is known and under 30% (a missing chance is not
    0%); otherwise no sentence.

## Template rules (enforced by the generator and `weather_widget_test.exs`)

`weather_widget_test.exs` runs the shared template lint
([WIDGET-TEMPLATE-LINT.md](./WIDGET-TEMPLATE-LINT.md)) and requires no
findings at all, warnings included; the 30 s chapter period (R1) is the only
weather-specific check left in the test.

- **R1 Phase-locked loops.** Every timed entry is
  `{"init": {"repeat": -1}, "coast": true, "keyframes": [...]}` with no
  `start` and no `repeatDelay`. Chapter (non-decorative) loops last exactly
  30.0 s (`loop30()` throws otherwise); padding is a trailing zero-duration
  `set`. Ambient loops use their natural period and `decorative: true`.
- **R2 One-shot hero entrance.** The only non-repeat entries are the hero
  entrance, on groups without `when`/`filter` ancestors (a late-mounted
  one-shot would never play).
- **R3** Never animate `text`; animate wrapper groups.
- **R4** Never let GSAP and a data-bound `transform` share an element (the
  wind arrow has an outer data-rotated group, a middle animated group and a
  static art child).
- **R5** Every `switch` keeps `default` inside `cases` (`sw()` adds it).
- Art data URIs only sit on static child groups, never on animated wrappers.
- Autofit never sets `minSize` (no marquee).
- Chrome 38 CSS only: no grid, `gap`, `aspect-ratio`, `inset`, `var()`,
  `clamp()/min()/max()`, `backdrop-filter`, blend modes, masks, unprefixed
  `filter`, `#rrggbbaa`, `px/rem/vw/vh`; animate only transform and opacity.

Burn-in protection: the `hero-shift` wrapper moves the hero by 0.6em in four
0.9 s steps over a 120 s period, 15 s into each 30 s cycle (away from the
chapter crossfades). It is screen protection rather than ambient motion, so it
also runs with `motion: "still"`.

## Performance budget (1080p, `motion: full`; validate on hardware)

- At most 4 perpetual layers per scene (storm: storm cloud, rain tile, bolt,
  field texture), transform and opacity only. Static layers (ground, veil,
  glow, slab) are painted once. No animated gradients, shadows, filters,
  sizes or full-screen opacity.
- Template: about 240 KB minified. This is above the design's 120 KB
  estimate, because it carries three story layouts (paged, docked portrait,
  docked strip) and two branches (animated and still) per glyph layer; the
  lint's 240 KB size warning, which the server test treats as a failure,
  keeps it from growing unnoticed.
- The optional numeral font (`CastmillWeatherNumerals`, an OFL Barlow
  Condensed Bold subset, about 3 KB WOFF2) falls back to Roboto Condensed /
  Arial Narrow. Players older than the optional-font support block the item
  if the font fails to load, so check font loading over the legacy XHR and
  `file://` paths on real devices before release.

## Changing the widget

1. Edit `scripts/build-weather-template.cjs` or the art, then run
   `yarn build:weather-template` (writes the frozen migration JSON and the
   player fixture; `--check` verifies them).
2. Ship the change in a **new** migration with its own frozen JSON; never edit
   a shipped migration's data file.
3. Fetcher changes: keep existing keys, emit new keys only when computable,
   update `data_schema` (no default for `v`, for keys the template reads
   first, or for a weather condition), and regenerate
   `packages/player/tests/fixtures/weather-data.json` from the fetcher output
   and `weather-defaults.json` from the `data_schema` defaults (the backend
   test checks it).
4. Run `mix test test/castmill/widgets`, `yarn workspace @castmill/player test`,
   then rebuild `@castmill/player`, `@castmill/device` and the legacy adapter
   (`yarn workspace @castmill/legacy-adapter-player build:server`).
5. Check visible playback (rain and storm at `full` and `calm`, rotation, data
   refresh, offline cold start) on an Android 5.1/Crosswalk unit and an old
   WebOS unit.

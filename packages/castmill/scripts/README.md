# Castmill server scripts

Utility scripts for the Elixir/Phoenix package. They are plain Node.js
CommonJS (`.cjs`) and need no dependencies beyond Node itself.

## `build-messages-template.cjs`

Run `yarn build:messages-template` at the repository root to generate the
Messages migration snapshot and player fixture. Pass `--check` to check both
without writing. After release, change the migration filename in the builder
and ship a new migration rather than editing a frozen snapshot.

## `build-rss-news-template.cjs`

Generates the template of the `rss-news` system widget (see
`agents/systems/RSS-NEWS-WIDGET.md`).

```bash
yarn build:rss-news-template            # from the repository root
node packages/castmill/scripts/build-rss-news-template.cjs --check
```

Like the weather script below, it writes two identical, minified JSON files
(`priv/repo/migrations/data/20261215090000_rss_news_template.json`, installed by
`RedesignRssNewsWidget`, and `packages/player/tests/fixtures/rss-news-template.json`),
and `--check` exits with status 1 when either differs from a fresh build. It
builds the five layouts (spotlight, front page, river, poster, ticker) for every
screen shape, and stays within Chrome 38 CSS. A template change ships a new
migration with a new frozen file.

## `build-weather-template.cjs`

Generates the template of the `weather` system widget (the "Thermochrome"
design, see `agents/systems/WEATHER-WIDGET.md`).

```bash
yarn build:weather-template            # from the repository root
node packages/castmill/scripts/build-weather-template.cjs --check
```

It writes two identical, minified JSON files:

- `priv/repo/migrations/data/20261214170000_weather_template.json`: the frozen
  template that the latest weather migration installs (earlier migrations keep
  their own frozen copies; a template change adds a new migration and points
  the script at its file).
- `packages/player/tests/fixtures/weather-template.json`: the same template,
  rendered by the player specs and compared with the database row by the
  server tests.

`--check` writes nothing and exits with status 1 when either file differs from
a fresh build, so CI or a reviewer can verify that the files match the script.

The script reads the hero art from `priv/static/widgets/weather/art/hero/*.svg`
and inlines it as base64 `data:` URIs. For the deep colour variant used on light
grounds, it replaces the ink colour `#FFFFFF` with `#0B1B3A`; art without that
ink (`sun-core`, `sun-horizon`) has a single variant. The mini glyphs in
`art/mini/` are not inlined: the Open-Meteo fetcher sends them in the data.

The template is generated rather than written by hand because it repeats
structures: hour and week columns, light and deep art variants, and panel rects
with their right-to-left twins. Its builders enforce the design rules:

- `loop30()` throws unless a chapter loop lasts exactly 30 s.
- `sw()` always adds `cases.default`.
- Art data URIs only sit on static child groups, never on animated wrappers.

The CSS stays within what Chrome 38 players (Android 5.1 and old WebOS)
support: no grid, `gap`, `var()`, `clamp()`, filters or `#rrggbbaa`, and only
transforms and opacity are animated.

A migration must not read the script at run time: migrations must stay frozen.
After changing the script or the art, regenerate the files, review the change,
and ship a new migration that installs the new JSON file.

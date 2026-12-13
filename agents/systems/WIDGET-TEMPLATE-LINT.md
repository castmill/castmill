# Widget Template Lint

Checks a widget definition (`template`, `fonts`, `data_schema`) against what
the template engine renders and what the oldest supported players (Android
5.1 Crosswalk = Chrome 38, old WebOS) accept. One rule table, two
implementations that must agree:

| Piece                    | Location                                                            |
| ------------------------ | ------------------------------------------------------------------- |
| Rule table (data)        | `packages/player/src/widgets/template/lint/rules.json`             |
| Elixir                   | `Castmill.Widgets.TemplateLint` (`lib/castmill/widgets/template_lint.ex`) |
| TypeScript               | `lintTemplate` in `@castmill/player/lint` (`src/widgets/template/lint/index.ts`) |
| Shared cases             | `packages/player/tests/fixtures/template-lint-cases.json`          |
| Combined dry run         | `Castmill.Widgets.Validation` (bindings + schemas + lint)           |

The Elixir module reads `rules.json` at compile time (`@external_resource`),
so the backend build needs the player package next to it: the root
`Dockerfile` copies the whole repository, and `packages/castmill/Dockerfile`
is built from the repository root and copies `rules.json` to the same
relative path.

## Report shape

```json
{ "severity": "error", "rule": "css-unsupported",
  "path": "/template/components/0/style/display", "node_name": "title",
  "message_key": "templateLint.css-unsupported",
  "params": { "property": "display", "feature": "grid" } }
```

- `path` is a JSON pointer into the widget (`/template/...`, `/fonts/0`).
- `message_key` is `templateLint.<rule>` for future localized UIs; English
  messages come from `rules.json` (`TemplateLint.describe/1` and `message/1`,
  `describeLintFinding`), with `{param}` placeholders.
- Findings come in traversal order: depth first, children by index, map keys
  sorted (by UTF-16 code units, as JavaScript sorts; Elixir sorts by their
  UTF-16 encoding), a fixed rule order per node; widget-level findings (unbound data
  keys, size, fonts) last. Both implementations must keep this order.

## Severity

**Errors** break rendering as written: the player throws, drops the
composition, or the CSS is invalid on Chrome 38 (the declaration is dropped,
collapsing layout or colour). **Warnings** degrade rendering or are ignored.

| Category  | Errors                                                     | Warnings                                                                   |
| --------- | ---------------------------------------------------------- | -------------------------------------------------------------------------- |
| structure | `unknown-type`, `children`, `missing-opts`                 | `unknown-key`, `unknown-opt`, `deprecated-type`                            |
| engine    | `styles-ignored`, `styles-shape`, `animation-shape`        | `animations-ignored`                                                       |
| css       | `css-unsupported` (grid, `var()`, `clamp/min/max()`, `#rrggbbaa`, `aspect-ratio`, `inset`, unprefixed `filter`, ...) | `css-degraded` (`gap`, `sticky`), `font-scale-unit` (px/rem/vw under `fontScale`) |
| bindings  | `malformed-binding`, `switch-default`, `filter-value`      | `unbound-data-key`                                                         |
| animation |                                                            | `animated-text`, `animation-transform-style`, `animation-property`, `animated-data-uri`, `perpetual-loop`, `one-shot-conditioned` |
| media     | `video-in-list` (two decoders at most)                     |                                                                            |
| text      |                                                            | `autofit-min-size`                                                         |
| size      |                                                            | `template-size` (240 KB of JSON)                                           |
| fonts     |                                                            | `font-required`, `font-stack`                                              |

Notes on the choices:

- Engine honesty was verified against the player: only `group` and `text`
  pass `$styles` through `fromJSON` (`styles-ignored` is an error because the
  designed breakpoint never applies); only `group`, `text`, `image`,
  `qr-code` and `web` call `applyAnimations` (ignored animations are only
  decoration, so a warning). Every type except `group` dereferences `opts`.
- `gap` is a warning: three shipped system widgets (location demo, RSS news,
  stock ticker) use it, and Chrome 38 only loses the spacing.
- `malformed-binding` is an error: the player calls `resolveKey(key)`
  without checking, so a `switch` without a string `key` and a `cases`
  object, a `cond` without a string `key`, a `key` binding whose key is not
  a string, or a `list` `where` condition without a key throws. Bindings are
  recognised in the precedence of `resolveOption`; the object of a
  `switch`/`cond`/`list` is its spec (switch case labels are values to
  match, not operators), and only `when` and `context` are node-level
  bindings (`style`, `opts`, `editable`, `filter` hold one per entry), as in
  `TemplateBindings`.
- `switch-default` is an error: `@shape`/`@size` are undefined on old players,
  so a switch on them without `default` renders nothing exactly there.
- Weather-specific conventions (30 s chapter loops, the 4-layer budget per
  scene) are not generic and stay in `weather_widget_test.exs` / the docs.
- `unbound-data-key` only runs when a `data_schema` or sample data exists and
  checks the first path segment after `data.`.
- CSS checks read only what a style value can render: literals and the
  value-producing parts of bindings (`key` default, `switch` cases, `cond`
  then/else, `first`, `list` items/item/join, and a `fmt`'s literals and
  the `default` fallbacks it can reach (a `default` after one with a
  non-empty text never applies; other formatters may empty the value again),
  parsed with the fmt grammar (`parseFmt`,
  `TemplateBindings.segments/1`)), never key paths, formatter syntax or
  comparison operands. Whatever can resolve to nothing renders `""`, as in
  `resolveConcatBinding`: a key (unset or empty), a switch no case applies
  to, a missing `cond` branch and a `fmt` with a placeholder that can end
  empty (the whole fmt is then empty). Styles are the node's `style`, its
  `$styles` entries and the `style` of entries of the opts listed in a
  component's `optStyles` (layout `opts.containers[].style`). A `concat` or
  `fmt` renders every combination of its parts' candidates (generated
  lazily, stopping at `limits.cssCandidates`, 64, plus the k-th candidate of
  each part, cycling, so every candidate of every part is still checked past
  the cap). Switches on the same key pick the same case: the value is
  rendered once per combination of the cases (each label, or none) of the
  keys several switches read, and each such switch renders only its case.
  A key whose labels would push the combinations past 64 is left to pick
  cases independently (more texts, never fewer), and a list item's `$` keys
  are always independent (they read each element). Rendering stops when it
  would build more than `limits.renderedBytes` (2 MB) of text for one
  template, which reports `bindings-too-complex` instead of the walk's
  findings. So `["inline-gr", "id"]` is read as `inline-grid` and
  `["url(https://x/a#abcdef12", ")"]` as one URL. A value only known on the
  player (a key's value, a fmt placeholder) renders as `opaque` (U+FDD0, or
  `""`), unknown text that patterns never read as a token or a token
  boundary: `["#abcd", {fmt: "{x | default:'ef'}"}]` may become `#abcdef`,
  so it is not flagged, while `["#abcd", {key}]` is (an unset key renders
  `#abcd`) and `{fmt: "{size}px"}` is a px unit.
- Before matching, the text is ASCII-lowercased and `url(...)` (closed or
  not) and quoted strings are blanked, so URLs, data URIs and font names
  never look like `#rrggbbaa`, `var()` or `min()`. Patterns spell out ASCII
  token boundaries (`(^|[^0-9a-z_<opaque>-])var\(`) instead of `\b`, `\w`
  or `\d`, whose meaning differs between PCRE (Elixir) and JavaScript.
  Repeats inside a match are bounded (`rgb(` reads at most 100 characters
  up to its `)`), so a long text never costs quadratic time.
- A property ending in `*` in `rules.json` matches every property with that
  prefix (`grid*`, `animation*`, `margin-inline*`, ...). Besides the weather
  list, Chrome 38 drops individual transforms (`translate`, `rotate`,
  `scale`), unprefixed `animation-*` (Chrome 43) and `mask-*`, logical
  properties (`margin-inline-start`, `inset-block`, `inline-size`, ...),
  `-webkit-backdrop-filter`, `display: contents/flow-root`, unprefixed
  `min/max/fit-content` (Chrome 46; `-webkit-` works), space-separated
  `rgb()/hsl()`, `place-*` and `justify-content: space-evenly` (Chrome 59/60),
  unprefixed `writing-mode` and `column-*` multi-column properties (Chrome
  48/50; `-webkit-` works), `overflow: clip`, `env()`, `color-mix()`,
  `lab()/lch()/oklab()/oklch()/hwb()/color()` and `dvh`/`svh`/`lvh`/`vi`/`vb`/
  `cq*` units. Unprefixed `transform`, `transition` and flexbox work.
- A CSS value pattern with `properties` in `rules.json` only applies to those
  properties (`grid` to `display`, `sticky` to `position`), so a font named
  "Grid Sans" is fine.
- `video-in-list` counts the videos each list/scroller mounts at once
  against `limits.videoDecoders` (2): videos per item times mounted copies.
  Scrollers and lists mount many copies, except a single-page list
  (`activeOnly: true`, `pageSize: 1`), which mounts one page, or two while a
  `slide-left` transition slides the next page in (any transition text that
  can become `slide-left` once its unknown parts are filled, such as
  `slide-{options.dir}`, matched as a glob, not a regex). Every
  ancestor counts: a single-page list inside a scroller is still repeated.
- Params echo template values as given (any JSON); English messages print
  objects and arrays as JSON.

## Where it runs

- `Widget.changeset/2` adds the **errors** as `:template` errors, so
  package uploads, network packages, `widgets-loader` system widgets and
  `Widgets.create_widget/1` reject templates players cannot render. It only
  runs when the template changes.
- Upload responses (`POST /organizations/:id/widgets`, network packages)
  return the **warnings** with the binding warnings as `template_warnings`
  (`Validation.template_warnings/1`).
- `POST /dashboard/organizations/:id/widgets/validate` (body `widget_id` or
  `widget`, optional `data`) returns
  `{valid, errors, warnings, findings, truncated}` from
  `Validation.report/2`; at most 200 findings, errors first, whole findings
  within 80,000 bytes of JSON (MCP results are capped at 100,000), string
  params and node names cut to 500 characters, `truncated` when any were left out. Sample
  `data`, when given, is checked (it must be an object) unless the data
  schema is invalid. It runs every definition check of `Widget.changeset/2`,
  including field types (`Widget.cast_errors/1`) and the choices provider
  (`Widget.choices_provider_error/2`, which reads `meta`), so a valid
  definition saves; only the name is left to saving. Binding, field and
  schema problems use the same shape with rules `bindings`, `field`,
  `options-schema`, `data-schema` and `data` (`message_key`
  `widgetValidation.<rule>`). The MCP `validate_widget` tool maps to it.
- The MCP resource `castmill://docs/widget-authoring` is
  `priv/mcp/widget-authoring.md` plus `TemplateLint.rules_markdown/0`
  (components, rules, CSS lists generated from `rules.json`).
- The dashboard designer will import `@castmill/player/lint` for live
  feedback. The subpath is a separate Vite entry (`dist/lint.js`); it is not
  exported from `src/index.ts`, so devices never bundle it. Both entries
  share the fmt parser through a chunk (`dist/fmt-*.js`).

## Changing rules

1. Edit `rules.json` (severity, message, lists) or both implementations for
   new logic, keeping the traversal and rule order identical.
2. Add or update a case in `template-lint-cases.json`; every rule except
   `template-size` must appear in some case (both test suites check).
3. Run `MIX_ENV=test mix test test/castmill/widgets/template_lint_test.exs`
   (also asserts that every widget in the test database has no errors) and
   `yarn workspace @castmill/player build && npx mocha tests/template-lint.spec.ts`
   in `packages/player`.
4. A new error rejects existing widgets when their template next changes,
   and `widgets-loader` then skips the shipped JSON widgets (migrations write
   system widgets without the changeset): check every system widget first or
   make the rule a warning.

## Tests

- `packages/castmill/test/castmill/widgets/template_lint_test.exs`
- `packages/castmill/test/castmill/widgets/weather_widget_test.exs`
- `packages/castmill/test/castmill_web/controllers/mcp_controller_test.exs`
- `packages/player/tests/template-lint.spec.ts`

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
| structure | `unknown-type`, `children`, `missing-opts`, `opt-type`     | `unknown-key`, `unknown-opt`, `deprecated-type`                            |
| engine    | `styles-ignored`, `styles-shape`, `animation-shape`        | `animations-ignored`                                                       |
| css       | `css-unsupported` (grid, `var()`, `clamp/min/max()`, `#rrggbbaa`, `aspect-ratio`, `inset`, unprefixed `filter`, ...) | `css-degraded` (`gap`, `sticky`), `font-scale-unit` (px/rem/vw under `fontScale`) |
| bindings  | `malformed-binding`, `switch-default`, `filter-value`      | `unbound-data-key`                                                         |
| animation |                                                            | `animated-text`, `animation-transform-style`, `animation-property`, `animated-data-uri`, `perpetual-loop`, `one-shot-conditioned` |
| media     | `video-in-list`, `too-many-videos` (two decoders at most)  |                                                                            |
| text      |                                                            | `autofit-min-size`                                                         |
| size      | `template-depth` (64 levels of objects and arrays)         | `template-size` (240 KB of JSON)                                           |
| fonts     |                                                            | `font-required`, `font-stack`                                              |

Notes on the choices:

- Engine honesty was verified against the player: only `group` and `text`
  pass `$styles` through `fromJSON` (`styles-ignored` is an error because the
  designed breakpoint never applies); only `group`, `text`, `image`,
  `qr-code` and `web` call `applyAnimations` (ignored animations are only
  decoration, so a warning). Every type except `group` dereferences `opts`.
- `opt-type` is an error: a component's `optTypes` in `rules.json` lists
  the JSON type the player requires of a literal opt (a `qr-code`'s
  `content` must be a string, or `content.trim()` throws; the iterated
  `paginated-list`/`scroller` `items`, `layout` `containers` and
  `image-carousel` `images` must be arrays). Null and bindings always pass: a
  binding's value is only known on the player, so the `qr-code` treats any
  non-string result as no content, and iterated options resolve through
  `resolveArrayOption`, which renders any non-array as empty. A type
  `array of <type>s` also checks each entry of a literal array (no null or
  binding entries): `layout` `containers` and `zones` are `array of
  objects`, since the player reads `container.playlist` and `zone.rect`, and
  `image-carousel` `images` is `array of strings`, since the player builds a
  CSS `url()` from each; the player skips entries of another type in a bound
  array (`resolveArrayOption`'s `isItem` filter: `isPlainObject`, `isString`)
  and zones without an object `rect` (`isRenderableZone`). A `video` `url`
  must be a string (the player loads it as a media URL and treats any other
  bound value as no video). Bound `zones` render like literal ones (they
  resolve through `resolveArrayOption`).
- A component's `optStyles` maps an opt to the entry keys the player renders
  as style objects: a `layout` container's `style` and `rect`. Both are
  checked as CSS like a node's style, and the player resolves their
  bindings with the shared `resolveStyle` (a non-object style or rect is
  ignored). A rect sets `position: absolute` and only the sides
  (`width`, `height`, `top`, `left`) it gives override the style; its other
  keys are ignored, so `optStyles` lists the sides and only those are
  checked (`style: true` checks every property). `optOverrides` says the
  rect is set over the style (`rectToStyle`): when a container's rect is an
  object, its style's `position` and the sides the rect sets to a literal
  other than null never render, so they are not checked (a side the rect
  binds may resolve to nothing, so the style's is still checked).
- A component's `optItems` maps an opt the player resolves as an array
  (`resolveArrayOption`) to the only fields of its object entries that it
  resolves: a container's `playlist`, `rect` and `style`, a zone's
  `playlist`. Other entry fields (such as a container's `key`) are ignored,
  not bindings. The entries of every array the opt can resolve to are
  checked at their own paths: a literal array, or one a binding returns as
  is (switch cases, cond branches, the `first` entries up to one that
  cannot be empty — a switch with a `default` case or a cond with both
  `then` and `else` is empty only when one of its cases is —, a key's `default` when it is a literal array: the player
  returns a default as is, so a binding there is never resolved), so
  `{switch: {..., cases: {default: [{style: {inset: '0'}}]}}}` reports
  `.../switch/cases/default/0/style/inset`. A `list` without a string
  `join` reaches each literal its `item` can resolve to, else each of its
  literal `items` (`.../list/items/0/style/inset`); `concat` and `fmt`
  build a string and reach no literal array.
- A component's `optShadows` maps an opt to the opts the player reads
  instead when they are set (not null): a `layout` with `zones` (literal or
  bound) never reads its `containers`, so their type, bindings and CSS are
  not checked.
- Animations on a component that ignores them (`animations` not true, such
  as `video`) only report `animations-ignored`, whatever their shape: the
  player never reads them.
- `gap` is a warning: three shipped system widgets (location demo, RSS news,
  stock ticker) use it, and Chrome 38 only loses the spacing.
- `malformed-binding` is an error: the player calls `resolveKey(key)`
  without checking, so a `switch` without a string `key` and a `cases`
  object, a `cond` without a string `key`, a `key` binding whose key is not
  a string, or a `list` `where` condition without a key throws. Only what
  the player resolves is checked: `when`, a group's `context`, and the
  entries of `style`, of `$styles` styles and of the opts the component reads
  (ignored keys and opts only get their warning). A key or opt the player
  reads entry by entry instead of resolving it whole lists those entries in
  `rules.json` (`keyEntries`, `optEntries`: a text's `editable` `key`/`label`,
  its `autofit` sizes); other entries are not checked.
  Bindings are recognised in the precedence of `resolveOption`, and a binding
  only resolves the fields of its own kind: the object of a
  `switch`/`cond`/`list` is its spec (switch case labels are values to
  match, comparison operands are literal, a `where` condition only resolves
  its key, and a list's `items`/`where` are only read when they are arrays),
  and other operators beside it are ignored.
- `switch-default` is an error: `@shape`/`@size` are undefined on old players,
  so a switch on them without `default` renders nothing exactly there.
- Weather-specific conventions (30 s chapter loops, the 4-layer budget per
  scene) are not generic and stay in `weather_widget_test.exs` / the docs.
- `unbound-data-key` only runs when a `data_schema` or sample data exists and
  checks the first path segment after `data.`.
- CSS checks read only what a style value can render (ground truth:
  `resolveOption` in `binding.ts`): literals and the value-producing parts
  of bindings that can apply: a `key`'s literal default (`resolveBinding`
  returns the default as is, so a binding there never resolves), `switch`
  cases, the `cond` branches that can apply (`then` needs a comparison that
  can hold: `gte`/`gt`/`lte`/`lt`, else the first of `eq`/`neq`, and
  `eq: null` or an `eq` object or array never holds; a key reading a known
  literal list element picks its branch, as for a switch), the `first` entries up to the first one that
  cannot be empty, a `list`'s joined results, and a `fmt`'s literals and
  the `default` fallbacks it can reach (a `default` after one with a
  non-empty text never applies; other formatters may empty the value again,
  except that `trim`, `truncate` and the case formatters only empty a known
  text they rewrite to `""` (a non-empty array that prints `""` stays a
  value that prints `""` in the fmt, as does a placeholder that reads a
  literal `[]`, and any formatter empties it);
  `trim`, `truncate` with a whole length and the case formatters rewrite a
  known text exactly as the player does, while a number that `number`
  formats for the player's locale renders as `opaque` and `date` renders its
  pattern with `[literal]` and other text kept and each field token
  (`dateTokens`, the player's `DATE_TOKENS`) as `opaque`),
  parsed with the fmt grammar (`parseFmt`,
  `TemplateBindings.segments/1`)), never key paths, formatter syntax or
  comparison operands. Whatever can resolve to nothing renders `""`, as in
  `resolveConcatBinding`: a key (unset or empty), a switch no case applies
  to, a missing `cond` branch, an empty array or list, an invalid `fmt` and
  a `fmt` with a placeholder that can end empty (the whole fmt is then
  empty). Literals print as `String` prints them: an array comma-joined, an
  object that is not a binding as `[object Object]`; a non-empty array that
  prints `""` (`[""]`, `[null]`, `[[]]`) is still a list result, so its
  separator shows (`{items: ["#", [""], "de"], join: "abc"}` is `#abcabcde`)
  and `first` stops at it. A list renders its
  results joined with `join` (`,` without one, as an array prints): each
  element renders its `item` (or itself) in its place, so `{items: ["gr",
  "id"], join: ""}` is `grid`; empty results are left out, then the first
  `skip` dropped and at most `limit` kept, exactly as `resolveListBinding`
  does. `where` can leave out any element, sorting by an element key (`$`,
  `$.…`) puts the literal elements in the player's order when their keys
  are all known numbers or all known texts that cannot be dates (a missing
  key sorts as `""`; numbers compare as JavaScript doubles), else can put
  any element anywhere (any other sort key
  is one value for all elements, so the order stays), and a data list (`key`) can have any
  number of elements. An item's `$` keys read its literal element exactly
  when every step is an own key of a non-binding object (so a `default` there
  is unreachable), only the `default` when a step is neither an own nor an
  inherited (`inheritedKeys`, `Object.prototype`) key of one and the object
  has no own `__proto__` key (which `resolveDeep` turns into the copied
  element's prototype), else any text in the element. Every combination of the
  parts of a `concat`, `fmt` or list is rendered (parts with one text join
  once). A data list can print any sequence of its item's texts, and every
  window of a long sequence is also in the short sequence of the results it
  touches, so it renders the sequences whose text between the first and last
  result fits `limits.cssWindow` (27) characters, the one before a match and
  the rest of the separators around them. A trailing run of identical parts
  with several texts (a sorted list, many like elements) keeps only as many
  parts as
  `limits.cssWindow` (27) characters can touch, plus one, or 3 when the
  separator holds `cssBreak` (`,`, which no match holds after its first
  character) and no part has quotes or `url(`: no pattern reads more than
  that window, except a repeated class that can be empty (the arguments of
  `rgb()`), which fewer parts match too. Switches on the same key pick the
  same case, and keys that several key bindings or fmt placeholders read
  agree on being missing, empty or set: the value is rendered once per
  combination of those (at most `limits.cssCandidates`, 64; other keys stay
  independent, more texts, never fewer). A list item's `$` keys read each
  element, so they are assigned inside each element's scope, never from
  outside: switches on the same `$` key pick the same case for that element,
  a switch whose `$` key reads a known literal (a text, boolean, whole number,
  null or missing key) renders only the case `String(value)` picks (other
  literals, such as fractions or arrays, are assigned like unknown keys), and other
  `$` keys read twice stay independent. A key binding's `default` is literal
  data (the player returns it as is), not a binding. `number` keeps a known
  non-blank string (with no or 0-20 whole decimals), so it is not empty. For the whole style value
  (no text around it), a text that is still being built only keeps what a
  later part can change: the text up to its last `cssBreak` outside quotes,
  comments and `url(` is final, so it is checked on its own and the text goes on from
  there, and the content of an open `url(` with no quote or `)` yet is one
  character (it is blanked whatever follows). So a configurable gradient,
  shadow list or static map URL with many option keys renders a handful of
  texts per key instead of every combination. Rendering stops when it would
  build more than `limits.renderedBytes` (1 MB) of text for one template
  (each rendering also costs `limits.renderingCost`, 16 bytes, plus one per
  text it returns, so re-walking large literals is bounded too; finding the
  switches and keys a value reads costs a byte per value read, and a list
  finds them once for all its elements). Listing what layout containers and
  other opt items can resolve to has its own budget of the same size per
  template (one unit per outcome listed and per element a key step reads),
  so switch cases reading many list elements stay bounded; running out of it
  reports `bindings-too-complex` and lists the entries again without reading
  list elements (linear work), so the walk still checks their bindings and
  their errors still block saving. It then
  reports the warning `bindings-too-complex` instead of the CSS findings the
  walk rendered from bindings: the CSS of those bindings was not fully
  checked for Chrome 38, so that part does not block saving (it is not an
  error), and the author is asked to simplify them. No partial binding CSS
  result is reported, since it could miss a problem. The CSS findings of a
  style map whose entry is read from list elements give way too, since
  only a listing within the outcome budget reaches that map. Findings that
  never depend on the budget stay: unsupported property names, and the
  values of binding-free style values, which render as they are on a budget
  of their own (so a literal `display: "grid"` in a node's style or a
  literal container still blocks saving, wherever the budget ran out). Only
  the CSS rendering of bindings shares that budget: the structural,
  engine and binding checks still run and report their errors, and the
  values other checks render (a list's `transition`, an animated node's
  style) get a budget of their own, so where the CSS ran out never changes
  them. Running out of that own budget never touches the CSS budget state
  (no `bindings-too-complex`, no hidden CSS findings): the value then renders
  as `opaque`, read like any value only known on the player (a transition
  that may be `slide-left` counts two mounted pages, as an unknown key
  transition does). So `{concat: ["inline-gr", "id"]}` is read as `inline-grid` and
  `{concat: ["url(https://x/a#abcdef12", ")"]}` as one URL. A value only known on the
  player (a key's value, a fmt placeholder) renders as `opaque` (U+FDD0, or
  `""`), unknown text that patterns never read as a token or a token
  boundary: `{concat: ["#abcd", {fmt: "{x | default:'ef'}"}]}` may become `#abcdef`,
  so it is not flagged, while `{concat: ["#abcd", {key}]}` is (an unset key renders
  `#abcd`) and `{fmt: "{size}px"}` is a px unit.
- Before matching, the text is ASCII-lowercased and quoted strings,
  comments (read as a space) and `url(...)` (closed or not) are blanked, so
  URLs, data URIs, font names and comments never look like `#rrggbbaa`,
  `var()` or `min()`. One shared scanner (`cssTokens` in `rules.json`)
  reads them left to right, so whichever starts first wins:
  `display: /* grid */ flex` is not grid, while the `url(` in
  `font-family: "url(", var(--font)` is part of a string and `var()` is
  still flagged. A comment separates tokens, so `gr/**/id` is no `grid`
  and `/*;*/grid` is. Style keys are property names the player passes to
  `setProperty`: ASCII case-insensitive (`DISPLAY` is `display`) and never
  tokenized, so `inset/**/` or `dis/**/play` is no property. A backslash escapes the
  next character, as in CSS: `"Foo\" min("` is one string and `url(a\)b)`
  one URL, and a string still open at the end of the value runs to the
  end (`"Foo min(` is one string). Patterns spell out ASCII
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
  A group with a literal `limit` mounts at most that many children, so it
  counts the videos of its `limit` children with the most videos.
  Siblings that can never show together count as alternatives: when their
  `filter` entries, or a `when` that is only a `cond` on `eq` with a
  present `then` and an absent `else`, need the same key to equal different
  scalar values, only the worst value counts (for each such key, and the
  key that shows fewest wins). Anything else, such as other bindings or
  comparisons, is summed. A node's videos also need what every child with
  videos needs of the template config or globals (not of the context, `$`),
  so three groups that each hold one video filtered on a different
  `options.mode` count as one video. Siblings share their group's context, while list
  and scroller copies each have their own item, so copies are still
  multiplied.
  Scrollers and lists mount many copies, except a single-page list
  (`activeOnly: true` and one item per page: a literal `pageSize` the player
  rounds down to 1, or none, which pages `activePageSize` items as the
  player's `ACTIVE_PAGE_SIZE` does; a bound `pageSize` counts as many), which
  mounts one page, or two while a
  `slide-left` or `fade` transition brings the next page in (any transition
  text that can become either once its unknown parts are filled, such as
  `slide-{options.dir}`, matched as a glob, not a regex). Every
  ancestor counts: a single-page list inside a scroller is still repeated.
- `too-many-videos` applies the same count to every node, so the whole
  template shares the two decoders: two sibling `slide-left` single-page
  lists of one video each (four while both slide), or a background video
  next to one (three), are errors. A background video beside a single-page
  list without `slide-left`, or two videos side by side, fit. Videos under
  an overflowing list or scroller report `video-in-list` instead, and while
  any `video-in-list` remains `too-many-videos` is left out, so one cause is
  reported once. The `layout` component counts no videos: its zones play
  separate playlists the template cannot see, so zone videos are not
  counted (the player's decoder budget still applies at runtime).
- `template-depth`: the checks recurse once per level of objects and arrays
  (nodes, option values, bindings, styles), and a JavaScript call stack
  overflows long before 240 KB of nesting. Both implementations measure the
  template's depth first, iteratively in TypeScript, and a template deeper
  than `limits.templateDepth` (64; real widgets use about 13) gets only this
  error plus the size and font checks, never an exception.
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
   `template-size` and `template-depth` (generated templates, tested in both
   suites) must appear in some case (both test suites check).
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

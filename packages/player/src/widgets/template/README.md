# Generic Template Widget

This widget is a generic template widget that can be used to create new widgets. It is divided into two parts:
a **data model** and a **view**. The data model defines how the data is supposed to arrive at the widget, and the
view takes care of rendering the data.

The widget supports several smart components that can be used to create resolution-independent widgets.

Templates must also play on Chrome 38 / old WebOS players. `lintTemplate` (`@castmill/player/lint`, mirrored by
`Castmill.Widgets.TemplateLint`) checks a template against the engine and those players; keep its rule table
(`lint/rules.json`) in sync when a component gains options or starts honouring `$styles`/`animations`. See
`agents/systems/WIDGET-TEMPLATE-LINT.md`.

## Data Model

### Formatting

Integrations deliver raw values (numbers, ISO 8601 dates, arrays of objects). Templates format them with the
`fmt`, `list` and `first` bindings below; the formatters live in `format/`. See
`agents/systems/TEMPLATE-VALUE-FORMATTING.md` for the design.

### Time-phased data (`$at`)

An integration can send values that change at known instants, so the screen switches on time without a refetch
(the weather widget turns to day at sunrise this way):

```json
{
  "is_day": 0,
  "$at": [
    { "from": 1765697100000, "set": { "is_day": 1, "hours[0].glyph": "data:…" } },
    { "from": 1765719000000, "set": { "is_day": 1, "phase": "dusk" } }
  ]
}
```

- `from` is an instant in epoch milliseconds (not a local time, so devices in another time zone agree).
- The entry with the latest `from` that has passed applies over the payload; entries do not stack. Before the first
  one the payload is used as sent.
- `set` maps paths relative to `data` (dots and `[n]` indexes, whose parents must exist) to values. A value
  `{ "key": "data.…" }` copies another value of the payload (e.g. a glyph variant it already carries).
- Every config binding, `filter` and `when` reads the result, re-evaluated on the minute tick of `@now`; list
  items (`$.…`) come from it too. Only the touched objects are copied, once per entry.
- Players without this support ignore `$at` and show the payload. Implementation: `data/timed.ts`.

## Bindings

Bindings allow templates to dynamically resolve values from configuration, data, or context. The template system
supports several binding types that enable flexible, data-driven widget configurations.

### Simple Binding

The basic binding resolves a value from a key path. The key can reference `options.*`, `data.*`, or context values (`$.*`).

```json
{
  "key": "options.title",
  "default": "Default Title"
}
```

**Key Path Prefixes:**

- `options.*` - Static configuration values
- `data.*` - Dynamic data from APIs/webhooks
- `$.*` - Current iteration context (used within lists)

### Switch Binding

Selects a value based on matching a key against predefined cases. Similar to a switch statement in programming.

```json
{
  "switch": {
    "key": "$.direction",
    "cases": {
      "up": "#00C853",
      "down": "#FF1744",
      "default": "#9E9E9E"
    }
  }
}
```

**Use Cases:**

- Map status codes to colors
- Select icons based on category
- Choose layouts based on data type

### Conditional Binding

Selects a value based on numeric comparisons. Supports `gte`, `gt`, `lte`, `lt`, `eq`, and `neq` operators.

```json
{
  "cond": {
    "key": "$.change",
    "gte": 0,
    "then": "#00C853",
    "else": "#FF1744"
  }
}
```

**Supported Operators:**

- `gte` - Greater than or equal (≥)
- `gt` - Greater than (>)
- `lte` - Less than or equal (≤)
- `lt` - Less than (<)
- `eq` - Equals (===)
- `neq` - Not equals (!==)

**Use Cases:**

- Color positive/negative values differently
- Show/hide elements based on thresholds
- Format values based on magnitude

### Concat Binding

Concatenates multiple values (resolved bindings or literals) into a single string. Useful for appending units
to numeric values or building dynamic strings.

```json
{
  "concat": [{ "key": "options.ticker_height", "default": 5 }, "vh"]
}
```

With `ticker_height = 8`, this resolves to `"8vh"`.

**Use Cases:**

- Append CSS units to numeric option values (e.g., `vh`, `vw`, `em`, `px`)
- Build dynamic URLs or paths
- Compose formatted strings from multiple data sources

**Example: Resolution-Independent Stock Ticker**

The Stock Ticker widget demonstrates a common pattern for resolution-independent sizing:

```json
{
  "type": "scroller",
  "style": {
    "height": "100%",
    "width": "100%",
    "font-size": {
      "concat": [{ "key": "options.ticker_height", "default": 5 }, "vh"]
    }
  },
  "opts": {
    "gap": {
      "concat": [{ "key": "options.item_gap", "default": 3 }, "em"]
    }
  }
}
```

This pattern uses:

- **`vh` for font-size**: The base font-size scales with viewport height
- **`em` for gap**: Gap scales proportionally with font-size (which is in vh)
- **Percentage for dimensions**: Container fills available space

This approach ensures all internal elements scale proportionally based on screen height,
while numeric options (like `ticker_height: 5`) remain user-friendly without requiring
users to understand CSS units.

### Format Binding (`fmt`)

A text with placeholders: `{path | formatter:arg | …}`. If any placeholder is empty (missing value, `null`,
`""`), the whole text is `""`, so units next to a missing value disappear. `{{` and `}}` are literal braces.

```json
{ "fmt": "{data.price | number} kr" }
{ "fmt": "{$.start | date:'D/M'} kl.{$.start | date:'HH'}-{$.end | date:'HH'}" }
```

Paths are the same as `key`: `data.…`, `options.…`, `$.…` (or `$`, the current item), and `@global`
(`@now` is the current time and re-evaluates every minute; `@locale` is the playlist's locale).

| Formatter | Result |
|---|---|
| `number[:decimals[:group[:decimal]]]` | Grouped digits; `decimals` is a count or `auto` (default). Separators default to the locale's. |
| `date:pattern[:locale]` | Tokens `YYYY YY M MM MMM MMMM D DD d ddd dddd H HH h hh m mm A`; `[text]` is literal. |
| `timed` | The date, or empty if its time is midnight. |
| `upper`, `lower`, `capitalize`, `trim` | Text changes. |
| `truncate:n` | At most `n` characters, then `…`. |
| `default:'x'` | `x` when empty, so the text is never emptied by this placeholder. |

Dates without an offset are local wall-clock times. Day/month names and number separators are bundled for
en, es, sv, de, fr, zh, ar, ko and ja (no `Intl` needed on Chrome 38). The locale is the template's
`options.locale`, else the playlist's `locale` (the organization's display locale), else `en`.

Plain strings are never parsed: always wrap format texts as `{"fmt": …}`. The server rejects invalid
bindings when a widget is created and warns about plain strings that look like format texts.

### List Binding (`list`)

Builds a list from an array: `where` → `sort` → `item` → drop empty results → `skip` → `limit` → `join`.

```json
{
  "list": {
    "key": "data.viewings",
    "where": [{ "key": "$.end", "gte": "@now" }],
    "sort": "$.start",
    "limit": 2,
    "item": { "fmt": "{$.start | date:'D/M'} kl.{$.start | date:'HH'}" },
    "join": ", "
  }
}
```

- `key` (a path) or `items` (a literal array whose elements may contain bindings).
- `where`: conditions with one of `eq`, `neq`, `gt`, `gte`, `lt`, `lte` or `present: true`. `@now` compares
  dates as instants.
- `sort` (a path) with optional `desc: true`; `skip` (leave out the first results); `limit`; `join`
  returns a string, otherwise an array.

Because empty results are dropped before `limit`, `items` + `where: [{ "key": "$.value", "present": true }]` +
`limit: 5` shows "the first five facts that have a value".

### First Binding (`first`)

The first value that is not empty. Use it for fallbacks and optional parts:

```json
{ "first": [{ "key": "options.price_text" }, { "fmt": "{data.price | number} kr" }, "PÅ BEGÄRAN"] }
```

### Nested Bindings

All binding types support nested bindings. The values inside `cases`, `then`, `else`, and `concat`
arrays can themselves be bindings:

```json
{
  "switch": {
    "key": "$.type",
    "cases": {
      "stock": { "key": "options.stockColor" },
      "crypto": { "key": "options.cryptoColor" },
      "default": "#333333"
    }
  }
}
```

## Components

### List

Iterates over data arrays to create repeated elements (menus, schedules, feeds).

`paginated-list` shows the items page by page. By default it mounts every page and cross-fades
between them. With `opts.activeOnly: true` (`active-pages.tsx`) it mounts only the current page,
on a page-local timeline, which lists of videos require. Active-only lists also support:

- `pageDuration: "auto"`: each page lasts as long as its timeline (e.g. an image carousel's
  photos), measured when the page is ready; untimed pages last 10 s and unseen pages are
  estimated from the average of measured ones. The list's timeline item is updated as pages are
  measured, keeping the current page in place.
- `resume: true`: the page to continue from is remembered per list name and widget options, so a
  list longer than its playlist item continues on the next play (also when the same mounted
  widget is played again from the start).
- `transition: "slide-left"` with `transitionDuration` (seconds, default 1): the next page is
  mounted hidden 3 s before it is due and slides in once ready. Seeking cuts instead, except
  right after playback paused at a page boundary: a sole playlist item looping back to its start
  continues with the transition into the first page.
- `transition: "fade"`: the current page fades out over the last 40% of `transitionDuration`
  before its time is up, then the next one fades in over the rest, so the two never overlap. The
  last page only fades out when the list loops back to its first page (`loopPlaylistItem`).
  Players without it cut.

### Group

Container for organizing multiple components with shared styling.

A group can set the context of its children with `context`, any binding. Its children then bind to
that value with `$.` paths, the same way list items bind to their item. This lets one layout be
rendered both on its own and as the item of a list:

```json
{
  "type": "group",
  "context": { "key": "data.listing" },
  "components": [{ "type": "text", "opts": { "text": { "key": "$.address.street" } } }]
}
```

The group's own `filter` and `$styles` are still resolved with the outer context.

A group can show only its first visible children with `opts.limit` (a number or a binding). Children
hidden by `filter` or `when` don't count, so a group of facts can show "the first 5 facts that have a
value":

```json
{
  "type": "group",
  "opts": { "limit": 5 },
  "components": [
    { "type": "text", "when": { "key": "$.price" }, "opts": { "text": { "concat": [{ "key": "$.price" }, " kr"] } } },
    { "type": "text", "when": { "key": "$.fee" }, "opts": { "text": { "concat": [{ "key": "$.fee" }, " kr/mån"] } } }
  ]
}
```

### Sizes: use `em`

Templates can opt into a base font size that follows their rendered size by setting
`"fontScale": true` on the root template component. It is 10px for a 1920×1080 widget,
scaled by the smaller of the width and height ratios (a 960×540 zone gets 5px, a 1080×1920
portrait widget 5.625px), and updated on resize. Without this option, existing templates
keep their previous font baseline. For opted-in templates, size fonts, boxes, paddings and
borders in `em` (or `%` of the parent) so a design looks the same in any player region,
layout zone or dashboard preview. Avoid `px`, `rem` and viewport units (`vw`, `vh`, `vmin`):
they don't follow the widget's size.

### Responsive compositions: `@shape` and `@size`

`fontScale` templates can also change their composition with two reactive globals, which
follow every resize (including one that keeps the base font, such as 1920×1080 to 3840×1080):

| global   | value       | when (r = width / height of the widget)                         |
| -------- | ----------- | --------------------------------------------------------------- |
| `@shape` | `portrait`  | r < 0.8                                                         |
|          | `square`    | 0.8 ≤ r < 1.3                                                   |
|          | `landscape` | 1.3 ≤ r ≤ 2.4                                                   |
|          | `wide`      | 2.4 < r ≤ 4                                                     |
|          | `ultrawide` | r > 4                                                           |
| `@size`  | `compact`   | the base font is under 4px (smaller than about 768×432 at 16:9) |
|          | `regular`   | otherwise                                                       |

Use them anywhere a key is read, typically in `$styles` filters and `when` switches:

```json
{
  "type": "group",
  "style": { "position": "absolute", "left": "0", "width": "50%", "height": "100%" },
  "$styles": [
    { "filter": { "@shape": "portrait" }, "style": { "width": "100%", "height": "40%" } },
    { "filter": { "@size": "compact" }, "style": { "width": "60%" } }
  ],
  "when": { "switch": { "key": "@size", "cases": { "compact": false, "default": true } } }
}
```

Both are undefined without `fontScale`, before the widget has a size and on older player
builds, so `switch` falls back to `cases.default` and filtered `$styles` do not apply. Make the
unfiltered style and the `default` cases your main (landscape) composition, so it renders
everywhere when the globals are missing. The values are computed from the size the template
already observes (no new browser APIs), so they also work on legacy players.

Previews follow the screen, not their own size: a dashboard preview passes
`screenScale: previewScreenScale(() => element)` in the player globals, which treats the
preview as a screen with a 1080 px short side (1920×1080, 1080×1920, or 5760×1080 for a 16:3
bar). `@size` then reflects the size the widget would have on that screen, so a small preview
of a full-screen item stays `regular` and a preview shows the same design as the device, also
for ultrawide bars. Pass the real screen size as the second argument when it is known. Layout
zones inside a preview inherit the scale. Devices leave `screenScale` unset (1). `@shape` only
depends on the aspect ratio and is unaffected.

### Preview time

Templates whose content animates in look empty at 0:00. Set `previewTime` (milliseconds) on
the template root to the moment the design has settled:

```json
{ "type": "group", "name": "root", "fontScale": true, "previewTime": 2500, "components": [] }
```

A dashboard preview that is paused (it passes `showPreviewFrames` in the player globals) then
shows that frame while the item is parked at its start, without moving the playback position:
pressing play still starts at 0 with the entrance. Devices never set `showPreviewFrames`, and
the value is ignored when it is not before the item's end.

### Designer node ids

The widget designer edits drafts whose template nodes carry a stable `$id`. Its preview sets the
`designer: true` player global; the player then puts `data-cm-id="<$id>"` on the root element of
every rendered component (each repeated list or scroller item gets its template node's id), so
the designer maps clicks and selections between the DOM and the template exactly. Without the
global (devices, playlist previews) nothing is added, and published templates have no `$id`s.

### Fonts

A widget's `fonts` (`[{ "name", "url" }]`) must all load before it renders; a failed font blocks
the item. Mark a font as an enhancement with `"optional": true`: if it fails to load, the player
logs a warning and renders with the fallback families of the `font-family` stack (for example
`"MyNumerals, 'Roboto Condensed', 'Arial Narrow', sans-serif"`). Older player builds ignore the
flag and still block on a failure.

A root-relative font URL (e.g. `/widgets/weather/fonts/numerals.woff2`) loads from the origin of
the `baseUrl` player global, the Castmill server, so it also works for widgets in layout zones and
on pages served from another origin (devices, dashboard previews). Without `baseUrl` it loads from
the page's own origin; absolute, protocol-relative and `data:` URLs are used as they are.

### Visibility: `filter` and `when`

Any component can declare:

- `filter`: an object of key paths and the values they must equal (`{ "data.status": "sold" }`).
- `when`: any binding; the component renders only when it resolves to a present value, i.e. not
  `null`, blank text, `false`, `0`, `NaN` or an empty list.

A component renders when both pass.

### Text

Displays text content with support for autofit sizing.

An `editable` attribute lets users replace the text per playlist item from the dashboard preview:

```json
{
  "type": "text",
  "name": "price",
  "opts": { "text": { "fmt": "{data.price | number} kr" } },
  "editable": { "key": "price", "label": "Price", "max_length": 40 }
}
```

The item's `options.overrides[key]` is `{ "text": "…" }` (shown exactly as typed: no `fmt`, formatters,
literals or `first` fallbacks apply, while styles and autofit still do) or `{ "hidden": true }` (empty
text that keeps its box). `key` and `label` can be bindings, e.g. `{ "fmt": "fact.{$.id}" }` for texts
inside lists. See `agents/systems/IN-PLACE-TEXT-EDITING.md`.

`opts.autoscroll` (with `opts.autofit`) keeps long texts readable: the text
shrinks to fit, but never below `autoscroll.minSize` (em). Past that it stays at
`minSize` and glides upwards with faded edges instead:

```json
{
  "type": "text",
  "name": "description",
  "opts": {
    "text": { "key": "$.description" },
    "autofit": { "maxSize": 3 },
    "autoscroll": { "minSize": 2, "speed": 1, "delay": 3, "hold": 3, "duration": 12 }
  }
}
```

It waits `delay` seconds, scrolls at `speed` em/s (faster if needed to end
`hold` seconds before `duration`, the seconds the text is on screen) and holds
the end. `fade` is the faded edge in em (default 1.5). The scroll is a
decorative timeline item, so it never changes how long the text is shown.
Players without `autoscroll` ignore it and shrink the text until it fits.

### Image

Displays static or dynamic images with customizable sizing.

`opts.motion` adds slow screensaver motion (Ken Burns): `true` (a random
effect per item), an effect name (`zoom-in`, `zoom-out`, `pan-left`, `pan-right`, `pan-up`, `pan-down`,
`ken-burns`, `random` or `none`) or `{ effect, scale? }`, with bindings
allowed for the whole value or each field. The image is then drawn on an inner
`data-motion` layer clipped by the component. The motion covers the display time
(the widget's fixed duration, else the image's `duration`) at a constant
speed, and runs on for half of it while the item transitions out, so a
slideshow never stands still between images. It is a decorative timeline item, so it never changes how long the image, its group
or a page is shown. Inside a paginated list or scroller it lasts the image's
`duration`.

The motion itself lives in `motion.ts` and is generic: `resolveMotion` reads
the option, `motionKeyframes`/`motionAnimation` build the preset, and
`applyMotion(timeline, element, motion, durationMs)` adds it to a component's
`Timeline` as a decorative, coasting item (seekable, not counted in
`Timeline.duration()`, and kept running when playback ends or wraps until the
next seek, play or stop) and returns a cleanup. Any component
can reuse it; its target must be clipped with `overflow: hidden`. Only
transforms are animated, which keeps it cheap on Chrome 38 players.

### Video

Plays video content with optional looping and controls.

### Layout

Embeds other playlists or widget compositions within a template.

### QR Code

Generates QR codes from dynamic or static data. Content is encoded as UTF-8
by the `qrcode` package; `errorCorrectionLevel` accepts `L`, `M` (default), `Q`
or `H`.

### Scroller

Creates horizontally or vertically scrolling content with configurable speed and direction.

`speed` is in px per second (default 100). `emSpeed` is in em of the
scroller's font size per second, so the scroll keeps the same pace on every
screen size; it overrides `speed`, and players without it use `speed`, so set
both.

## Type Guards

The binding system provides type guards for checking binding types:

- `isBinding(value)` - Checks for simple key bindings
- `isSwitchBinding(value)` - Checks for switch bindings
- `isConditionalBinding(value)` - Checks for conditional bindings
- `isConcatBinding(value)` - Checks for concat bindings
- `isFmtBinding(value)`, `isListBinding(value)`, `isFirstBinding(value)` - Check for formatting bindings
- `isAnyBinding(value)` - Checks if value is any type of binding

## Resolution Functions

- `resolveBinding(binding, config, context, globals)` - Resolves simple bindings
- `resolveSwitchBinding(binding, config, context, globals)` - Resolves switch bindings
- `resolveConditionalBinding(binding, config, context, globals)` - Resolves conditional bindings
- `resolveConcatBinding(binding, config, context, globals)` - Resolves concat bindings
- `resolveFmtBinding`, `resolveListBinding`, `resolveFirstBinding` - Resolve formatting bindings
- `resolveOption(option, config, context, globals)` - Universal resolver that handles all binding types

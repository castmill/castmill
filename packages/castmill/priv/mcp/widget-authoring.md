# Castmill widget authoring

How widget templates work, and the rules `validate_widget` checks. Templates
run on every player, including Android 5.1 (Chrome 38) and old WebOS
displays, so a template that renders in a modern browser is not necessarily
valid. Validate every definition with `validate_widget` before saving it:
errors block saving, warnings degrade rendering on some players.

## Widget definition

A widget has a `template` (the root component, usually a `group`), an
`options_schema` (what users configure), a `data_schema` (what an integration
or feed provides; its defaults are merged under every payload), `fonts`
(`[{name, url, optional}]`) and `translations`.

Root-only template keys:

- `fontScale: true`: the root gets a base font of `10px × min(w/1920, h/1080)`.
  Size everything in `em` (or `%`) of that base so a design looks the same in
  any zone or preview. It also enables the `@shape` and `@size` globals.
- `previewTime` (ms): the frame a paused dashboard preview shows.

Every node has `type`, `name`, `style` (inline CSS map, kebab-case keys),
`filter`, `when`, `animations` and `opts`. Groups add `components` and
`context`; lists and scrollers have exactly one child `component`. Text nodes
may be `editable`. The component table below lists each type's `opts`.

## Bindings

Any `opts` value and any `style` value may be a binding:

- `{"key": "options.title", "default": "…"}`: a path into `options.…`,
  `data.…`, `$.…` (the list item or group `context`) or `@global`
  (`@now`, `@locale`, `@shape`, `@size`, `@target`). The default applies
  only when the key is missing.
- `{"switch": {"key": …, "cases": {"value": result, "default": result}}}`:
  always include `default` (old players have no `@shape`, unknown values
  happen).
- `{"cond": {"key": …, "gte": 3, "then": …, "else": …}}` (also `gt`, `lte`,
  `lt`, `eq`, `neq`).
- `{"concat": [binding, "em"]}`: the usual way to attach units.
- `{"fmt": "Price {data.price | number:2} kr"}`: formatters `number`, `date`,
  `timed`, `upper`, `lower`, `capitalize`, `trim`, `truncate:n`,
  `default:'x'`; `{{`/`}}` are literal braces.
- `{"list": {"key": "data.items", "where": [...], "sort": …, "limit": n}}` and
  `{"first": [b1, b2, "literal"]}`.

## Visibility and breakpoints

- `filter` and `$styles[].filter` are maps of path → value compared with
  strict equality (AND only, no operators): `{"@shape": "portrait"}`.
- `when` is any binding; the node renders when the result is present (not
  null, false, 0, blank or empty).
- `$styles: [{filter, style}]` refine `style` in order (later wins). Only
  `group` and `text` apply them: wrap other components in a group.
- `@shape` (portrait < 0.8 ≤ square < 1.3 ≤ landscape ≤ 2.4 < wide ≤ 4 <
  ultrawide) and `@size` (compact below a 4px base font, else regular) exist
  only with `fontScale`. Make the unfiltered style the landscape composition.

## Motion

`animations: [{init, keyframes: [{from|to|set: vars}], start, decorative,
coast}]` (GSAP vars; `duration`/`delay` in seconds, `start` in ms). Animate
wrapper groups, not text; animate transforms and opacity only; endless loops
are `{init: {repeat: -1}, coast: true}` without `start` or `repeatDelay`;
keep one-shot entrances off nodes under `when`/`filter`. Image `opts.motion`
is a ready-made Ken Burns effect.

## Durations and units

Milliseconds: image/web/qr-code `duration`, animation `start`, `previewTime`.
Seconds: `pageDuration`, `imageDuration`, `transitionDuration`, keyframe
`duration`/`delay` and the `display_duration` option. Scroller `speed` is px/s.

## Old players

- Flexbox with margins (no `gap`), `flex-shrink: 0` on fixed boxes, absolute
  positioning in `%`/`em`, `rgba()` colours, static gradients, 2D transforms.
- Text autofit needs a box of known size; use `white-space: nowrap` for one
  line. Do not use `autofit.minSize`.
- Two video decoders at most: videos in lists need a `paginated-list` with
  `activeOnly: true` and `pageSize: 1`.
- Mark fonts `optional: true` and end every `font-family` with a generic
  family; a required font that fails blocks the item.

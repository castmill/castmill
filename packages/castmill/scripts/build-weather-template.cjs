#!/usr/bin/env node
/*
 * Builds the template of the "weather" system widget (Thermochrome design).
 *
 * The template is plain JSON for the player's template engine. It is
 * generated, not hand-written, because it repeats structures (hour and week
 * columns, light/deep art variants, panel rects with RTL twins) and because
 * the art is inlined from priv/static/widgets/weather/art/hero/*.svg as
 * base64 data URIs (no network, works offline and on every player origin).
 *
 * Writes two identical files:
 *   - priv/repo/migrations/data/20261214170000_weather_template.json
 *     (frozen input of the migration that installs the template; earlier
 *     migrations keep their own frozen copies)
 *   - ../player/tests/fixtures/weather-template.json (rendered by player specs)
 *
 * Usage: node packages/castmill/scripts/build-weather-template.cjs [--check]
 *   --check  exits 1 if the files on disk differ from a fresh build.
 *
 * Design rules (see agents/systems/WEATHER-WIDGET.md):
 *   R1 every timed loop is {init:{repeat:-1}, coast:true}; non-decorative
 *      loops last exactly 30 s (asserted by loop30()).
 *   R2 one-shot entrances only on hero bands, the stage pop wrapper, the slab
 *      and the colophon (none has a `when`/`filter` in its ancestor chain).
 *   R3 texts are never animated; wrapper groups are.
 *   R4 GSAP never animates an element with a data-bound `transform`.
 *   R5 every `switch` has `cases.default`.
 * The CSS stays inside what a Chrome 38 (Android 5.1 / old WebOS) player
 * renders: flexbox with margins, absolute positioning in %/em, rgba, static
 * gradients, 2D transforms and opacity only.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const CASTMILL = path.resolve(__dirname, '..');
const ART_DIR = path.join(CASTMILL, 'priv/static/widgets/weather/art/hero');
const OUTPUTS = [
  path.join(
    CASTMILL,
    'priv/repo/migrations/data/20261214170000_weather_template.json'
  ),
  path.join(CASTMILL, '../player/tests/fixtures/weather-template.json'),
];

// ---------------------------------------------------------------------------
// Binding helpers

/** A switch binding; `def` becomes `cases.default` (R5). */
const sw = (key, cases, def) => ({
  switch: { key, cases: Object.assign({}, cases, { default: def }) },
});
const key = (k, def) =>
  def === undefined ? { key: k } : { key: k, default: def };
const cat = (...parts) => ({ concat: parts });
const pct = (k, def = 0) => cat(key(k, def), '%');

/**
 * A condition for `when`: true when `key` resolves to one of the values
 * mapped to true; `def` applies to missing and unlisted values.
 */
const is = (k, map, def) => ({ k, map, def });
/** Nests conditions into switches that resolve to true only if all hold. */
const and = (conds) => {
  if (!conds.length) return true;
  const [first, ...rest] = conds;
  const cases = {};
  for (const value of Object.keys(first.map)) {
    cases[value] = first.map[value] ? and(rest) : false;
  }
  return sw(first.k, cases, first.def ? and(rest) : false);
};

const DAY = is('data.is_day', { 0: false }, true);
const NIGHT = is('data.is_day', { 0: true }, false);
// Dawn and dusk (around sunrise and sunset): clear skies show the sun on the
// horizon instead of the full sun or the moon. The fetcher's `$at` switches
// `phase` and `is_day` on the player's clock.
const TWILIGHT = is('data.phase', { dawn: true, dusk: true }, false);
const CLEAR_SKY = sw(
  'data.condition_key',
  { clear_sky: false, mostly_clear: false },
  true
);
/** True except for clear skies at dawn and dusk. */
const NOT_CLEAR_TWILIGHT = sw(
  'data.phase',
  { dawn: CLEAR_SKY, dusk: CLEAR_SKY },
  true
);
const MOVING = is('options.motion', { still: false }, true);
const STILL = is('options.motion', { still: true }, false);
const FULL_MOTION = is('options.motion', { calm: false, still: false }, true);
const REDUCED_MOTION = is('options.motion', { calm: true, still: true }, false);
const FREEZING = is('data.freezing', { 1: true }, false);
const NOT_FREEZING = is('data.freezing', { 1: false }, true);
const HAIL = is('data.hail', { 1: true }, false);
const NO_HAIL = is('data.hail', { 1: false }, true);
const REGULAR = is('@size', { compact: false }, true);

/**
 * `when` over `data.condition_key`: `scenes` maps a condition key (or
 * "default", used for missing and unknown keys) to the extra conditions
 * that must hold in that scene.
 */
const CONDITION_KEYS = [
  'clear_sky',
  'mostly_clear',
  'partly_cloudy',
  'overcast',
  'fog',
  'drizzle',
  'rain',
  'snow',
  'rain_showers',
  'snow_showers',
  'thunderstorm',
  'weather_unavailable',
];
const whenScene = (scenes, extra = []) => {
  const cases = {};
  // With a "default" scene, every other known key must be listed as false,
  // so that only missing and unknown keys reach the default.
  if (scenes.default) for (const scene of CONDITION_KEYS) cases[scene] = false;
  for (const scene of Object.keys(scenes)) {
    if (scene !== 'default') cases[scene] = and(scenes[scene].concat(extra));
  }
  return sw(
    'data.condition_key',
    cases,
    scenes.default ? and(scenes.default.concat(extra)) : false
  );
};

// The story needs the new data contract (`v`), full content and a regular
// size; each panel then picks its shapes.
const storyWhen = (shapes) =>
  sw(
    'data.v',
    {
      2: sw(
        'options.content',
        { now: false },
        sw('@size', { compact: false }, sw('@shape', shapes.cases, shapes.def))
      ),
    },
    false
  );

// ---------------------------------------------------------------------------
// Palette (spec §2.1)

const BANDS = {
  frigid: ['#3B2A8C', '#FFFFFF', '#C9B8FF', '#150E3A', '#EDE8FF', '#A897FF'],
  freezing: ['#DCE9F7', '#0B1B3A', '#2F5BFF', '#0A1F3D', '#DCE9F7', '#7FB0FF'],
  cold: ['#1F45C8', '#FFFFFF', '#8FD3FF', '#0B1C55', '#FFFFFF', '#6FA8FF'],
  mild: ['#0E7C6B', '#FFFFFF', '#C8F56A', '#06332E', '#FFFFFF', '#8FE3C8'],
  // Warm nights use a deep mulberry: a deep saffron reads as drab brown.
  warm: ['#FFB81C', '#1A1300', '#B4380A', '#34162E', '#FFE2A8', '#FFB81C'],
  hot: ['#D33A0B', '#FFFFFF', '#FFD23F', '#3D1206', '#FFD9C7', '#FF7A45'],
  scorching: ['#A3101A', '#FFFFFF', '#FFC93C', '#2E0408', '#FFD0D0', '#FF5A5F'],
};
const COLUMN = {
  dayGround: 0,
  dayInk: 1,
  dayAccent: 2,
  nightGround: 3,
  nightInk: 4,
  nightAccent: 5,
};
const BRAND = {
  ground: '#0B0F1A',
  ink: '#F5F7FA',
  accent: key('options.accent', '#FFB81C'),
};

/** A switch over `bandKey` picking one palette column; mild is the default. */
const byBand = (column, bandKey = 'data.band') => {
  const cases = {};
  for (const band of Object.keys(BANDS)) {
    if (band !== 'mild') cases[band] = BANDS[band][COLUMN[column]];
  }
  return sw(bandKey, cases, BANDS.mild[COLUMN[column]]);
};
/** Theme, then day/night, then band (spec §2.1). */
const palette = (day, night, brand) =>
  sw(
    'options.theme',
    { brand, night: byBand(night) },
    sw('data.is_day', { 0: byBand(night) }, byBand(day))
  );

const GROUND = palette('dayGround', 'nightGround', BRAND.ground);
const INK = palette('dayInk', 'nightInk', BRAND.ink);
const ACCENT = palette('dayAccent', 'nightAccent', BRAND.accent);

// Art colour variant: the fetcher's `art`, forced light by the night and
// brand themes (dark grounds).
const ART_LIGHT = sw(
  'options.theme',
  { night: true, brand: true },
  sw('data.art', { deep: false }, true)
);
const ART_DEEP = sw(
  'options.theme',
  { night: false, brand: false },
  sw('data.art', { deep: true }, false)
);
const byArt = (light, deep) =>
  sw(
    'options.theme',
    { night: light, brand: light },
    sw('data.art', { deep }, light)
  );

const veil = (dim, storm, snow, fog, unavailable) =>
  sw(
    'data.condition_key',
    {
      overcast: dim,
      drizzle: dim,
      rain: dim,
      rain_showers: dim,
      snow,
      snow_showers: snow,
      fog,
      thunderstorm: storm,
      weather_unavailable: unavailable,
    },
    'rgba(0,0,0,0)'
  );
// On the light grounds (deep art: saffron, ice) a dark veil turns the field
// muddy, so grey weather pales it instead; storms stay heavy.
const VEIL = byArt(
  veil(
    'rgba(10,16,32,0.2)',
    'rgba(14,8,30,0.38)',
    'rgba(230,240,255,0.14)',
    'rgba(190,198,210,0.2)',
    'rgba(20,24,32,0.12)'
  ),
  veil(
    'rgba(255,255,255,0.26)',
    'rgba(20,24,60,0.3)',
    'rgba(255,255,255,0.2)',
    'rgba(255,255,255,0.3)',
    'rgba(255,255,255,0.18)'
  )
);

// closest-side: the glow fades out inside its own square, so the stage clip
// never shows an edge.
const glowGradient = (r, g, b, a) =>
  `radial-gradient(circle closest-side, rgba(${r},${g},${b},${a}) 0%, rgba(${r},${g},${b},0) 100%)`;
const GLOW = sw(
  'data.phase',
  {
    dawn: glowGradient(255, 150, 120, 0.45),
    dusk: glowGradient(255, 110, 90, 0.45),
    night: glowGradient(170, 200, 255, 0.3),
  },
  glowGradient(255, 236, 170, 0.45)
);

// ---------------------------------------------------------------------------
// Type

const NUMERAL_FONT =
  'CastmillWeatherNumerals, "Roboto Condensed", "Arial Narrow", sans-serif';
const LABEL_FONT =
  '"Noto Sans", Roboto, "Helvetica Neue", "PingFang SC", "Hiragino Sans", "Noto Sans CJK JP", "Noto Sans Arabic", Arial, sans-serif';
const NUMERAL_STYLE = {
  'font-family': NUMERAL_FONT,
  'font-weight': '700',
  'letter-spacing': '-0.04em',
  '-webkit-font-feature-settings': '"tnum"',
};
// A light print offset, on the hero numeral only (not on the unit).
const PRINT_SHADOW = { 'text-shadow': '0.02em 0.02em 0 rgba(0,0,0,0.14)' };
// The root's `color` is the accent (graphics use currentColor) and
// -webkit-text-fill-color the ink (inherited by all text). Accent text
// switches its fill back to currentColor.
const ACCENT_TEXT = { '-webkit-text-fill-color': 'currentColor' };

/** A value per responsive class: landscape (default), portrait, compact. */
const bySize = (landscape, portrait, compact, strip = landscape) =>
  sw(
    '@size',
    { compact },
    sw(
      '@shape',
      strip === landscape
        ? { portrait }
        : { portrait, wide: strip, ultrawide: strip },
      landscape
    )
  );
const em = (n) => `${Math.round(n * 100) / 100}em`;
const emBySize = (landscape, portrait, compact, strip = landscape) =>
  bySize(em(landscape), em(portrait), em(compact), em(strip));

/** A switch over `@shape` from {default, square, portrait, wide, ultrawide}. */
const byShape = (map) => {
  const cases = Object.assign({}, map);
  delete cases.default;
  return Object.keys(cases).length
    ? sw('@shape', cases, map.default)
    : map.default;
};
const mapLeaves = (map, fn) =>
  Object.fromEntries(Object.keys(map).map((k) => [k, fn(map[k])]));
/**
 * A value per layout: `only` (hero-only: old cached data without `v`, or
 * content "now"), `split` (hero plus story) and `compact`; each maps shapes
 * to values. `fn` maps every leaf (e.g. to em strings).
 */
const byLayout = ({ only, split, compact }, fn = (x) => x) =>
  sw(
    '@size',
    { compact: byShape(mapLeaves(compact, fn)) },
    sw(
      'data.v',
      {
        2: sw(
          'options.content',
          { now: byShape(mapLeaves(only, fn)) },
          byShape(mapLeaves(split, fn))
        ),
      },
      byShape(mapLeaves(only, fn))
    )
  );
/** Hero sizes: landscape/portrait for the split and hero-only layouts. */
const heroSize = (split, splitPortrait, compact, only, onlyPortrait) => ({
  only: { default: only, portrait: onlyPortrait },
  split: { default: split, portrait: splitPortrait },
  compact: { default: compact },
});
const emByLayout = (...sizes) => byLayout(heroSize(...sizes), em);

// ---------------------------------------------------------------------------
// Component helpers

const group = (name, style, components, extra) =>
  Object.assign(
    { type: 'group', name, style },
    components && components.length ? { components } : {},
    extra || {}
  );
const text = (name, value, style, extra) =>
  Object.assign(
    { type: 'text', name, opts: { text: value }, style },
    extra || {}
  );
const fitText = (name, value, style, autofit, extra) =>
  Object.assign(
    text(name, value, Object.assign({ 'white-space': 'nowrap' }, style), extra),
    {
      opts: { text: value, autofit },
    }
  );
const shrink = (size) => ({ baseSize: size, maxSize: size });

const FILL = {
  position: 'absolute',
  left: '0',
  top: '0',
  width: '100%',
  height: '100%',
};

// ---------------------------------------------------------------------------
// Animation helpers

const sumKeyframes = (keyframes) =>
  keyframes.reduce((sum, frame) => {
    const vars = frame.to || frame.from || frame.set;
    return sum + (vars.delay || 0) + (frame.set ? 0 : vars.duration || 0);
  }, 0);

/** A phase-locked, non-decorative loop that must last exactly 30 s (R1). */
const loop30 = (keyframes) => {
  const total = sumKeyframes(keyframes);
  if (Math.abs(total - 30) > 1e-6) {
    throw new Error(
      `loop30: keyframes last ${total} s, not 30 s: ${JSON.stringify(keyframes)}`
    );
  }
  return { init: { repeat: -1 }, coast: true, keyframes };
};
/** A decorative ambient loop with its natural period. */
const ambient = (keyframes, yoyo) => ({
  init: yoyo ? { repeat: -1, yoyo: true } : { repeat: -1 },
  coast: true,
  decorative: true,
  keyframes,
});
const yoyo = (vars) =>
  ambient([{ to: Object.assign({ ease: 'sine.inOut' }, vars) }], true);
/** A one-shot hero entrance (R2). */
const entrance = (vars) => ({ coast: true, keyframes: [{ from: vars }] });

const round = (n) => Math.round(n * 1000) / 1000;
/** Hidden until `d`, revealed over `D`, held to 30 s (spec §4.2 children). */
const reveal = (hidden, visible, d, D, ease = 'power3.out') =>
  loop30([
    { set: hidden },
    { to: Object.assign({}, visible, { delay: round(d), duration: D, ease }) },
    { set: Object.assign({}, visible, { delay: round(30 - d - D) }) },
  ]);
/** The docked "wave" beat of row or column i (spec §4.3). */
const wave = (i) =>
  loop30([
    {
      to: {
        y: '-0.8em',
        duration: 0.35,
        delay: round(0.1 + 0.08 * i),
        ease: 'power2.out',
      },
    },
    { to: { y: 0, duration: 0.6, ease: 'power2.inOut' } },
    { set: { y: 0, delay: round(30 - (1.05 + 0.08 * i)) } },
  ]);

// ---------------------------------------------------------------------------
// Responsive rects (spec §3)

/**
 * Ordered `$styles` from [filter, style] pairs (later entries win). Every
 * entry that positions horizontally gets an RTL twin right after it, for
 * `data.display_locale: "ar"`, with left and right swapped.
 */
const rects = (entries) => {
  const out = [];
  for (const [filter, style, mirror = true] of entries) {
    if (filter) out.push({ filter, style });
    if (mirror && ('left' in style || 'right' in style)) {
      const twin = Object.assign({}, style, {
        left: 'right' in style ? style.right : 'auto',
        right: 'left' in style ? style.left : 'auto',
      });
      out.push({
        filter: Object.assign({}, filter || {}, {
          'data.display_locale': 'ar',
        }),
        style: twin,
      });
    }
  }
  return out;
};
/** A rect in % of the parent: [left, top, width, height]. */
const box = ([l, t, w, h]) => ({
  left: `${l}%`,
  top: `${t}%`,
  width: `${w}%`,
  height: `${h}%`,
});

/** `$styles` for a panel: base style plus ordered filtered entries. */
const panelRects = (base, entries) => ({
  style: Object.assign({ position: 'absolute' }, box(base)),
  $styles: rects(
    [[null, box(base)]].concat(
      entries.map(([filter, r, mirror = true]) => [
        filter,
        // Unmirrored rects also clear the `right` an earlier RTL twin set.
        mirror ? box(r) : Object.assign(box(r), { right: 'auto' }),
        mirror,
      ])
    )
  ),
});

const V2 = { 'data.v': 2 };
const NOW = { 'options.content': 'now' };
const COMPACT = { '@size': 'compact' };
const shape = (s, filter = {}) => Object.assign({}, filter, { '@shape': s });

const HERO_ONLY = { hero: [0, 0, 58, 100], stage: [58, 0, 42, 100] };
// Glyph and hero as one group, vertically balanced on the screen.
const HERO_ONLY_PORTRAIT = { hero: [0, 44, 100, 56], stage: [0, 4, 100, 36] };
// Strips without a story centre the glyph and hero as one group.
const HERO_ONLY_WIDE = { hero: [48, 0, 50, 100], stage: [18, 0, 28, 100] };
const HERO_ONLY_ULTRAWIDE = { hero: [50, 0, 40, 100], stage: [30, 0, 18, 100] };
const SPLIT = {
  landscape: { hero: [0, 0, 50, 100], stage: [50, 0, 50, 54] },
  square: { hero: [0, 0, 52, 48], stage: [52, 0, 48, 46] },
  // The glyph sits beside the numeral (inside the slab circle), so the
  // docked story gets two thirds of the screen.
  portrait: { hero: [0, 0, 100, 34], stage: [50, 4, 50, 28] },
  wide: { hero: [18, 0, 34, 100], stage: [0, 0, 18, 100] },
  ultrawide: { hero: [13, 0, 20, 100], stage: [0, 0, 13, 100] },
};
const COMPACT_RECTS = { hero: [40, 0, 60, 100], stage: [0, 0, 40, 100] };
const COMPACT_TALL = { hero: [0, 45, 100, 55], stage: [0, 0, 100, 45] };

/** Hero and stage rects in the spec's order (§3 "$styles order"). */
const splitRects = (panel) =>
  panelRects(HERO_ONLY[panel], [
    // Old cached data (no `v`) on portrait and strip screens.
    [shape('portrait'), HERO_ONLY_PORTRAIT[panel]],
    [shape('wide'), HERO_ONLY_WIDE[panel]],
    [shape('ultrawide'), HERO_ONLY_ULTRAWIDE[panel]],
    [V2, SPLIT.landscape[panel]],
    [shape('square', V2), SPLIT.square[panel]],
    [shape('portrait', V2), SPLIT.portrait[panel]],
    [shape('wide', V2), SPLIT.wide[panel]],
    [shape('ultrawide', V2), SPLIT.ultrawide[panel]],
    [NOW, HERO_ONLY[panel]],
    [shape('portrait', NOW), HERO_ONLY_PORTRAIT[panel]],
    [shape('wide', NOW), HERO_ONLY_WIDE[panel]],
    [shape('ultrawide', NOW), HERO_ONLY_ULTRAWIDE[panel]],
    // Compact zones keep the glyph on the left in every locale: mirrored, a
    // right-aligned Arabic hero next to it left the start side empty.
    [COMPACT, COMPACT_RECTS[panel], false],
    [shape('portrait', COMPACT), COMPACT_TALL[panel]],
    [shape('square', COMPACT), COMPACT_TALL[panel]],
  ]);

// ---------------------------------------------------------------------------
// Art (spec §2.3; geometry from the art manifest)

const svg = (name) =>
  fs.readFileSync(path.join(ART_DIR, `${name}.svg`), 'utf8').trim();
const uri = (source) =>
  `url(data:image/svg+xml;base64,${Buffer.from(source).toString('base64')})`;
const DEEP_INK = '#0B1B3A';
// Translucent ink (back clouds) over a light ground turns olive in navy, so
// the deep variant draws it in a solid cool slate instead.
const DEEP_SHADE = '#5A6C93';
// The big front cloud in a softer slate navy: in full navy it read as a
// heavy blob on the pale ice and saffron grounds.
const DEEP_CLOUD = '#33476F';
const deepVariant = (source, ink = DEEP_INK) =>
  source
    .replace(/#FFFFFF" fill-opacity="\.[67]"/g, `${DEEP_SHADE}"`)
    .split('#FFFFFF')
    .join(ink);
const NO_DEEP = new Set(['sun-core', 'moon', 'storm-cloud', 'bolt']);

/**
 * The static children that carry an art file: one per colour variant, each
 * mounted by `when`, so every data URI is written once per use and never
 * sits on an animated element (GSAP rewrites their style every frame).
 */
const art = (
  name,
  tail = 'center / contain no-repeat',
  style = {},
  $styles
) => {
  const source = svg(name);
  const child = (variant, image, when) =>
    Object.assign(
      group(
        undefined,
        Object.assign(
          { width: '100%', height: '100%', background: `${image} ${tail}` },
          style
        )
      ),
      when ? { when } : {},
      $styles ? { $styles } : {}
    );
  if (NO_DEEP.has(name) || !source.includes('#FFFFFF'))
    return [child('', uri(source))];
  return [
    child('', uri(source), ART_LIGHT),
    child(
      '-deep',
      uri(deepVariant(source, name === 'cloud-front' ? DEEP_CLOUD : DEEP_INK)),
      ART_DEEP
    ),
  ];
};

const FULL = [0, 0, 100, 100];
const ORB = [-4, -6, 76, 76];
const UNDER = [0, -10, 100, 100];
const TILE_CLIP = [26, 44, 50, 50];

/**
 * One glyph layer, in two branches: an animated wrapper (when the scene
 * animates it and motion allows) and a static one (scenes where it stands
 * still, and motion "still"). `rects` maps scenes to non-full rects.
 */
const layer = ({
  name,
  file,
  animation,
  animated,
  still,
  rects: sceneRects = {},
  style = {},
  styles = [],
}) => {
  const rectOf = (scene) => sceneRects[scene] || sceneRects.default || FULL;
  // Each branch takes the rect of the "default" scene (or its first scene)
  // as its base style and filters only the scenes that differ.
  const wrapper = (suffix, sceneMap, when, animations) => {
    const keys = Object.keys(sceneMap);
    const base = rectOf(keys.includes('default') ? 'default' : keys[0]);
    const $styles = keys
      .filter(
        (scene) => scene !== 'default' && String(rectOf(scene)) !== String(base)
      )
      .map((scene) => ({
        filter: { 'data.condition_key': scene },
        style: box(rectOf(scene)),
      }))
      .concat(styles);
    return group(
      `${name}${suffix}`,
      Object.assign({ position: 'absolute' }, box(base), style),
      art(file),
      Object.assign(
        { when },
        $styles.length ? { $styles } : {},
        animations ? { animations } : {}
      )
    );
  };
  const out = [];
  if (animated)
    out.push(
      wrapper(
        '',
        animated,
        whenScene(animated, [animation.motion || MOVING]),
        animation.loops
      )
    );
  // The static branch: scenes that never animate it, plus the animated
  // scenes under motion "still" (or whatever `stillMotion` names).
  const staticScenes = Object.assign({}, still || {});
  if (animated) {
    for (const scene of Object.keys(animated)) {
      staticScenes[scene] = animated[scene].concat([
        animation.stillMotion || STILL,
      ]);
    }
  }
  if (Object.keys(staticScenes).length)
    out.push(wrapper('-still', staticScenes, whenScene(staticScenes)));
  return out;
};

/** A falling tile: clip > 200%-tall wrapper > repeat-y art (spec §2.3). */
const tile = (name, scenes, seconds) => {
  const clip = (suffix, when, animations) =>
    group(
      `tile-${name}${suffix}`,
      Object.assign(
        {
          position: 'absolute',
          overflow: 'hidden',
        },
        box(TILE_CLIP)
      ),
      [
        group(
          `tile-${name}${suffix}-fall`,
          {
            position: 'absolute',
            left: '0',
            top: '0',
            width: '100%',
            height: '200%',
          },
          art(`${name}-tile`, '0 0 / 100% 50% repeat-y'),
          animations ? { animations } : {}
        ),
      ],
      { when }
    );
  const falling = ambient([
    { set: { yPercent: -50 } },
    { to: { yPercent: 0, duration: seconds, ease: 'none' } },
  ]);
  return [
    clip('', whenScene(scenes, [MOVING]), [falling]),
    clip('-still', whenScene(scenes, [STILL])),
  ];
};

const PRECIPITATION = [
  'drizzle',
  'rain',
  'rain_showers',
  'snow',
  'snow_showers',
];
const scenes = (keys, conds = []) =>
  Object.fromEntries(keys.map((k) => [k, conds]));

/** The glyph layers in z-order (bottom to top), spec §2.3 and §4.4. */
const glyphLayers = () => [
  // The sun and the moon, which the horizon sun replaces for clear skies at
  // dawn and dusk (one shared condition keeps the template small).
  group('sky', FILL, skyLayers(), { when: NOT_CLEAR_TWILIGHT }),
  ...weatherLayers(),
];

const skyLayers = () => [
  ...layer({
    name: 'stars',
    file: 'stars',
    animation: { loops: [yoyo({ autoAlpha: 0.35, duration: 3.1 })] },
    animated: scenes(['clear_sky', 'mostly_clear'], [NIGHT]),
  }),
  ...layer({
    name: 'rays',
    file: 'sun-rays',
    animation: {
      loops: [ambient([{ to: { rotation: 360, duration: 90, ease: 'none' } }])],
    },
    animated: scenes(['clear_sky', 'mostly_clear'], [DAY]),
    // Mostly clear: the sun moves up and back, behind the small cloud.
    rects: { mostly_clear: ORB },
  }),
  ...layer({
    name: 'core',
    file: 'sun-core',
    animation: { loops: [yoyo({ scale: 1.06, duration: 4.5 })] },
    animated: scenes(['clear_sky', 'mostly_clear'], [DAY]),
    // Not in the default scene (no data yet): never fake weather.
    still: scenes(['partly_cloudy', 'rain_showers', 'snow_showers'], [DAY]),
    rects: {
      partly_cloudy: ORB,
      rain_showers: ORB,
      snow_showers: ORB,
      weather_unavailable: ORB,
      default: ORB,
      clear_sky: FULL,
      mostly_clear: ORB,
    },
  }),
  ...layer({
    name: 'moon',
    file: 'moon',
    animation: { loops: [yoyo({ rotation: 8, duration: 7 })] },
    animated: scenes(['clear_sky', 'mostly_clear'], [NIGHT]),
    still: scenes(['partly_cloudy', 'rain_showers', 'snow_showers'], [NIGHT]),
    rects: {
      partly_cloudy: ORB,
      rain_showers: ORB,
      snow_showers: ORB,
      weather_unavailable: ORB,
      default: ORB,
      clear_sky: FULL,
      mostly_clear: ORB,
    },
  }),
];

const weatherLayers = () => [
  // Clear dawn and dusk: the sun on the horizon (static, behind the small
  // cloud of a mostly clear sky). Its art has no #FFFFFF ink, so one variant
  // reads on both the dark and the light grounds.
  ...layer({
    name: 'horizon',
    file: 'sun-horizon',
    still: scenes(['clear_sky', 'mostly_clear'], [TWILIGHT]),
    rects: { mostly_clear: ORB },
  }),
  ...layer({
    name: 'cloud-back',
    file: 'cloud-back',
    animation: { loops: [yoyo({ xPercent: -5, duration: 11 })] },
    animated: scenes(['overcast']),
    still: scenes(['fog', 'rain']),
    rects: { fog: UNDER, rain: UNDER },
  }),
  ...tile('drizzle', { drizzle: [NOT_FREEZING] }, 1.6),
  ...tile(
    'sleet',
    { drizzle: [FREEZING], rain: [FREEZING], thunderstorm: [HAIL] },
    1.4
  ),
  ...tile(
    'rain',
    { rain: [NOT_FREEZING], rain_showers: [], thunderstorm: [NO_HAIL] },
    0.9
  ),
  ...tile('snow', scenes(['snow', 'snow_showers']), 6),
  ...layer({
    name: 'cloud-front',
    file: 'cloud-front',
    animation: { loops: [yoyo({ xPercent: 6, duration: 7 })] },
    animated: scenes(['overcast', 'partly_cloudy'].concat(PRECIPITATION)),
    // No data yet (default scene) and unavailable: one dim, still cloud.
    still: scenes(['mostly_clear', 'weather_unavailable', 'default']),
    rects: Object.assign(
      {
        default: FULL,
        partly_cloudy: [0, 6, 100, 100],
        overcast: FULL,
        mostly_clear: [38, 42, 62, 62],
      },
      Object.fromEntries(PRECIPITATION.map((k) => [k, UNDER]))
    ),
    style: { opacity: '0.6' },
    styles: ['overcast', 'partly_cloudy', 'mostly_clear']
      .concat(PRECIPITATION)
      .map((scene) => ({
        filter: { 'data.condition_key': scene },
        style: { opacity: '1' },
      })),
  }),
  ...layer({
    name: 'storm-cloud',
    file: 'storm-cloud',
    animation: { loops: [yoyo({ yPercent: 2, duration: 5 })] },
    animated: scenes(['thunderstorm']),
    rects: { default: UNDER },
  }),
  ...layer({
    name: 'bolt',
    file: 'bolt',
    // Always drawn, so a storm reads as a storm in every frame and motion
    // tier; full motion adds a double flicker every 9 s (2 flashes, well
    // under 3 per second).
    animation: {
      motion: FULL_MOTION,
      stillMotion: REDUCED_MOTION,
      loops: [
        ambient([
          { set: { autoAlpha: 1 } },
          { to: { autoAlpha: 0.25, duration: 0.08 } },
          { to: { autoAlpha: 1, duration: 0.12 } },
          { to: { autoAlpha: 0.25, duration: 0.08 } },
          { to: { autoAlpha: 1, duration: 0.3, ease: 'power2.out' } },
          { set: { autoAlpha: 1, delay: 8.42 } },
        ]),
      ],
    },
    animated: scenes(['thunderstorm']),
    rects: { default: UNDER },
  }),
  ...layer({
    name: 'fog-a',
    file: 'fog-band',
    animation: { loops: [yoyo({ xPercent: 6, duration: 9 })] },
    animated: scenes(['fog']),
  }),
  ...layer({
    name: 'fog-b',
    file: 'fog-band',
    animation: { loops: [yoyo({ xPercent: -5, duration: 13 })] },
    animated: scenes(['fog']),
    rects: { default: [6, 6, 100, 100] },
    style: { opacity: '0.6' },
  }),
];

// Field textures over the stage (motion "full", regular size only).
const FIELD_OPACITY = [
  { filter: { 'data.intensity': 1 }, style: { opacity: '0.16' } },
  { filter: { 'data.intensity': 3 }, style: { opacity: '0.34' } },
];
const field = (name, keys, seconds) =>
  group(
    `field-${name}`,
    {
      position: 'absolute',
      left: '0',
      top: '0',
      width: '100%',
      height: '200%',
    },
    art(
      `field-${name}`,
      '0 0 / auto 50% repeat',
      { opacity: '0.24' },
      FIELD_OPACITY
    ),
    {
      when: whenScene(scenes(keys), [FULL_MOTION, REGULAR]),
      animations: [
        ambient([
          { set: { yPercent: -50 } },
          { to: { yPercent: 0, duration: seconds, ease: 'none' } },
        ]),
      ],
    }
  );
const mist = () =>
  group(
    'field-mist',
    {
      position: 'absolute',
      left: '-10%',
      top: '40%',
      width: '120%',
      height: '60%',
    },
    art(
      'field-mist',
      '0 0 / 100% 100% no-repeat',
      { opacity: '0.24' },
      FIELD_OPACITY
    ),
    {
      when: whenScene(scenes(['fog']), [FULL_MOTION, REGULAR]),
      animations: [yoyo({ xPercent: -8, duration: 17 })],
    }
  );

/** The pop square: landscape 50em; other layouts fit their stage (spec §3). */
const POP_SIZES = {
  only: { default: 64, portrait: 110, wide: 80, ultrawide: 84 },
  split: { default: 50, square: 60, portrait: 76, wide: 50, ultrawide: 56 },
  compact: { default: 64, square: 72, portrait: 96 },
};
/** A centred square of the per-layout pop size times `scale`. */
const squareAt = (scale) => {
  const side = byLayout(POP_SIZES, (n) => em(n * scale));
  const margin = byLayout(POP_SIZES, (n) => em((-n * scale) / 2));
  return {
    width: side,
    height: side,
    'margin-left': margin,
    'margin-top': margin,
  };
};

// The glow is a little larger than the glyph and still fits the stage.
const GLOW_SCALE = 1.04;

const stage = () =>
  group(
    'stage',
    Object.assign({ overflow: 'hidden' }, splitRects('stage').style),
    [
      group(
        'glow',
        Object.assign(
          {
            position: 'absolute',
            left: '50%',
            top: '50%',
            'background-image': GLOW,
          },
          squareAt(GLOW_SCALE)
        ),
        null,
        {
          when: whenScene(
            scenes([
              'clear_sky',
              'mostly_clear',
              'partly_cloudy',
              'rain_showers',
            ])
          ),
        }
      ),
      field('rain', ['drizzle', 'rain', 'rain_showers', 'thunderstorm'], 1.2),
      field('snow', ['snow', 'snow_showers'], 9),
      mist(),
      group(
        'pop',
        Object.assign(
          { position: 'absolute', left: '50%', top: '50%' },
          squareAt(1)
        ),
        glyphLayers(),
        {
          animations: [
            entrance({
              scale: 0.5,
              rotation: -10,
              autoAlpha: 0,
              duration: 1.0,
              delay: 0.15,
              ease: 'back.out(1.6)',
            }),
          ],
        }
      ),
    ],
    { $styles: splitRects('stage').$styles }
  );

// ---------------------------------------------------------------------------
// Hero (spec §2.2, §3 "Hero")

const BAND_MARGIN = '1.2em';
const EM_DASH = '\u2014';
/** Present iff `k` holds any non-empty value (missing keys fail `neq`). */
const present = (k, then, otherwise) => ({
  cond: { key: k, neq: '', then, else: otherwise },
});
// `then` with a temperature, `otherwise` without one yet: first boot (`{}`)
// or the data_schema "—" defaults.
const withTemperature = (then, otherwise) =>
  present(
    'data.temperature_value',
    then,
    sw(
      'data.temp_number',
      { [EM_DASH]: otherwise },
      present('data.temp_number', then, otherwise)
    )
  );
const NO_TEMPERATURE = withTemperature(false, true);
const heroBand = (name, height, components, animation, extra) =>
  group(
    name,
    Object.assign(
      {
        position: 'relative',
        height,
        'flex-shrink': '0',
        'margin-bottom': BAND_MARGIN,
      },
      extra || {}
    ),
    components,
    { animations: [entrance(animation)] }
  );
/**
 * A neutral line standing in for a band's text before the first data (`{}`
 * or the "—" defaults), so the hero reads as waiting, not as broken.
 */
const skeleton = (name, width) =>
  group(
    name,
    {
      position: 'absolute',
      top: '30%',
      left: '0',
      width,
      height: '40%',
      'border-radius': '10em',
      'background-color': INK_FILL,
      opacity: '0.4',
    },
    null,
    { when: NO_TEMPERATURE, $styles: rects([[null, { left: '0' }]]) }
  );
const rise = (delay) => ({
  autoAlpha: 0,
  y: '2em',
  duration: 0.6,
  delay,
  ease: 'power3.out',
});

// The hero numeral's font size per layout, and lengths relative to it.
const NUMERAL = {
  only: { default: 60, portrait: 92 },
  split: { default: 56, portrait: 58, wide: 50, ultrawide: 50 },
  compact: { default: 46 },
};
// Docked portrait puts the glyph beside the numeral: a long numeral ("−25",
// "104") is set smaller there, so it never reaches the disc or the glyph.
const NUMERAL_LONG_PORTRAIT = 45;
/** `long` for rounded temperatures of three characters ("−25", "104"). */
const byNumeralLength = (long, short) => ({
  cond: {
    key: 'data.temperature_value',
    lte: -9.5,
    then: long,
    else: {
      cond: {
        key: 'data.temperature_value',
        gte: 99.5,
        then: long,
        else: short,
      },
    },
  },
});
const numeralEm = (f, plus = 0) => {
  const sizes = mapLeaves(NUMERAL, (shapes) =>
    mapLeaves(shapes, (n) => em(n * f + plus))
  );
  sizes.split.portrait = byNumeralLength(
    em(NUMERAL_LONG_PORTRAIT * f + plus),
    sizes.split.portrait
  );
  return byLayout(sizes);
};

const hero = () =>
  group(
    'hero',
    Object.assign(
      {
        display: 'flex',
        'flex-direction': 'column',
        'justify-content': 'center',
        'align-items': 'stretch',
        overflow: 'hidden',
      },
      FILL
    ),
    [
      heroBand(
        'hero-location',
        emBySize(5, 7, 7, 8),
        [
          fitText(
            'location',
            key('data.location'),
            {
              'letter-spacing': '0.12em',
              opacity: '0.85',
              'font-weight': '700',
            },
            {
              baseSize: bySize(3.8, 5.6, 6, 6.4),
              maxSize: bySize(4.2, 6, 6.5, 6.8),
            }
          ),
          skeleton('location-skeleton', '34%'),
        ],
        {
          autoAlpha: 0,
          y: '-1.5em',
          duration: 0.6,
          delay: 0.1,
          ease: 'power2.out',
        }
      ),
      group(
        'hero-numeral',
        {
          display: 'flex',
          'flex-direction': 'row',
          'align-items': 'flex-start',
          // Numeral and unit read left to right in every locale; in RTL the
          // pair sits at the start (right) edge.
          direction: 'ltr',
          'justify-content': 'flex-start',
          overflow: 'hidden',
          // Shrinks first when the hero is short; the numeral refits.
          flex: '0 1 auto',
          'min-height': '0',
          // Without a temperature the row only holds the dash.
          height: withTemperature(numeralEm(1, 2), numeralEm(0.24)),
          'margin-bottom': BAND_MARGIN,
        },
        [
          group(
            'hero-roll',
            Object.assign(
              { flex: '0 1 auto', 'min-width': '0', height: '100%' },
              row
            ),
            [
              // A slim minus drawn in front of the bare digits (the font's
              // U+2212 is digit-wide and heavy at this size); centred on
              // the digits' height.
              group(
                'numeral-minus',
                {
                  'flex-shrink': '0',
                  width: numeralEm(0.27),
                  height: numeralEm(0.068),
                  'margin-top': numeralEm(0.48),
                  'margin-right': numeralEm(0.02),
                  'background-color': INK,
                  // The numeral's print offset.
                  'box-shadow': '1.1em 1.1em 0 rgba(0,0,0,0.14)',
                },
                null,
                { when: key('data.temp_minus') }
              ),
              // A fixed size, not autofit: autofit measures its container
              // before growing, and this container hugs the numeral so the
              // unit sits right after it; the numeral row clips any overflow.
              text(
                'numeral',
                // Without data the numeral is empty and a slim dash stands in
                // (an em dash at numeral size read as a loading bar).
                sw(
                  'data.temp_number',
                  { [EM_DASH]: '' },
                  {
                    first: [
                      key('data.temp_digits'),
                      key('data.temp_number'),
                      { fmt: '{data.temperature_value | number:0}' },
                      '',
                    ],
                  }
                ),
                Object.assign(
                  {
                    'line-height': '1',
                    'white-space': 'nowrap',
                    'font-size': numeralEm(1),
                  },
                  NUMERAL_STYLE,
                  PRINT_SHADOW
                )
              ),
            ],
            {
              animations: [
                entrance({
                  yPercent: 105,
                  duration: 0.9,
                  delay: 0.25,
                  ease: 'expo.out',
                }),
              ],
            }
          ),
          group(
            'numeral-placeholder',
            {
              'align-self': 'center',
              '-webkit-align-self': 'center',
              'flex-shrink': '0',
              // Sized like a short numeral's stroke, flush with the lines.
              width: numeralEm(0.55),
              height: numeralEm(0.06),
              'border-radius': '10em',
              'background-color': INK_FILL,
            },
            null,
            { when: NO_TEMPERATURE }
          ),
          group(
            'hero-unit',
            {
              'flex-shrink': '0',
              width: emByLayout(14, 16, 12, 16, 18),
              height: emByLayout(16, 18, 14, 18, 20),
              'margin-top': emByLayout(5, 6, 4, 6, 8),
            },
            [
              text(
                'unit',
                // No unit next to the placeholder dash (it floated apart).
                withTemperature(key('data.temperature_unit', '°'), ''),
                Object.assign({}, NUMERAL_STYLE, ACCENT_TEXT, {
                  'font-size': emByLayout(12, 14, 10, 14, 16),
                  'white-space': 'nowrap',
                  'line-height': '1',
                })
              ),
            ],
            {
              animations: [
                entrance({
                  scale: 0,
                  autoAlpha: 0,
                  duration: 0.5,
                  delay: 0.75,
                  ease: 'back.out(3)',
                }),
              ],
            }
          ),
        ],
        {
          $styles: [
            {
              filter: { 'data.display_locale': 'ar' },
              style: { 'justify-content': 'flex-end' },
            },
          ],
        }
      ),
      heroBand(
        'hero-condition',
        emBySize(8, 10.5, 10, 9.5),
        [
          fitText(
            'condition',
            { first: [key('data.condition_detail'), key('data.condition')] },
            { 'font-weight': '700' },
            {
              baseSize: bySize(6.5, 8.5, 8, 8),
              maxSize: bySize(7, 9, 9, 8.5),
            }
          ),
          skeleton('condition-skeleton', '52%'),
        ],
        rise(0.85)
      ),
      heroBand(
        'hero-sentence',
        // Collapsed without a headline (old cached data, first boot).
        present('data.headline', emBySize(6, 8, 8.5, 8), '0'),
        [
          fitText(
            'sentence',
            key('data.headline'),
            Object.assign({ 'font-weight': '600' }, ACCENT_TEXT),
            {
              baseSize: bySize(4.8, 6.5, 7, 6.5),
              maxSize: bySize(5.2, 7, 7.5, 7),
            },
            { when: key('data.headline') }
          ),
        ],
        rise(1.0),
        { 'margin-bottom': present('data.headline', BAND_MARGIN, '0') }
      ),
      heroBand(
        'hero-hilo',
        emBySize(5, 7.5, 8, 8),
        [
          fitText(
            'hilo',
            { first: [key('data.hilo'), key('data.feels_like')] },
            { 'font-weight': '600' },
            {
              baseSize: bySize(4, 6, 6.5, 6.5),
              maxSize: bySize(4.4, 6.5, 7, 7),
            }
          ),
          skeleton('hilo-skeleton', '28%'),
        ],
        rise(1.1),
        { 'margin-bottom': '0' }
      ),
    ]
  );

/**
 * The hero inside its burn-in wrapper, which carries the hero's rect, so the
 * shift moves (and promotes a layer for) the hero only.
 */
const heroShift = () =>
  group('hero-shift', splitRects('hero').style, [hero()], {
    $styles: splitRects('hero').$styles,
    animations: [BURN_IN],
  });

// ---------------------------------------------------------------------------
// Story (spec §3 "Paged story", "Docked portrait", "Docked strip")

const SIZES = {
  landscape: {
    visual: 12,
    value: 5.5,
    // Readable on small (800x480) screens too, whose em is about 4px.
    label: 4,
    time: 3.9,
    temp: 4.4,
    day: 3.8,
    hilo: 4.2,
    arc: [24, 12],
    glyph: 6.5,
    capsule: 3,
  },
  // Portrait story text reads from about 5 m on a 55" screen (1em is about
  // 5.6px at 1080x1920).
  portrait: {
    visual: 11,
    value: 10,
    label: 5.5,
    time: 6.5,
    temp: 7.5,
    day: 7,
    hilo: 7.5,
    arc: [26, 13],
    glyph: 10,
    track: 2.6,
  },
};
// Strips are tall (108em): big type, short capsules, centred columns.
SIZES.strip = Object.assign({}, SIZES.landscape, {
  visual: 18,
  value: 9,
  label: 5.5,
  day: 6.5,
  hilo: 7,
  arc: [34, 17],
  glyph: 12,
  capsule: 4,
  track: 34,
});
// Tile labels reserve three lines ("Coucher du soleil" over "UV 4").
const LABEL_LINES = 3.7;

const column = { display: 'flex', 'flex-direction': 'column' };
const row = { display: 'flex', 'flex-direction': 'row' };
// Labels inherit the label face from the root; numbers set the numeral face.
// Temperatures read left to right in RTL locales too ("24°", not "°24").
const NUM = { 'font-family': NUMERAL_FONT, direction: 'ltr' };
/** A fixed-height text band that shrinks its text to fit (never below by marquee). */
const bandText = (value, height, size, style, extra) =>
  fitText(
    undefined,
    value,
    Object.assign(
      { height: em(height), 'flex-shrink': '0', 'line-height': '1.2' },
      style
    ),
    shrink(size),
    extra
  );
/** A translucent accent track behind a fill (tracks use the accent). */
const trackBg = (radius) =>
  group(
    undefined,
    Object.assign({}, FILL, {
      'background-color': 'currentColor',
      opacity: '0.22',
      'border-radius': radius,
    })
  );
// The fetcher draws mini glyphs in navy (`glyph`) on light grounds and adds
// `glyph_light` then; the night and brand themes always need the light one.
const LIGHT = key('$.glyph_light');
const GLYPH = {
  first: [
    sw('options.theme', { night: LIGHT, brand: LIGHT }, ''),
    key('$.glyph'),
  ],
};
const glyphArt = () =>
  group(
    undefined,
    {
      width: '100%',
      height: '100%',
      background: cat('url(', GLYPH, ') center / contain no-repeat'),
    },
    null,
    {
      when: key('$.glyph'),
    }
  );
const ACCENT_WHEN = (flag) => [
  {
    filter: { [flag]: true },
    style: Object.assign({ opacity: '1' }, ACCENT_TEXT),
  },
];

/** The four "Now" tiles; `paged` animates them inside chapter I. */
const tiles = (sz, paged) => {
  const visual = (name, components, style) =>
    group(
      name,
      Object.assign(
        { position: 'relative', width: '100%' },
        sz.visual
          ? { height: em(sz.visual), 'flex-shrink': '0' }
          : { flex: '1 1 0', 'min-height': '0' },
        style
      ),
      components
    );
  // Values ("14 km/h") read left to right in RTL locales too.
  const value = (v) =>
    bandText(
      v,
      sz.value * 1.2,
      sz.value,
      Object.assign({ direction: 'ltr' }, NUM)
    );
  // Captions come as "Sunset\nUV 6" / "Wind\nNW" (no-break spaces inside
  // each part, soft hyphens in long words); every tile reserves the same
  // lines, so values stay on one baseline.
  const label = (v) =>
    bandText(v, sz.label * LABEL_LINES, sz.label, {
      opacity: '0.85',
      'white-space': 'pre-line',
      'line-height': '1.2',
    });
  const anim = (hidden, visible, d, D, ease) =>
    paged ? { animations: [reveal(hidden, visible, d, D, ease)] } : {};
  const tile = (name, i, components, extra) =>
    group(
      `tile-${name}`,
      Object.assign(
        {
          flex: '1 1 0',
          'min-width': '0',
          margin: '0 0.8em',
          'text-align': 'center',
          'justify-content': 'center',
        },
        column
      ),
      components,
      Object.assign(
        anim(
          { autoAlpha: 0, y: '2em' },
          { autoAlpha: 1, y: 0 },
          0.2 + 0.09 * i,
          0.6
        ),
        extra || {}
      )
    );

  // Feels: a thermometer over the value, like the other tiles. Without a
  // value the whole tile (label included) is left out and the others share
  // the row.
  const feels = tile(
    'feels',
    0,
    [
      visual('feels-visual', art('thermometer')),
      value(key('data.feels')),
      label(key('data.labels.feels')),
    ],
    { when: key('data.feels') }
  );

  // Wind: data rotation (outer) > GSAP swing (middle) > static art (R4).
  const rotate = cat('rotate(', key('data.wind_arrow_deg', 0), 'deg)');
  const wind = tile('wind', 1, [
    visual('wind-visual', [
      group(
        'wind-dir',
        Object.assign({}, FILL, {
          transform: rotate,
          '-webkit-transform': rotate,
        }),
        [
          group(
            'wind-swing',
            FILL,
            art('wind-arrow'),
            anim({ rotation: -90 }, { rotation: 0 }, 0.5, 1.2, 'back.out(1.4)')
          ),
        ]
      ),
    ]),
    value(
      sw(
        'options.wind_unit',
        {
          kmh: key('data.wind_labels.kmh'),
          mph: key('data.wind_labels.mph'),
          ms: key('data.wind_labels.ms'),
          kn: key('data.wind_labels.kn'),
        },
        key('data.wind_labels.auto')
      )
    ),
    label(key('data.wind_caption')),
  ]);

  const rain = tile('rain', 2, [
    visual('rain-visual', [
      group(
        undefined,
        {
          position: 'absolute',
          left: '50%',
          top: '0',
          height: '100%',
          width: '3.2em',
          'margin-left': '-1.6em',
        },
        [
          trackBg('1.6em'),
          group('rain-fill', {
            position: 'absolute',
            left: '0',
            bottom: '0',
            width: '100%',
            height: pct('data.rain_chance_value'),
            'background-color': 'currentColor',
            'border-radius': '1.6em',
          }),
        ]
      ),
    ]),
    value(key('data.rain_chance')),
    label(key('data.labels.rain')),
  ]);

  // Sun: arc revealed by a clip wipe (outer and inner move in opposition),
  // with the sun placed by the fetcher's arc coordinates.
  const [w, h] = sz.arc;
  const sun = tile(
    'sun',
    3,
    [
      visual(
        'sun-visual',
        [
          group(
            'sun-arc',
            {
              position: 'absolute',
              left: '50%',
              top: '50%',
              width: em(w),
              height: em(h),
              'margin-left': em(-w / 2),
              'margin-top': em(-h / 2),
            },
            [
              group(
                'sun-wipe',
                Object.assign({}, FILL, { overflow: 'hidden' }),
                [
                  group(
                    'sun-wipe-inner',
                    FILL,
                    art('arc'),
                    anim(
                      { xPercent: 100 },
                      { xPercent: 0 },
                      0.4,
                      1.2,
                      'power2.inOut'
                    )
                  ),
                ],
                anim(
                  { xPercent: -100 },
                  { xPercent: 0 },
                  0.4,
                  1.2,
                  'power2.inOut'
                )
              ),
              group(
                'sun-dot',
                {
                  position: 'absolute',
                  left: pct('data.sun_x_pct', 50),
                  top: pct('data.sun_y_pct', 92),
                  width: '2.4em',
                  height: '2.4em',
                  'margin-left': '-1.2em',
                  'margin-top': '-1.2em',
                },
                [
                  group(
                    'sun-disc',
                    Object.assign({}, FILL, {
                      'background-color': 'currentColor',
                      'border-radius': '50%',
                    }),
                    null,
                    anim({ scale: 0 }, { scale: 1 }, 0.9, 0.5, 'back.out(2)')
                  ),
                ],
                { when: key('data.sun_up') }
              ),
            ]
          ),
        ],
        { overflow: 'hidden' }
      ),
      value(key('data.sun_time')),
      label(key('data.sun_caption')),
    ],
    { when: key('data.sun_caption') }
  );
  return [feels, wind, rain, sun];
};

/** Hour column i (context data.hours[i]): time, glyph, plot, temperature. */
const hourColumn = (i, sz, paged) => {
  const anim = (d, D, hidden, visible, ease) =>
    paged ? { animations: [reveal(hidden, visible, d, D, ease)] } : {};
  const bar = {
    position: 'absolute',
    bottom: '0',
    'background-color': 'currentColor',
  };
  return group(
    `hour-${i}`,
    Object.assign(
      {
        flex: '1 1 0',
        'min-width': '0',
        margin: '0 0.6em',
        'text-align': 'center',
      },
      column
    ),
    [
      bandText(
        key('$.label'),
        sz.time * 1.3,
        sz.time,
        { opacity: '0.85' },
        { $styles: ACCENT_WHEN('$.is_now') }
      ),
      group(undefined, { height: em(sz.glyph + 2), 'flex-shrink': '0' }, [
        glyphArt(),
      ]),
      group(
        `hour-${i}-plot`,
        {
          flex: '1 1 0',
          'min-height': '0',
          position: 'relative',
          margin: '1em 0',
        },
        [
          // A faint rain-chance track and a baseline, so dry hours still
          // show the plot.
          group(
            undefined,
            Object.assign(
              {
                left: '20%',
                width: '60%',
                height: '100%',
                opacity: '0.06',
                'border-radius': '0.6em 0.6em 0 0',
              },
              bar
            )
          ),
          group(
            undefined,
            Object.assign(
              { left: '0', width: '100%', height: '0.3em', opacity: '0.4' },
              bar
            )
          ),
          group(
            undefined,
            Object.assign(
              {
                left: '20%',
                width: '60%',
                height: pct('$.pop'),
                opacity: '0.22',
                'border-radius': '0.6em 0.6em 0 0',
              },
              bar
            )
          ),
          group(
            `hour-${i}-stem`,
            Object.assign(
              {
                left: '50%',
                width: '0.5em',
                'margin-left': '-0.25em',
                height: pct('$.stem_pct', 50),
              },
              bar
            ),
            null,
            anim(
              10.7 + 0.08 * i,
              0.8,
              { scaleY: 0, transformOrigin: '50% 100%' },
              { scaleY: 1 },
              'expo.out'
            )
          ),
          group(
            `hour-${i}-dot`,
            Object.assign({}, bar, {
              bottom: pct('$.stem_pct', 50),
              left: '50%',
              width: '2.4em',
              height: '2.4em',
              'margin-left': '-1.2em',
              'margin-bottom': '-1.2em',
              'border-radius': '50%',
            }),
            null,
            anim(
              11.3 + 0.08 * i,
              0.4,
              { scale: 0 },
              { scale: 1 },
              'back.out(2.5)'
            )
          ),
        ]
      ),
      bandText(key('$.temp'), sz.temp * 1.2, sz.temp, NUM),
    ],
    {
      context: key(`data.hours[${i}]`),
      animations: [
        paged
          ? reveal(
              { autoAlpha: 0, y: '2em' },
              { autoAlpha: 1, y: 0 },
              10.5 + 0.08 * i,
              0.6
            )
          : wave(i),
      ],
    }
  );
};

// Range capsules are plain ink (always solid against the ground) on the
// accent track; per-day band rims read as random beads.
const INK_FILL = byArt('rgba(255,255,255,0.92)', 'rgba(11,27,58,0.9)');
const fill = (radius, style) =>
  Object.assign(
    {
      position: 'absolute',
      'background-color': INK_FILL,
      'border-radius': radius,
    },
    style
  );

/** Week column i (context data.week[i]): paged chapter III or the docked strip. */
const weekColumn = (i, sz, paged) =>
  group(
    `week-${i}`,
    Object.assign(
      {
        flex: '1 1 0',
        'min-width': '0',
        margin: '0 0.5em',
        'text-align': 'center',
        'align-items': 'center',
        'justify-content': 'center',
      },
      column
    ),
    [
      bandText(
        key('$.day'),
        sz.day * 1.3,
        sz.day,
        { 'font-weight': '700', opacity: '0.85' },
        {
          $styles: ACCENT_WHEN('$.is_today'),
        }
      ),
      group(
        undefined,
        { height: em(sz.glyph), width: '100%', 'flex-shrink': '0' },
        [glyphArt()]
      ),
      bandText(key('$.high'), sz.hilo * 1.2, sz.hilo, NUM),
      group(
        undefined,
        Object.assign(
          {
            flex: '1 1 0',
            'min-height': '4em',
            width: em(sz.capsule),
            position: 'relative',
            margin: '0.6em 0',
          },
          sz.track ? { 'max-height': em(sz.track) } : {}
        ),
        [
          trackBg(em(sz.capsule / 2)),
          group(
            `week-${i}-fill`,
            fill(em(sz.capsule / 2), {
              left: '0',
              width: '100%',
              bottom: pct('$.low_pct'),
              height: pct('$.span_pct', 4),
            }),
            null,
            paged
              ? {
                  animations: [
                    reveal(
                      { scaleY: 0, transformOrigin: '50% 100%' },
                      { scaleY: 1 },
                      20.8 + 0.07 * i,
                      0.7,
                      'expo.out'
                    ),
                  ],
                }
              : {}
          ),
        ]
      ),
      bandText(
        key('$.low'),
        sz.hilo * 1.2,
        sz.hilo,
        Object.assign({ opacity: '0.85' }, NUM)
      ),
    ],
    {
      context: key(`data.week[${i}]`),
      animations: [
        paged
          ? reveal(
              { autoAlpha: 0, y: '2em' },
              { autoAlpha: 1, y: 0 },
              20.5 + 0.07 * i,
              0.6
            )
          : wave(i),
      ],
    }
  );

/** Week row i of the docked portrait story, with a horizontal range track. */
const weekRow = (i, sz) => {
  // Low and high hug the track ("−40°" next to its start, "−22°" next to
  // its end), so values of any width line up on the bar side.
  const cell = (value, side, style) =>
    fitText(
      undefined,
      value,
      Object.assign(
        {
          width: em(sz.hilo * 2.4),
          'flex-shrink': '0',
          'line-height': '1.2',
          height: em(sz.hilo * 1.2),
          'text-align': side,
        },
        NUM,
        style
      ),
      shrink(sz.hilo),
      {
        $styles: [
          {
            filter: { 'data.display_locale': 'ar' },
            style: { 'text-align': side === 'right' ? 'left' : 'right' },
          },
        ],
      }
    );
  return group(
    `week-row-${i}`,
    Object.assign(
      { flex: '1 1 0', 'min-height': '0', 'align-items': 'center' },
      row
    ),
    [
      fitText(
        undefined,
        key('$.day'),
        {
          width: em(sz.day * 4.2),
          'flex-shrink': '0',
          height: em(sz.day * 1.3),
          'font-weight': '700',
          'line-height': '1.2',
        },
        shrink(sz.day),
        {
          $styles: ACCENT_WHEN('$.is_today'),
        }
      ),
      // Clear of the low label, so rays never read as a minus sign.
      group(
        undefined,
        {
          width: em(sz.glyph),
          height: em(sz.glyph),
          'flex-shrink': '0',
          margin: '0 1.6em',
        },
        [glyphArt()]
      ),
      cell(key('$.low'), 'right', { opacity: '0.85' }),
      group(
        undefined,
        {
          flex: '1 1 0',
          'min-width': '0',
          height: em(sz.track),
          position: 'relative',
          margin: '0 2.4em',
        },
        [
          trackBg(em(sz.track / 2)),
          group(
            `week-row-${i}-fill`,
            fill(em(sz.track / 2), {
              top: '0',
              height: '100%',
              left: pct('$.low_pct'),
              width: pct('$.span_pct', 4),
            }),
            null,
            {
              $styles: rects([[null, { left: pct('$.low_pct') }]]),
            }
          ),
        ]
      ),
      cell(key('$.high'), 'left', {}),
    ],
    { context: key(`data.week[${i}]`), animations: [wave(6 + i)] }
  );
};

const range = (n) => Array.from({ length: n }, (_, i) => i);

// Chapters (spec §4.2).
const CHAPTERS = [
  [
    { set: { autoAlpha: 0, y: '3em' } },
    { to: { autoAlpha: 1, y: 0, duration: 0.7, ease: 'power3.out' } },
    {
      to: {
        autoAlpha: 0,
        y: '-2em',
        duration: 0.6,
        delay: 9.3,
        ease: 'power2.in',
      },
    },
    { set: { autoAlpha: 0, delay: 19.4 } },
  ],
  [
    { set: { autoAlpha: 0, y: '3em' } },
    {
      to: {
        autoAlpha: 1,
        y: 0,
        duration: 0.7,
        delay: 10.3,
        ease: 'power3.out',
      },
    },
    {
      to: {
        autoAlpha: 0,
        y: '-2em',
        duration: 0.6,
        delay: 9.0,
        ease: 'power2.in',
      },
    },
    { set: { autoAlpha: 0, delay: 9.4 } },
  ],
  [
    { set: { autoAlpha: 0, y: '3em' } },
    {
      to: {
        autoAlpha: 1,
        y: 0,
        duration: 0.7,
        delay: 20.3,
        ease: 'power3.out',
      },
    },
    {
      to: {
        autoAlpha: 0,
        y: '-2em',
        duration: 0.6,
        delay: 8.4,
        ease: 'power2.in',
      },
    },
  ],
];
// Pip k is active from 10k to 10k+10 s, with 0.4 s tweens: a pill fades in
// over its dim dot (scaling the dot squashed it into an ellipse).
const ACTIVE = { autoAlpha: 1 };
const IDLE = { autoAlpha: 0 };
const tween = (vars, delay) => ({
  to: Object.assign({}, vars, { duration: 0.4, delay }),
});
// Pip 0 turns active at the loop start (with chapter I's entrance), so it
// never lights up while chapter III is still leaving.
const PIPS = [
  [
    { set: IDLE },
    tween(ACTIVE, 0),
    tween(IDLE, 9.4),
    { set: Object.assign({}, IDLE, { delay: 19.8 }) },
  ],
  [
    { set: IDLE },
    tween(ACTIVE, 9.8),
    tween(IDLE, 9.6),
    { set: Object.assign({}, IDLE, { delay: 9.8 }) },
  ],
  [{ set: IDLE }, tween(ACTIVE, 19.8), tween(IDLE, 9.4)],
];

const chapter = (n, title, content) =>
  group(
    `chapter-${n}`,
    Object.assign({}, FILL, column),
    [
      fitText(
        undefined,
        title,
        Object.assign(
          {
            width: '70%',
            height: '5em',
            'flex-shrink': '0',
            'text-transform': 'uppercase',
            'letter-spacing': '0.14em',
            'font-weight': '700',
            opacity: '0.85',
            'line-height': '1.3',
          },
          {}
        ),
        shrink(3.6)
      ),
      group(
        `chapter-${n}-body`,
        Object.assign(
          { flex: '1 1 0', 'min-height': '0', 'margin-top': '1.2em' },
          row
        ),
        content
      ),
    ],
    { animations: [loop30(CHAPTERS[n - 1])] }
  );

const storyPaged = () => {
  const sz = SIZES.landscape;
  const r = panelRects([50, 56, 50, 42], [[shape('square'), [0, 50, 100, 48]]]);
  return group(
    'story-paged',
    r.style,
    [
      chapter(1, key('data.labels.now'), tiles(sz, true)),
      chapter(
        2,
        key('data.labels.next_hours'),
        range(6).map((i) => hourColumn(i, sz, true))
      ),
      chapter(
        3,
        key('data.labels.week'),
        range(7).map((i) => weekColumn(i, sz, true))
      ),
      group(
        'pips',
        Object.assign(
          {
            position: 'absolute',
            top: '0',
            right: '0',
            height: '5em',
            'align-items': 'center',
          },
          row
        ),
        range(3).map((k) =>
          group(
            `pip-${k}-slot`,
            {
              position: 'relative',
              width: '3.2em',
              height: '1.4em',
              margin: '0 0.5em',
              'flex-shrink': '0',
            },
            [
              group(undefined, {
                position: 'absolute',
                top: '0',
                left: '0.9em',
                width: '1.4em',
                height: '1.4em',
                'border-radius': '0.7em',
                'background-color': 'currentColor',
                opacity: '0.35',
              }),
              group(
                `pip-${k}`,
                Object.assign({}, FILL, {
                  'border-radius': '0.7em',
                  'background-color': 'currentColor',
                }),
                null,
                { animations: [loop30(PIPS[k])] }
              ),
            ]
          )
        ),
        { $styles: rects([[null, { right: '0' }]]) }
      ),
    ],
    {
      $styles: r.$styles,
      when: storyWhen({
        cases: { portrait: false, wide: false, ultrawide: false },
        def: true,
      }),
    }
  );
};

const storyDockedPortrait = () => {
  const sz = SIZES.portrait;
  const r = panelRects([0, 35, 100, 65], []);
  // A hairline rule separates the three blocks.
  const rule = () =>
    group(undefined, {
      height: '0.3em',
      'flex-shrink': '0',
      margin: '1.6em 0.8em',
      'background-color': 'currentColor',
      opacity: '0.35',
    });
  return group(
    'story-docked-portrait',
    Object.assign({}, r.style, column),
    [
      group(
        'docked-tiles',
        Object.assign(
          {
            height: em(sz.visual + sz.value * 1.2 + sz.label * LABEL_LINES),
            'flex-shrink': '0',
            'min-height': '0',
          },
          row
        ),
        tiles(sz, false)
      ),
      rule(),
      group(
        'docked-hours',
        Object.assign({ flex: '50 1 0', 'min-height': '0' }, row),
        range(6).map((i) => hourColumn(i, sz, false))
      ),
      rule(),
      group(
        'docked-week',
        Object.assign({ flex: '108 1 0', 'min-height': '0' }, column),
        range(7).map((i) => weekRow(i, sz))
      ),
    ],
    {
      $styles: r.$styles,
      when: storyWhen({ cases: { portrait: true }, def: false }),
    }
  );
};

const storyDockedStrip = () => {
  const sz = SIZES.strip;
  const r = panelRects(
    [54, 0, 46, 100],
    [[shape('ultrawide'), [34, 0, 66, 100]]]
  );
  return group(
    'story-docked-strip',
    Object.assign({}, r.style, row),
    [
      // One row of four tiles, vertically centred next to the week.
      group(
        'strip-tiles',
        Object.assign(
          {
            width: '44%',
            'flex-shrink': '0',
            margin: '0 2em',
            'align-items': 'center',
          },
          row
        ),
        tiles(sz, false),
        { when: sw('@shape', { ultrawide: true }, false) }
      ),
      group(
        'strip-week',
        Object.assign({ flex: '1 1 0', 'min-width': '0' }, row),
        range(7).map((i) => weekColumn(i, sz, false))
      ),
    ],
    {
      $styles: r.$styles,
      when: storyWhen({ cases: { wide: true, ultrawide: true }, def: false }),
    }
  );
};

// ---------------------------------------------------------------------------
// Root

// Landscape: a tall ellipse bleeding off the inline-end edge, whose curve
// runs between the hero and the story column (a circle's edge cut through
// the tiles). Other shapes: a circle off a corner, behind the glyph.
const CORNER = (top, side, size) => ({
  top: em(top),
  'margin-top': '0',
  'margin-left': '0',
  'margin-right': '0',
  width: em(size),
  height: em(size),
  [side[0]]: em(side[1]),
  [side[0] === 'left' ? 'right' : 'left']: 'auto',
});
// Centred on the hero-only portrait stage (4-40% of the safe area, whose
// top is 10em and height 100% - 20em): centre at 22% + 5.6em.
const PORTRAIT_DISC = {
  top: '22%',
  'margin-top': '-64.4em',
  width: '140em',
  height: '140em',
  left: '50%',
  right: 'auto',
  'margin-left': '-70em',
  'margin-right': '-70em',
};
const slab = () =>
  group(
    'slab',
    {
      position: 'absolute',
      top: '50%',
      'margin-top': '-130em',
      right: '-40em',
      left: 'auto',
      width: '140em',
      height: '260em',
      'border-radius': '50%',
      'background-color': byArt('rgba(255,255,255,0.14)', 'rgba(10,20,40,0.1)'),
    },
    null,
    {
      $styles: rects([
        [null, { right: '-40em', left: 'auto' }],
        [{ '@shape': 'square' }, CORNER(-60, ['right', -58], 150)],
        // Hero-only portrait: a disc centred behind the glyph; with the
        // story, a corner circle that holds the glyph beside the numeral.
        [{ '@shape': 'portrait' }, PORTRAIT_DISC],
        // Clear of the numeral and unit (which end near 45% of the width).
        [shape('portrait', V2), CORNER(-56, ['right', -50], 160)],
        [shape('portrait', NOW), PORTRAIT_DISC],
        [{ '@shape': 'wide' }, CORNER(-60, ['left', -40], 130)],
        [{ '@shape': 'ultrawide' }, CORNER(-60, ['left', -40], 130)],
        // Compact non-tall layouts keep the glyph on the left in every locale.
        [COMPACT, CORNER(-60, ['left', -40], 130), false],
        [shape('portrait', COMPACT), CORNER(-60, ['right', -50], 170)],
        [shape('square', COMPACT), CORNER(-45, ['right', -40], 150)],
      ]),
      animations: [
        entrance({
          scale: 0.6,
          autoAlpha: 0,
          transformOrigin: '50% 50%',
          duration: 1.1,
          ease: 'power3.out',
        }),
      ],
    }
  );

// Burn-in protection: 0.6em steps on a 120 s period, mid-chapter (15 s into
// each 30 s cycle) so they never coincide with a chapter crossfade. It is
// screen protection rather than ambient motion, so it also runs under
// motion "still": four 0.9 s tweens of the hero every two minutes.
const BURN_IN = ambient([
  { to: { x: '0.6em', duration: 0.9, delay: 14.1 } },
  { to: { y: '0.6em', duration: 0.9, delay: 29.1 } },
  { to: { x: 0, duration: 0.9, delay: 29.1 } },
  { to: { y: 0, duration: 0.9, delay: 29.1 } },
  { set: { y: 0, delay: 15 } },
]);

// Larger on portrait and ultrawide screens, whose em is small, and in
// compact zones (the attribution must stay readable).
const COLOPHON_SIZE = (large, regular, compact) =>
  sw(
    '@size',
    { compact },
    sw('@shape', { portrait: large, ultrawide: large }, regular)
  );
const colophon = () =>
  group(
    'colophon',
    {
      position: 'absolute',
      bottom: '1em',
      right: '8em',
      left: 'auto',
      height: COLOPHON_SIZE('5.6em', '3.6em', '5.4em'),
      width: '60%',
    },
    [
      fitText(
        'colophon-text',
        key('data.attribution', 'Open-Meteo'),
        { opacity: '0.75', 'text-align': 'end', 'line-height': '1.2' },
        {
          baseSize: COLOPHON_SIZE(4.6, 3, 4.4),
          maxSize: COLOPHON_SIZE(4.6, 3, 4.4),
        }
      ),
    ],
    {
      $styles: rects([[null, { right: '8em', left: 'auto' }]]),
      animations: [entrance({ autoAlpha: 0, duration: 0.8, delay: 1.4 })],
    }
  );

const template = () =>
  group(
    'weather',
    {
      position: 'relative',
      width: '100%',
      height: '100%',
      overflow: 'hidden',
      'font-size': '1em',
      'font-family': LABEL_FONT,
      'font-weight': '600',
      'background-color': GROUND,
      color: ACCENT,
      '-webkit-text-fill-color': INK,
      direction: sw('data.display_locale', { ar: 'rtl' }, 'ltr'),
    },
    [
      group('veil', Object.assign({}, FILL, { 'background-color': VEIL })),
      slab(),
      group(
        'safe',
        {
          position: 'absolute',
          top: '6em',
          bottom: '6em',
          left: '8em',
          right: '8em',
        },
        [
          heroShift(),
          stage(),
          storyPaged(),
          storyDockedPortrait(),
          storyDockedStrip(),
        ],
        {
          $styles: [
            {
              filter: { '@shape': 'portrait' },
              style: { top: '10em', bottom: '10em' },
            },
          ],
        }
      ),
      colophon(),
    ],
    // Previews parked at 0:00 show the settled poster: every entrance has
    // finished (the colophon ends at 2.2 s) and chapter 2 starts at 10 s.
    { fontScale: true, previewTime: 2500 }
  );

// ---------------------------------------------------------------------------
// Output

/** JSON with keys sorted recursively, so builds are byte-stable. */
const stable = (value) =>
  Array.isArray(value)
    ? value.map(stable)
    : value && typeof value === 'object'
      ? Object.keys(value)
          .sort()
          .reduce((acc, k) => {
            if (value[k] !== undefined) acc[k] = stable(value[k]);
            return acc;
          }, {})
      : value;

// Minified: the file is generated (and diffed through this script).
const build = () => JSON.stringify(stable(template())) + '\n';

if (require.main === module) {
  const json = build();
  const check = process.argv.includes('--check');
  let stale = false;
  for (const file of OUTPUTS) {
    if (check) {
      const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      if (current !== json) {
        console.error(`${path.relative(process.cwd(), file)} is out of date`);
        stale = true;
      }
    } else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, json);
      console.log(
        `wrote ${path.relative(process.cwd(), file)} (${Buffer.byteLength(json)} bytes)`
      );
    }
  }
  process.exit(stale ? 1 : 0);
}

module.exports = { build, loop30, sumKeyframes };

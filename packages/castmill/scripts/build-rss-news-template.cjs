#!/usr/bin/env node
/*
 * Builds the template of the "rss-news" system widget (the editorial design).
 *
 * The template is plain JSON for the player's template engine. It is
 * generated because it repeats structures: five layouts, their portrait
 * variants, progress segments and the front page's story slots.
 *
 * Writes two identical files:
 *   - priv/repo/migrations/data/20261215090000_rss_news_template.json
 *     (frozen input of the migration that installs the template)
 *   - ../player/tests/fixtures/rss-news-template.json (rendered by player specs)
 *
 * Usage: node packages/castmill/scripts/build-rss-news-template.cjs [--check]
 *   --check  exits 1 if the files on disk differ from a fresh build.
 *
 * Design rules (see agents/systems/RSS-NEWS-WIDGET.md):
 *   R1 text always fits: headlines only shrink (autofit without minSize);
 *      descriptions shrink down to `autoscroll.minSize`, then scroll slowly
 *      on players that have `autoscroll`. Older players keep shrinking them,
 *      so they show the whole text without scrolling.
 *   R2 every story layout is a paginated-list with `activeOnly`, so each page
 *      has its own timeline (scroll, Ken Burns, entrance). Players without
 *      `activeOnly` show the same pages with the classic list.
 *   R3 texts are never animated; wrapper groups are.
 *   R4 every `switch` has `cases.default`.
 * The CSS stays inside what a Chrome 38 (Android 5.1 / old WebOS) player
 * renders: flexbox with margins (no gap), absolute positioning in %/em, rgba,
 * static gradients, 2D transforms and opacity only (plus `translateZ(0)`,
 * see LAYER).
 */
'use strict';

const fs = require('fs');
const path = require('path');

const CASTMILL = path.resolve(__dirname, '..');
const OUTPUTS = [
  path.join(
    CASTMILL,
    'priv/repo/migrations/data/20261215090000_rss_news_template.json',
  ),
  path.join(CASTMILL, '../player/tests/fixtures/rss-news-template.json'),
];

// The widget's max_items maximum: positions run from 1 to MAX_ITEMS.
const MAX_ITEMS = 100;
// Progress bars show one segment per story (or front page) up to these.
const MAX_SEGMENTS = 20;
const FRONT_PAGE_SIZE = 3;
// The page_duration maximum.
const MAX_PAGE_SECONDS = 60;
const MAX_FRONT_SEGMENTS = 12;

// ---------------------------------------------------------------------------
// Binding helpers

/** A switch binding; `def` becomes `cases.default` (R4). */
const sw = (key, cases, def) => ({
  switch: { key, cases: Object.assign({}, cases, { default: def }) },
});
const key = (k, def) =>
  def === undefined ? { key: k } : { key: k, default: def };
const fmt = (f) => ({ fmt: f });
const first = (...values) => ({ first: values });
const cond = (k, test, then, otherwise) => ({
  cond: Object.assign({ key: k }, test, { then, else: otherwise }),
});
const range = (from, to) => {
  const out = [];
  for (let i = from; i <= to; i++) out.push(i);
  return out;
};
const byPosition = (fn, def) =>
  sw(
    '$.position',
    range(1, MAX_ITEMS).reduce((acc, p) => {
      acc[p] = fn(p);
      return acc;
    }, {}),
    def,
  );

// ---------------------------------------------------------------------------
// Options

const THEME = (night, poster, brand) =>
  sw('options.theme', { poster, brand }, night);
const BG = THEME('#0B111C', '#F1ECE3', '#0D3A8A');
const INK = THEME('#F5F1E8', '#15171B', '#FFFFFF');
const MUTED = THEME(
  'rgba(245,241,232,0.66)',
  'rgba(21,23,27,0.68)',
  'rgba(255,255,255,0.76)',
);
const FAINT = THEME(
  'rgba(245,241,232,0.16)',
  'rgba(21,23,27,0.14)',
  'rgba(255,255,255,0.22)',
);
const ACCENT = THEME('#FFB81C', '#D9411E', key('options.accent', '#7FE0C2'));
const ON_ACCENT = THEME('#14110A', '#FFFFFF', '#07263F');
// Edge fades of the scrolling lists: the background, opaque and clear.
const BG_CLEAR = THEME(
  'rgba(11,17,28,0)',
  'rgba(241,236,227,0)',
  'rgba(13,58,138,0)',
);

// Over a photo, text is always light (the scrim is dark).
const SHOWS_PHOTO = (photo, plain) =>
  sw(
    'options.show_image',
    { false: plain },
    sw('$.image', { '': plain }, photo),
  );
const PHOTO_INK = SHOWS_PHOTO('#F5F1E8', INK);
const PHOTO_MUTED = SHOWS_PHOTO('rgba(245,241,232,0.78)', MUTED);
const PHOTO_FAINT = SHOWS_PHOTO('rgba(255,255,255,0.24)', FAINT);
const HAS_PHOTO = SHOWS_PHOTO(true, false);
const NO_PHOTO = SHOWS_PHOTO(false, true);

const PAGE_SECONDS = key('options.page_duration', 12);
// Ken Burns covers the page: the image's duration is in milliseconds.
// Bindings can't multiply, so a binary search of `cond`s maps the seconds,
// which may be fractional (playlist durations are in ms), to whole seconds
// rounded up: the motion never ends before the page.
const secondsToMs = (from, to) => {
  if (from === to) return from * 1000;
  const mid = Math.floor((from + to) / 2);
  return cond(
    'options.page_duration',
    { lte: mid },
    secondsToMs(from, mid),
    secondsToMs(mid + 1, to),
  );
};
const PAGE_MS = cond(
  'options.page_duration',
  { gte: 0 },
  secondsToMs(3, MAX_PAGE_SECONDS),
  12000,
);
const MOTION = sw(
  'options.motion',
  { still: 'none', calm: { effect: 'zoom-in', scale: 1.06 } },
  { effect: 'ken-burns', scale: 1.14 },
);
const TRANSITION = sw('options.motion', { still: 'none' }, 'fade');

// `layout: auto` (and unknown values): a ticker on bars, a typographic
// poster for feeds without images, else the photo spotlight.
const AUTO_IS = (layout) =>
  sw(
    '@shape',
    { wide: layout === 'ticker', ultrawide: layout === 'ticker' },
    sw(
      'options.show_image',
      { false: layout === 'poster' },
      sw('data.imageCount', { 0: layout === 'poster' }, layout === 'spotlight'),
    ),
  );
const LAYOUTS = ['spotlight', 'frontpage', 'river', 'poster', 'ticker'];
// The front page places stories by `position`, which payloads cached before
// the fetcher emitted it lack: those show the spotlight instead.
const HAS_POSITIONS = (then, otherwise) =>
  sw('data.items[0].position', { 1: then }, otherwise);
const LAYOUT_IS = (layout) =>
  sw(
    'options.layout',
    Object.assign(
      LAYOUTS.reduce((acc, l) => {
        acc[l] = l === layout;
        return acc;
      }, {}),
      {
        frontpage:
          layout === 'frontpage'
            ? HAS_POSITIONS(true, false)
            : layout === 'spotlight'
              ? HAS_POSITIONS(false, true)
              : false,
      },
    ),
    AUTO_IS(layout),
  );

const RTL_LANGUAGES = [
  'ar',
  'ar-ae',
  'ar-dz',
  'ar-eg',
  'ar-iq',
  'ar-jo',
  'ar-kw',
  'ar-lb',
  'ar-ma',
  'ar-qa',
  'ar-sa',
  'ar-sy',
  'ar-tn',
  'fa',
  'fa-ir',
  'he',
  'he-il',
  'iw',
  'ur',
  'ur-pk',
];
// The fetcher sets feedDirection from the language tag; payloads cached
// before it did are matched on the tag in its usual spellings.
const RTL_TAGS = {};
RTL_LANGUAGES.forEach((tag) => {
  const [lang, region] = tag.split('-');
  const variants = region
    ? [
        `${lang}-${region}`,
        `${lang}-${region.toUpperCase()}`,
        `${lang}_${region.toUpperCase()}`,
        `${lang.toUpperCase()}-${region.toUpperCase()}`,
      ]
    : [lang, lang.toUpperCase()];
  variants.forEach((variant) => (RTL_TAGS[variant] = 'rtl'));
});
const DIRECTION = sw(
  'data.feedDirection',
  { rtl: 'rtl', ltr: 'ltr' },
  sw('data.feedLanguage', RTL_TAGS, 'ltr'),
);

// ---------------------------------------------------------------------------
// Type

const SERIF =
  'CastmillNewsSerif, "Noto Serif", Georgia, "Times New Roman", serif';
const SANS =
  '"Noto Sans", Roboto, "Helvetica Neue", "Segoe UI", "Open Sans", Arial, sans-serif';
const NUMERALS =
  'CastmillWeatherNumerals, "Roboto Condensed", "Arial Narrow", sans-serif';

// ---------------------------------------------------------------------------
// Component helpers

const group = (name, style, components, extra) =>
  Object.assign(
    { type: 'group', name, style },
    components && components.length ? { components } : {},
    extra || {},
  );
/**
 * A text sized by its content. (The player gives texts without a width or
 * height 100% of their parent, for autofit.)
 */
const text = (name, value, style, extra) =>
  Object.assign(
    {
      type: 'text',
      name,
      opts: { text: value },
      style: Object.assign({ width: 'auto', height: 'auto' }, style),
    },
    extra,
  );
/** A text that fills its box: autofit measures it against the box. */
const FIT_BOX = { width: '100%', height: '100%' };
/** A wrapping text sized by autofit (`fit`) and maybe `autoscroll`. */
const fitText = (name, value, style, fit, scroll, extra) =>
  Object.assign(
    text(
      name,
      value,
      Object.assign({ 'white-space': 'normal' }, FIT_BOX, style),
      extra,
    ),
    {
      opts: Object.assign(
        { text: value, autofit: fit },
        scroll ? { autoscroll: scroll } : {},
      ),
    },
  );
/** A one-line text that shrinks to fit its box. */
const lineText = (name, value, style, size, extra) =>
  Object.assign(
    text(
      name,
      value,
      Object.assign({ 'white-space': 'nowrap' }, FIT_BOX, style),
      extra,
    ),
    { opts: { text: value, autofit: { baseSize: size, maxSize: size } } },
  );
// Old WebKit (e.g. Chrome 53) doesn't round the clip of a moving photo
// layer; a mask makes rounded boxes clip it.
const ROUND_CLIP = '-webkit-radial-gradient(white, black)';
/**
 * A story photo. It is `optional`: players that can't load it (e.g. an
 * untrusted certificate on an old device) turn it transparent instead of
 * holding the page, which shows the `photoPlaceholder` behind it. While it
 * loads, it is drawn on the page background, hiding the placeholder.
 */
const image = (name, url, style, extra) =>
  Object.assign(
    {
      type: 'image',
      name,
      opts: {
        url,
        size: 'cover',
        motion: MOTION,
        duration: PAGE_MS,
        optional: true,
      },
      style: Object.assign(
        { overflow: 'hidden', 'background-color': BG },
        style,
      ),
    },
    extra,
  );
/** Still photos: a crawl has no pages. */
const stillImage = (name, url, style) =>
  Object.assign(image(name, url, style), {
    opts: { url, size: 'cover', optional: true },
  });
/**
 * Shown where a photo failed to load: the accent with the feed's initials,
 * `size` sets the badge's size and `place` its position.
 */
// A `wash` below 1 lays the accent thinly over the page background, for
// full-bleed photos where a solid accent would shout. `badgeStyles` moves the
// badge on some screen shapes.
const photoPlaceholder = (name, size, place, wash = 1, badgeStyles) =>
  group(
    `${name}-placeholder`,
    Object.assign({}, FILL, {
      'background-color': wash < 1 ? BG : ACCENT,
      'background-image':
        'linear-gradient(135deg, rgba(255,255,255,0.14) 0%, rgba(255,255,255,0) 50%, rgba(0,0,0,0.18) 100%)',
      'font-size': `${size}em`,
    }),
    [
      ...(wash < 1
        ? [
            group(
              `${name}-wash`,
              Object.assign({}, FILL, {
                'background-color': ACCENT,
                opacity: String(wash),
              }),
              [],
            ),
          ]
        : []),
      group(
        `${name}-badge`,
        Object.assign(
          {},
          ROW,
          {
            position: 'absolute',
            'justify-content': 'center',
            'min-width': '2.4em',
            height: '2.4em',
            padding: '0 0.5em',
            'box-sizing': 'border-box',
            'border-radius': '0.45em',
            'background-color': ON_ACCENT,
          },
          place,
        ),
        [
          text(`${name}-initials`, key('data.feedInitials', ''), {
            color: ACCENT,
            'font-family': SANS,
            'font-size': '0.95em',
            'font-weight': '800',
            'letter-spacing': '-0.02em',
            'line-height': '1',
            'white-space': 'nowrap',
          }),
        ],
        Object.assign(
          { when: key('data.feedInitials') },
          badgeStyles ? { $styles: badgeStyles } : {},
        ),
      ),
    ],
  );
const BOTTOM_LEFT = { left: '0.6em', bottom: '0.6em' };

const FILL = {
  position: 'absolute',
  left: '0',
  top: '0',
  width: '100%',
  height: '100%',
};
const ROW = {
  display: 'flex',
  'flex-direction': 'row',
  'align-items': 'center',
};
const COLUMN = { display: 'flex', 'flex-direction': 'column' };
/**
 * A box sized by flex, filled by a fitted text. Chrome 38 (old webOS) can't
 * resolve the text's `height: 100%` in such a box, so autofit would measure
 * it as empty and shrink it to nothing; the text flexes in the box instead.
 */
const fillBox = (name, style, child, extra) =>
  group(
    name,
    Object.assign({}, COLUMN, style),
    [
      Object.assign({}, child, {
        style: Object.assign({}, child.style, {
          flex: '1 1 0em',
          'min-height': '0',
        }),
      }),
    ],
    extra,
  );
// Chrome 83 WebViews (Android 11 players) paint an animated GPU layer (a Ken
// Burns photo, a scroller) over its later siblings inside a rotated (portrait)
// player. Overlays of moving content get their own layer so they stay on top.
const LAYER = { transform: 'translateZ(0)' };

/** The same style for portrait and square widgets (the tall compositions). */
const tall = (style) => [
  { filter: { '@shape': 'portrait' }, style },
  { filter: { '@shape': 'square' }, style },
];

/**
 * A one-shot entrance of a story's text (R3: on a wrapper group). A page's
 * timeline loops over its content (for short videos), so the entrance holds
 * its end state for the longest page: it plays once per page.
 */
const entrance = (vars) => {
  const seconds = 0.9;
  return {
    coast: true,
    keyframes: [
      { from: Object.assign({ duration: seconds, ease: 'power3.out' }, vars) },
      {
        set: {
          autoAlpha: 1,
          delay: +(MAX_PAGE_SECONDS - seconds - (vars.delay || 0)).toFixed(2),
        },
      },
    ],
  };
};

/** A description: shrinks to `min`, then scrolls through the page (R1). */
const description = (name, size, min, color, extra) =>
  fitText(
    name,
    key('$.description', ''),
    { color, 'line-height': '1.5', overflow: 'hidden' },
    { baseSize: size, maxSize: size },
    {
      minSize: min,
      delay: 2.5,
      hold: 1.5,
      duration: PAGE_SECONDS,
      speed: sw('options.motion', { calm: 0.4 }, 0.5),
      fade: 0.75,
    },
    extra,
  );

/**
 * A headline that fills its box: largest size up to `max`, never scrolled.
 * `anchor` aligns it in its box (flex-end: on the text below it). It is
 * anchored across a row: Chrome 38 (old webOS) shrinks a column's text to the
 * box, so autofit would never see it overflow.
 */
const headline = (name, max, style, anchor = 'flex-end') =>
  fitText(
    name,
    key('$.title', ''),
    Object.assign(
      {
        display: 'flex',
        'flex-direction': 'row',
        'align-items': anchor,
        'font-family': SERIF,
        'font-weight': '600',
        'line-height': '1.08',
        'letter-spacing': '-0.012em',
        overflow: 'hidden',
      },
      style,
    ),
    { maxSize: max },
  );

const CATEGORY = first(key('$.categories[0]'), key('$.source'));
const STORY_TIME = fmt("{$.pubDate | date:'ddd HH:mm'}");
const CLOCK = fmt("{@now | date:'HH:mm'}");
const TODAY = fmt("{@now | date:'dddd D MMMM'}");
/** The story's index as two digits (01, 02, …). */
const NUMBER = byPosition((p) => (p < 10 ? `0${p}` : String(p)), '');

const kicker = (name, size, color, muted) =>
  group(
    name,
    Object.assign({}, ROW, {
      'flex-shrink': '0',
      height: '1.4em',
      'font-size': `${size}em`,
      'font-weight': '700',
      'letter-spacing': '0.14em',
      'text-transform': 'uppercase',
      'white-space': 'nowrap',
      overflow: 'hidden',
    }),
    [
      group(`${name}-rule`, {
        width: '2.2em',
        height: '0.24em',
        'flex-shrink': '0',
        'margin-right': '0.9em',
        'margin-left': '0',
        'background-color': ACCENT,
      }),
      text(`${name}-category`, CATEGORY, {
        color,
        'flex-shrink': '1',
        'min-width': '0',
        overflow: 'hidden',
        'text-overflow': 'ellipsis',
      }),
      text(
        `${name}-time`,
        STORY_TIME,
        {
          color: muted,
          'flex-shrink': '0',
          'margin-left': '0.9em',
          'margin-right': '0.9em',
          'letter-spacing': '0.06em',
        },
        { when: key('$.pubDate') },
      ),
    ],
  );

/** The feed's name, after an accent mark. */
// Rounds computed sizes (2.3 * 1.15 is 2.6449999999999996 in floating point).
const round = (n) => Math.round(n * 1000) / 1000;

const masthead = (name, size, color, extra) =>
  group(
    name,
    Object.assign({}, ROW, {
      'flex-shrink': '0',
      height: `${round(size * 2)}em`,
      overflow: 'hidden',
    }),
    [
      group(`${name}-mark`, {
        width: `${round(size * 0.34)}em`,
        height: `${round(size * 1.6)}em`,
        'flex-shrink': '0',
        'margin-right': `${round(size * 0.7)}em`,
        'margin-left': '0',
        'background-color': ACCENT,
      }),
      lineText(
        `${name}-title`,
        key('data.feedTitle', ''),
        {
          flex: '1',
          'min-width': '0',
          height: '100%',
          display: 'flex',
          'align-items': 'center',
          color,
          'font-weight': '600',
          'letter-spacing': '0.01em',
          overflow: 'hidden',
        },
        round(size * 1.15),
      ),
    ],
    extra,
  );

const clock = (name, size, color, extra) =>
  text(
    name,
    CLOCK,
    {
      'flex-shrink': '0',
      'font-family': NUMERALS,
      'font-size': `${size}em`,
      'font-weight': '600',
      'line-height': '1',
      'white-space': 'nowrap',
      color,
    },
    extra,
  );

/**
 * Progress: one segment per story (or front page), up to `count`. Earlier
 * segments are full and the current one fills during the page. Hidden when
 * the feed has more stories than segments.
 *
 * Two rows of segments draw the bar's color: a faint track and, over it,
 * the reached segments. The faint colors are the ink at these opacities, so
 * the bar's color and opacity are bound once, not in every segment.
 *
 * Animations have fixed durations, so the fill moves over the longest page
 * and is `MAX_PAGE_SECONDS / page_duration` times as wide as its segment:
 * it is full when the page ends. It moves even with `motion: still`: it
 * tells the time left.
 */
// `concat` is as old as `cond`; old players' engines support `calc`.
const PROGRESS_FILL_WIDTH = {
  concat: [`calc(${MAX_PAGE_SECONDS * 100}% / `, PAGE_SECONDS, ')'],
};
const FAINT_OPACITY = THEME(0.16, 0.14, 0.22);
const PHOTO_FAINT_OPACITY = SHOWS_PHOTO(0.24, FAINT_OPACITY);
const progress = (name, count, step, on, faint, style) => {
  const row = Object.assign({}, ROW, FILL);
  const segments = (part, segment) =>
    range(0, count - 1).map((k) =>
      segment(k, `${name}-${part}-${k + 1}`, {
        flex: '1',
        height: '100%',
        'margin-left': k ? '0.9em' : '0',
        'border-radius': '0.22em',
        // Segments past the feed's end stay out of the row (no `when`:
        // the fills' animations must mount with the page).
        display: k
          ? sw(
              `data.items[${k * step}].position`,
              { [k * step + 1]: 'block' },
              'none',
            )
          : 'block',
      }),
    );
  return group(
    name,
    Object.assign({}, ROW, { 'flex-shrink': '0', height: '0.44em' }, style, {
      position: 'relative',
      color: on,
      display: sw(
        `data.items[${count * step}].position`,
        { [count * step + 1]: 'none' },
        'flex',
      ),
    }),
    [
      group(
        `${name}-track`,
        Object.assign({}, row, { opacity: faint }),
        segments('track', (k, n, segment) =>
          group(
            n,
            Object.assign(segment, { 'background-color': 'currentColor' }),
          ),
        ),
      ),
      group(
        `${name}-fills`,
        row,
        segments('fill', (k, n, segment) => {
          const current = range(k * step + 1, (k + 1) * step).reduce(
            (acc, p) => {
              acc[p] = 'block';
              return acc;
            },
            {},
          );
          return group(
            n,
            Object.assign(segment, {
              position: 'relative',
              overflow: 'hidden',
              'background-color': cond(
                '$.position',
                { gte: (k + 1) * step + 1 },
                'currentColor',
                'transparent',
              ),
            }),
            [
              group(
                `${n}-bar`,
                {
                  position: 'absolute',
                  left: '0',
                  top: '0',
                  width: PROGRESS_FILL_WIDTH,
                  height: '100%',
                  'border-radius': '0.22em',
                  'background-color': 'currentColor',
                  display: sw('$.position', current, 'none'),
                },
                null,
                {
                  animations: [
                    {
                      decorative: true,
                      // Stays full while the page transitions out.
                      coast: true,
                      keyframes: [
                        {
                          from: {
                            xPercent: -100,
                            duration: MAX_PAGE_SECONDS,
                            ease: 'none',
                          },
                        },
                      ],
                    },
                  ],
                },
              ),
            ],
          );
        }),
      ),
    ],
  );
};

/** A paginated list of the stories with page-local timelines (R2). */
const stories = (name, pageSize, component, style, extra) =>
  Object.assign(
    {
      type: 'paginated-list',
      name,
      style: Object.assign({}, FILL, style),
      opts: {
        items: key('data.items'),
        activeOnly: true,
        pageSize,
        pageDuration: PAGE_SECONDS,
        transition: TRANSITION,
        transitionDuration: 1.6,
      },
      component,
    },
    extra || {},
  );

// ---------------------------------------------------------------------------
// 1. Spotlight: one story at a time over its photo

const spotlightStory = () =>
  group('spotlight-story', Object.assign({}, FILL, { overflow: 'hidden' }), [
    group(
      'spotlight-photo-box',
      FILL,
      [
        photoPlaceholder(
          'spotlight-photo',
          3,
          { right: '1.4em', top: '1.4em' },
          0.22,
          tall({
            right: 'auto',
            top: '50%',
            left: '50%',
            transform: 'translate(-50%, -50%)',
          }),
        ),
        image('spotlight-photo', key('$.image', ''), FILL),
      ],
      { when: HAS_PHOTO, $styles: tall({ height: '58%' }) },
    ),
    group(
      'spotlight-scrim',
      Object.assign({}, FILL, LAYER, {
        background:
          'linear-gradient(to right, rgba(6,9,14,0.94) 0%, rgba(6,9,14,0.86) 34%, rgba(6,9,14,0.35) 58%, rgba(6,9,14,0) 72%)',
      }),
      null,
      {
        when: HAS_PHOTO,
        $styles: tall({
          background:
            'linear-gradient(to bottom, rgba(6,9,14,0.55) 0%, rgba(6,9,14,0) 16%, rgba(6,9,14,0) 34%, rgba(6,9,14,0.86) 50%, rgba(6,9,14,1) 57.5%)',
        }).concat({
          // Square headlines start near the top: darken the whole photo.
          filter: { '@shape': 'square' },
          style: {
            background:
              'linear-gradient(to bottom, rgba(6,9,14,0.78) 0%, rgba(6,9,14,0.62) 30%, rgba(6,9,14,0.88) 50%, rgba(6,9,14,1) 57.5%)',
          },
        }),
      },
    ),
    group(
      'spotlight-vignette',
      Object.assign({}, FILL, LAYER, {
        background:
          'linear-gradient(to bottom, rgba(6,9,14,0.5) 0%, rgba(6,9,14,0) 22%, rgba(6,9,14,0) 70%, rgba(6,9,14,0.55) 100%)',
      }),
      null,
      { when: HAS_PHOTO, $styles: tall({ opacity: '0' }) },
    ),
    group(
      'spotlight-panel',
      Object.assign({}, COLUMN, {
        position: 'absolute',
        right: '0',
        top: '0',
        bottom: '0',
        width: '38%',
        padding: '9em',
        'box-sizing': 'border-box',
        'justify-content': 'flex-end',
        'background-color': ACCENT,
        color: ON_ACCENT,
      }),
      [
        text('spotlight-number', NUMBER, {
          'font-family': NUMERALS,
          'font-size': '44em',
          'font-weight': '600',
          'line-height': '0.8',
          'letter-spacing': '-0.04em',
          'white-space': 'nowrap',
          height: 'auto',
        }),
        lineText(
          'spotlight-panel-category',
          CATEGORY,
          {
            height: '4.2em',
            'margin-top': '2.8em',
            'font-weight': '700',
            'letter-spacing': '0.14em',
            'text-transform': 'uppercase',
          },
          3.2,
        ),
      ],
      {
        when: NO_PHOTO,
        $styles: tall({
          left: '0',
          bottom: 'auto',
          width: 'auto',
          height: '40%',
        }),
      },
    ),
    group(
      'spotlight-column',
      Object.assign({}, COLUMN, LAYER, {
        position: 'absolute',
        left: '11em',
        top: '9em',
        bottom: '9em',
        width: '44%',
      }),
      [
        progress(
          'spotlight-progress',
          MAX_SEGMENTS,
          1,
          PHOTO_INK,
          PHOTO_FAINT_OPACITY,
        ),
        group(
          'spotlight-body',
          Object.assign({}, COLUMN, {
            flex: '1',
            'min-height': '0',
            'padding-top': '4em',
          }),
          [
            kicker('spotlight-kicker', 2.3, ACCENT, PHOTO_MUTED),
            fillBox(
              'spotlight-headline-box',
              { flex: '1', 'min-height': '0', 'margin-top': '2.2em' },
              headline('spotlight-headline', 8.8, { color: PHOTO_INK }),
            ),
            group(
              'spotlight-description-box',
              {
                'flex-shrink': '0',
                height: '23em',
                'margin-top': '2.6em',
                overflow: 'hidden',
              },
              [description('spotlight-description', 3.1, 2.6, PHOTO_MUTED)],
              {
                when: key('$.description'),
                $styles: tall({ height: '30em' }),
              },
            ),
          ],
          { animations: [entrance({ autoAlpha: 0, y: '3em', delay: 0.4 })] },
        ),
        group(
          'spotlight-footer',
          Object.assign({}, ROW, {
            'flex-shrink': '0',
            'margin-top': '4.4em',
            'padding-top': '2.4em',
            'border-top': '0.16em solid',
            'border-color': PHOTO_FAINT,
          }),
          [
            masthead('spotlight-masthead', 2.3, PHOTO_INK, {
              style: Object.assign({}, ROW, {
                flex: '1',
                'min-width': '0',
                height: '4.6em',
                overflow: 'hidden',
              }),
            }),
            clock('spotlight-clock', 4.6, PHOTO_INK),
          ],
        ),
      ],
      {
        $styles: tall({
          left: '9em',
          right: '9em',
          top: '8em',
          width: 'auto',
        }),
      },
    ),
  ]);

const spotlight = () =>
  stories(
    'spotlight',
    1,
    spotlightStory(),
    {},
    { when: LAYOUT_IS('spotlight') },
  );

// ---------------------------------------------------------------------------
// 2. Front page: a lead story and two more per page

const SLOT_TOP = { left: '61.5%', top: '4.4em', width: '38.5%', height: '48%' };
const SLOT_BOTTOM = {
  left: '61.5%',
  top: '52%',
  width: '38.5%',
  height: '48%',
};
const TALL_SLOT_LEAD = { width: '100%', height: '58%' };
const TALL_SLOT_TOP = { left: '0', top: '60%', width: '100%', height: '20%' };
const TALL_SLOT_BOTTOM = {
  left: '0',
  top: '80%',
  width: '100%',
  height: '20%',
};
// Each page's lead is its first story with a photo (or its first story).
// A story sees its page through `data.items[i]`: positions are 1-based and
// run in item order, and a short last page lacks the later items.
const sameValue = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const photoAt = (q, p, yes, no) => {
  if (sameValue(yes, no)) return yes;
  const has = sw(
    q === p ? '$.image' : `data.items[${q - 1}].image`,
    { '': no },
    yes,
  );
  return q > p ? sw(`data.items[${q - 1}].position`, { [q]: has }, no) : has;
};
const SLOTS = ['lead', 'top', 'bottom'];
/** Story p's slot: the lead, then the others in order. */
const slotOf = (p, lead) => {
  const start = p - ((p - 1) % FRONT_PAGE_SIZE);
  if (p === lead) return 'lead';
  return SLOTS[
    1 +
      range(start, start + 2)
        .filter((q) => q !== lead)
        .indexOf(p)
  ];
};
const IN_SLOT = (slot) =>
  byPosition((p) => {
    const start = p - ((p - 1) % FRONT_PAGE_SIZE);
    const is = (lead) => slotOf(p, lead) === slot;
    return sw(
      'options.show_image',
      { false: is(start) },
      photoAt(
        start,
        p,
        is(start),
        photoAt(
          start + 1,
          p,
          is(start + 1),
          photoAt(start + 2, p, is(start + 2), is(start)),
        ),
      ),
    );
  }, slot === 'lead');

const frontLead = () =>
  group(
    'front-lead',
    Object.assign({}, COLUMN, FILL, {
      top: '4.4em',
      height: 'auto',
      bottom: '0',
    }),
    [
      group(
        'front-lead-photo-box',
        {
          position: 'relative',
          height: '50%',
          'flex-shrink': '0',
          'border-radius': '1.2em',
          overflow: 'hidden',
          '-webkit-mask-image': ROUND_CLIP,
          'margin-bottom': '3.2em',
        },
        [
          photoPlaceholder('front-lead-photo', 2.4, BOTTOM_LEFT),
          image('front-lead-photo', key('$.image', ''), FILL),
        ],
        { when: HAS_PHOTO },
      ),
      kicker('front-lead-kicker', 2, ACCENT, MUTED),
      fillBox(
        'front-lead-headline-box',
        { flex: '1.1', 'min-height': '0', 'margin-top': '1.4em' },
        headline('front-lead-headline', 6, { color: INK }, 'flex-start'),
      ),
      fillBox(
        'front-lead-description-box',
        {
          flex: '1',
          'min-height': '0',
          'margin-top': '1.6em',
          overflow: 'hidden',
        },
        description('front-lead-description', 2.7, 2.3, MUTED),
        { when: key('$.description') },
      ),
    ],
  );

const frontSide = () =>
  group(
    'front-side',
    Object.assign({}, ROW, FILL, {
      'align-items': 'stretch',
      'padding-top': '3.2em',
      'padding-bottom': '3.2em',
      'box-sizing': 'border-box',
    }),
    [
      group(
        'front-side-photo-box',
        {
          position: 'relative',
          width: '40%',
          'flex-shrink': '0',
          'border-radius': '1.2em',
          overflow: 'hidden',
          '-webkit-mask-image': ROUND_CLIP,
          'margin-right': '3.6em',
          'margin-left': '0',
        },
        [
          photoPlaceholder('front-side-photo', 2.2, BOTTOM_LEFT),
          image('front-side-photo', key('$.image', ''), FILL),
        ],
        { when: HAS_PHOTO },
      ),
      group(
        'front-side-text',
        Object.assign({}, COLUMN, { flex: '1', 'min-width': '0' }),
        [
          kicker('front-side-kicker', 1.9, ACCENT, MUTED),
          fillBox(
            'front-side-headline-box',
            { flex: '1', 'min-height': '0', 'margin-top': '1.4em' },
            headline('front-side-headline', 4.6, { color: INK }, 'flex-start'),
          ),
        ],
      ),
    ],
  );

// The page's stories come in one after another. A story fills one slot;
// the animations stay outside the `when` so they play from the page's start.
const frontSlot = (slot, style, tallStyle, children, delay, outside) =>
  group(
    `front-slot-${slot}`,
    Object.assign({ position: 'absolute' }, style),
    (outside || []).concat([
      group(`front-slot-${slot}-content`, FILL, children, {
        when: IN_SLOT(slot),
      }),
    ]),
    {
      animations: [entrance({ autoAlpha: 0, delay })],
      $styles: tall(tallStyle),
    },
  );

const frontStory = () =>
  group('front-story', FILL, [
    frontSlot(
      'lead',
      { left: '0', top: '0', width: '58%', height: '100%' },
      TALL_SLOT_LEAD,
      [group('front-lead-wrap', FILL, [frontLead()])],
      0.3,
      [
        // Every story of the page has a lead slot; the page's first story
        // draws the bar (outside the `when`, see progress).
        group(
          'front-progress-box',
          {
            position: 'absolute',
            left: '0',
            top: '0',
            width: '172.4%',
            display: byPosition(
              (p) => ((p - 1) % FRONT_PAGE_SIZE ? 'none' : 'block'),
              'block',
            ),
          },
          [
            progress(
              'front-progress',
              MAX_FRONT_SEGMENTS,
              FRONT_PAGE_SIZE,
              INK,
              FAINT_OPACITY,
            ),
          ],
          { $styles: tall({ width: '100%' }) },
        ),
      ],
    ),
    frontSlot(
      'top',
      SLOT_TOP,
      TALL_SLOT_TOP,
      [group('front-side-wrap', FILL, [frontSide()])],
      0.6,
    ),
    frontSlot(
      'bottom',
      SLOT_BOTTOM,
      TALL_SLOT_BOTTOM,
      [
        group('front-side-wrap', FILL, [frontSide()]),
        group('front-divider', {
          position: 'absolute',
          left: '0',
          right: '0',
          top: '0',
          height: '0.16em',
          'background-color': FAINT,
        }),
      ],
      0.9,
    ),
  ]);

const frontpage = () =>
  group(
    'frontpage',
    FILL,
    [
      group(
        'front-header',
        Object.assign({}, ROW, {
          position: 'absolute',
          left: '9em',
          right: '9em',
          top: '7.2em',
          height: '5em',
          'justify-content': 'space-between',
        }),
        [
          masthead('front-masthead', 2.3, INK, {
            style: Object.assign({}, ROW, {
              flex: '1',
              'min-width': '0',
              height: '4.6em',
              overflow: 'hidden',
            }),
          }),
          text('front-date', TODAY, {
            'flex-shrink': '0',
            'font-size': '2.3em',
            'white-space': 'nowrap',
            color: MUTED,
            'margin-left': '1.2em',
            'margin-right': '1.2em',
          }),
          clock('front-clock', 4.4, INK),
        ],
      ),
      stories('front-stories', FRONT_PAGE_SIZE, frontStory(), {
        left: '9em',
        top: '16em',
        width: 'auto',
        right: '9em',
        height: 'auto',
        bottom: '7.2em',
      }),
    ],
    { when: LAYOUT_IS('frontpage') },
  );

// ---------------------------------------------------------------------------
// 3. River: a very slow, continuous crawl of every story

const riverStory = () =>
  group(
    'river-story',
    Object.assign({}, ROW, {
      width: '100%',
      'align-items': 'flex-start',
      'padding-top': '4.4em',
      'padding-bottom': '4.4em',
      'border-bottom': '0.16em solid',
      'border-color': FAINT,
      'box-sizing': 'border-box',
    }),
    [
      text('river-time', fmt("{$.pubDate | date:'HH:mm'}"), {
        width: '3.1em',
        height: 'auto',
        'flex-shrink': '0',
        'font-family': NUMERALS,
        'font-size': '4.2em',
        'font-weight': '600',
        'line-height': '1.05',
        color: INK,
      }),
      group(
        'river-text',
        Object.assign({}, COLUMN, {
          flex: '1',
          'min-width': '0',
          'padding-right': '4em',
          'padding-left': '1em',
        }),
        [
          text('river-category', CATEGORY, {
            height: 'auto',
            'font-size': '1.9em',
            'font-weight': '700',
            'letter-spacing': '0.14em',
            'text-transform': 'uppercase',
            'margin-top': '0.3em',
            'margin-bottom': '0.7em',
            'white-space': 'nowrap',
            overflow: 'hidden',
            color: ACCENT,
          }),
          text('river-headline', key('$.title', ''), {
            height: 'auto',
            'font-family': SERIF,
            'font-size': '4.7em',
            'font-weight': '600',
            'line-height': '1.12',
            'word-wrap': 'break-word',
            color: INK,
          }),
          text(
            'river-description',
            fmt('{$.description | truncate:220}'),
            {
              height: 'auto',
              'font-size': '2.6em',
              'line-height': '1.5',
              'margin-top': '0.6em',
              'word-wrap': 'break-word',
              color: MUTED,
            },
            { when: key('$.description') },
          ),
        ],
      ),
      group(
        'river-photo-box',
        {
          position: 'relative',
          width: '30em',
          height: '20em',
          'flex-shrink': '0',
          'border-radius': '1.2em',
          overflow: 'hidden',
          '-webkit-mask-image': ROUND_CLIP,
        },
        [
          photoPlaceholder('river-photo', 2.2, BOTTOM_LEFT),
          stillImage('river-photo', key('$.image', ''), FILL),
        ],
        { when: HAS_PHOTO, $styles: tall({ width: '24em', height: '24em' }) },
      ),
    ],
  );

const river = () =>
  group(
    'river',
    FILL,
    [
      group(
        'river-rail',
        Object.assign({}, COLUMN, {
          position: 'absolute',
          left: '10em',
          top: '9em',
          bottom: '9em',
          width: '27%',
        }),
        [
          masthead('river-masthead', 2.3, INK),
          group('river-rail-space', { flex: '1', 'min-height': '0' }),
          text('river-rail-clock', CLOCK, {
            height: 'auto',
            'font-family': NUMERALS,
            'font-size': '24em',
            'font-weight': '600',
            'line-height': '0.95',
            'white-space': 'nowrap',
            color: INK,
          }),
          // Tall rails only have room for the masthead and the clock: the
          // rest would overflow onto the river.
          text(
            'river-rail-date',
            TODAY,
            {
              height: 'auto',
              'font-size': '3.2em',
              'margin-top': '0.4em',
              'white-space': 'nowrap',
              color: MUTED,
            },
            { $styles: tall({ display: 'none' }) },
          ),
          fitText(
            'river-rail-about',
            key('data.feedDescription', ''),
            {
              height: '9em',
              'margin-top': '4.8em',
              'padding-top': '2.4em',
              'border-top': '0.16em solid',
              'border-color': FAINT,
              'line-height': '1.4',
              overflow: 'hidden',
              color: MUTED,
            },
            { baseSize: 2.3, maxSize: 2.3 },
            null,
            {
              when: key('data.feedDescription'),
              $styles: tall({ display: 'none' }),
            },
          ),
        ],
        {
          $styles: tall({
            right: '9em',
            left: '9em',
            top: '8em',
            bottom: 'auto',
            width: 'auto',
            height: '27em',
          }),
        },
      ),
      group(
        'river-rule',
        {
          position: 'absolute',
          left: '36%',
          top: '9em',
          bottom: '9em',
          width: '0.16em',
          'background-color': FAINT,
        },
        null,
        { $styles: tall({ opacity: '0' }) },
      ),
      group(
        'river-pane',
        {
          position: 'absolute',
          left: '39%',
          right: '9em',
          top: '0',
          bottom: '0',
          overflow: 'hidden',
        },
        [
          {
            type: 'scroller',
            name: 'river-scroller',
            style: Object.assign({}, FILL),
            opts: {
              items: key('data.items'),
              direction: 'up',
              speed: sw('options.motion', { calm: 16, still: 14 }, 22),
              emSpeed: sw('options.motion', { calm: 1.6, still: 1.4 }, 2.2),
              gap: '0em',
            },
            component: riverStory(),
          },
          group(
            'river-fade-top',
            Object.assign({}, LAYER, {
              position: 'absolute',
              left: '0',
              right: '0',
              top: '0',
              height: '18em',
              background: {
                concat: [
                  'linear-gradient(to bottom, ',
                  BG,
                  ' 0%, ',
                  BG,
                  ' 25%, ',
                  BG_CLEAR,
                  ' 100%)',
                ],
              },
            }),
          ),
          group(
            'river-fade-bottom',
            Object.assign({}, LAYER, {
              position: 'absolute',
              left: '0',
              right: '0',
              bottom: '0',
              height: '20em',
              background: {
                concat: [
                  'linear-gradient(to bottom, ',
                  BG_CLEAR,
                  ' 0%, ',
                  BG,
                  ' 100%)',
                ],
              },
            }),
          ),
        ],
        {
          $styles: tall({ left: '9em', right: '9em', top: '35em' }),
        },
      ),
      group(
        'river-portrait-rule',
        {
          position: 'absolute',
          left: '9em',
          right: '9em',
          top: '35em',
          height: '0.16em',
          'background-color': FAINT,
          opacity: '0',
        },
        null,
        { $styles: tall({ opacity: '1' }) },
      ),
    ],
    { when: LAYOUT_IS('river') },
  );

// ---------------------------------------------------------------------------
// 4. Poster: typographic, for feeds without photos

// A square (108em × 108em) has no room for the tall stack: the number is
// smaller, with the meta beside it, and the description shorter.
const square = (style) => ({ filter: { '@shape': 'square' }, style });

const posterStory = () =>
  group('poster-story', Object.assign({}, FILL, { overflow: 'hidden' }), [
    group(
      'poster-number-box',
      { position: 'absolute', left: '8.8em', top: '5em' },
      [
        text('poster-number', NUMBER, {
          height: 'auto',
          'font-family': NUMERALS,
          'font-size': '48em',
          'font-weight': '600',
          'line-height': '1',
          'letter-spacing': '-0.04em',
          'white-space': 'nowrap',
          color: ACCENT,
        }),
      ],
      {
        $styles: tall({ left: '9em', top: '6em' }).concat(
          // Its own font size scales the number and its offsets.
          square({ left: '15em', top: '11em', 'font-size': '0.6em' }),
        ),
      },
    ),
    group(
      'poster-meta',
      Object.assign({}, COLUMN, {
        position: 'absolute',
        left: '11.2em',
        top: '60em',
        width: '22%',
      }),
      [
        text('poster-category', CATEGORY, {
          height: 'auto',
          'font-size': '2.3em',
          'font-weight': '700',
          'letter-spacing': '0.14em',
          'text-transform': 'uppercase',
          'word-wrap': 'break-word',
          color: INK,
        }),
        text(
          'poster-time',
          STORY_TIME,
          {
            height: 'auto',
            'font-size': '2.8em',
            'margin-top': '0.5em',
            color: MUTED,
          },
          { when: key('$.pubDate') },
        ),
      ],
      {
        $styles: tall({
          left: '9em',
          top: '56em',
          width: 'auto',
          right: '9em',
        }).concat(square({ left: '46em', top: '12em' })),
      },
    ),
    group(
      'poster-body',
      Object.assign({}, COLUMN, {
        position: 'absolute',
        left: '35%',
        right: '11em',
        top: '10em',
        bottom: '21em',
        'justify-content': 'center',
      }),
      [
        fillBox(
          'poster-headline-box',
          { flex: '1', 'min-height': '0' },
          headline('poster-headline', 11.2, {
            color: INK,
            'font-family': SANS,
            'font-weight': '800',
            'line-height': '1.04',
            'letter-spacing': '-0.03em',
          }),
        ),
        group(
          'poster-rule',
          {
            width: '10em',
            height: '0.64em',
            'flex-shrink': '0',
            'margin-top': '4.4em',
            'margin-bottom': '3.6em',
            'background-color': ACCENT,
          },
          null,
          {
            $styles: [square({ 'margin-top': '2.6em', 'margin-bottom': '2.2em' })],
          },
        ),
        // Capped so the headline keeps most of a short body (squares up to
        // 1.3:1 are much less than 108em tall); the description scrolls.
        group(
          'poster-description-box',
          {
            'flex-shrink': '0',
            height: '30em',
            'max-height': '40%',
            overflow: 'hidden',
          },
          [description('poster-description', 3.5, 2.8, MUTED)],
          {
            when: key('$.description'),
            $styles: [square({ height: '15em' })],
          },
        ),
      ],
      {
        animations: [entrance({ autoAlpha: 0, y: '4em', delay: 0.3 })],
        $styles: tall({ left: '9em', right: '9em', top: '68em' }).concat(
          square({ top: '40em', bottom: '19em' }),
        ),
      },
    ),
    group(
      'poster-footer',
      Object.assign({}, ROW, {
        position: 'absolute',
        left: '11em',
        right: '11em',
        bottom: '9em',
        height: '4.6em',
        'justify-content': 'space-between',
      }),
      [
        masthead('poster-masthead', 2.3, INK, {
          style: Object.assign({}, ROW, {
            flex: '1',
            'min-width': '0',
            height: '4.6em',
            overflow: 'hidden',
            'margin-right': '4em',
          }),
        }),
        progress('poster-progress', MAX_SEGMENTS, 1, INK, FAINT_OPACITY, {
          width: '30%',
        }),
      ],
      { $styles: tall({ left: '9em', right: '9em' }) },
    ),
  ]);

const poster = () =>
  stories('poster', 1, posterStory(), {}, { when: LAYOUT_IS('poster') });

// ---------------------------------------------------------------------------
// 5. Ticker: a slow horizontal crawl for bars

const tickerStory = () =>
  group(
    'ticker-story',
    // The scroller's items have no definite height to fill: the ticker's
    // height (bars are always 108em tall) centres the row.
    Object.assign({}, ROW, { height: '108em', 'white-space': 'nowrap' }),
    [
      group(
        'ticker-photo-box',
        {
          position: 'relative',
          width: '60em',
          height: '60em',
          'flex-shrink': '0',
          'border-radius': '30em',
          overflow: 'hidden',
          '-webkit-mask-image': ROUND_CLIP,
          'margin-right': '10em',
          'margin-left': '0',
        },
        [
          photoPlaceholder('ticker-photo', 11, {
            left: '50%',
            top: '50%',
            transform: 'translate(-50%,-50%)',
          }),
          stillImage('ticker-photo', key('$.image', ''), FILL),
        ],
        { when: HAS_PHOTO },
      ),
      text(
        'ticker-time',
        fmt("{$.pubDate | date:'HH:mm'}"),
        {
          height: 'auto',
          'font-family': NUMERALS,
          'font-size': '34em',
          'font-weight': '600',
          'margin-right': '0.5em',
          'margin-left': '0',
          color: ACCENT,
        },
        { when: key('$.pubDate') },
      ),
      text('ticker-headline', key('$.title', ''), {
        direction: DIRECTION,
        height: 'auto',
        width: 'auto',
        'font-size': '34em',
        'font-weight': '600',
        'letter-spacing': '-0.01em',
        'white-space': 'nowrap',
        color: INK,
      }),
      group('ticker-dot', {
        width: '6em',
        height: '6em',
        'flex-shrink': '0',
        'border-radius': '3em',
        'margin-left': '20em',
        'margin-right': '20em',
        'background-color': FAINT,
      }),
    ],
  );

// The bar's label, fades and scrolling track are laid out left to right in
// any language (an RTL track would place its stories out of view); only the
// texts follow the feed's direction.
const ticker = () =>
  group(
    'ticker',
    Object.assign({}, ROW, FILL, { direction: 'ltr' }),
    [
      group(
        'ticker-label',
        Object.assign({}, ROW, LAYER, {
          position: 'relative',
          'z-index': '1',
          'flex-shrink': '0',
          'align-self': 'stretch',
          // The bar is 108em tall: a wide zone (aspect 2.4–4) is only
          // 260–430em wide, so the label never takes more than this.
          'max-width': '45%',
          'padding-left': '24em',
          'padding-right': '20em',
          'background-color': ACCENT,
          color: ON_ACCENT,
        }),
        [
          clock('ticker-clock', 40, ON_ACCENT),
          text('ticker-feed', key('data.feedTitle', ''), {
            direction: DIRECTION,
            height: 'auto',
            width: 'auto',
            'max-width': '14em',
            'min-width': '0',
            'flex-shrink': '1',
            'margin-left': '0.8em',
            'margin-right': '0',
            'font-size': '16em',
            'font-weight': '700',
            'line-height': '1.1',
            'white-space': 'nowrap',
            overflow: 'hidden',
            'text-overflow': 'ellipsis',
          },
          // A wide zone only has room for the clock.
          { when: sw('@shape', { wide: false }, true) },
          ),
          group('ticker-label-fade', {
            position: 'absolute',
            left: '100%',
            top: '0',
            bottom: '0',
            width: '40em',
            background: {
              concat: [
                'linear-gradient(to right, ',
                BG,
                ' 0%, ',
                BG_CLEAR,
                ' 100%)',
              ],
            },
          }),
        ],
        {
          $styles: [
            {
              filter: { '@shape': 'wide' },
              style: { 'padding-left': '16em', 'padding-right': '14em' },
            },
          ],
        },
      ),
      {
        type: 'scroller',
        name: 'ticker-scroller',
        style: { flex: '1', 'min-width': '0', height: '108em' },
        opts: {
          items: key('data.items'),
          direction: 'left',
          speed: sw('options.motion', { calm: 70, still: 60 }, 90),
          emSpeed: sw('options.motion', { calm: 20, still: 16 }, 26),
          gap: '0em',
        },
        component: tickerStory(),
      },
      group(
        'ticker-fade',
        Object.assign({}, LAYER, {
          position: 'absolute',
          right: '0',
          top: '0',
          bottom: '0',
          width: '60em',
          background: {
            concat: [
              'linear-gradient(to right, ',
              BG_CLEAR,
              ' 0%, ',
              BG,
              ' 100%)',
            ],
          },
        }),
      ),
    ],
    {
      when: LAYOUT_IS('ticker'),
      // On a full screen the bar is a lower third, at bar scale: 108em of
      // its own font size is 24em of the stage's.
      $styles: ['landscape', 'portrait', 'square'].map((shape) => ({
        filter: { '@shape': shape },
        style: {
          top: 'auto',
          bottom: '0',
          height: '108em',
          'font-size': '0.2222em',
        },
      })),
    },
  );

// ---------------------------------------------------------------------------
// Root

const template = () =>
  group(
    'rss-news',
    {
      position: 'relative',
      width: '100%',
      height: '100%',
      overflow: 'hidden',
      'font-size': '1em',
      'font-family': SANS,
      'background-color': BG,
      color: INK,
      direction: DIRECTION,
      'text-align': 'start',
    },
    [
      group(
        'stage',
        // Portrait and square widgets have a smaller base font (it follows
        // the shorter side relative to 1920×1080): scale it to a 1080 px
        // short side, as landscape.
        Object.assign({}, FILL, { 'font-size': '1em' }),
        [spotlight(), frontpage(), river(), poster(), ticker()],
        { $styles: tall({ 'font-size': '1.78em' }) },
      ),
    ],
    // Previews parked at 0:00 show the settled story (the entrances end by
    // 1.5 s).
    { fontScale: true, previewTime: 2000 },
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
        `wrote ${path.relative(process.cwd(), file)} (${Buffer.byteLength(json)} bytes)`,
      );
    }
  }
  process.exit(stale ? 1 : 0);
}

module.exports = { build };

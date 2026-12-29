'use strict';

const fs = require('node:fs');
const path = require('node:path');

const key = (key, fallback) => ({ key, default: fallback });
const select = (key, cases, fallback) => ({
  switch: { key, cases: { ...cases, default: fallback } },
});
const theme = (night, poster, brand) =>
  select('options.theme', { poster, brand }, night);
const editorial = (yes, no) => select('options.layout', { editorial: yes }, no);
const shape = (portrait, square, normal, wide, ultrawide) =>
  select('@shape', { portrait, square, wide, ultrawide }, normal);
const duration = key('options.page_duration', 10);
const fill = {
  position: 'absolute',
  top: 0,
  left: 0,
  width: '100%',
  height: '100%',
};
const overlay = { ...fill, transform: 'translateZ(0)' };
const accent = theme('#FFB81C', '#D9411E', key('options.accent', '#7FE0C2'));
const serif = 'CastmillNewsSerif, "Noto Serif", Georgia, serif';
const sans =
  'CastmillMessageBold, "Noto Sans", Roboto, "Helvetica Neue", Arial, sans-serif';

const themed = theme(
  'linear-gradient(155deg, rgba(23,40,62,0.62), rgba(5,10,19,0.84))',
  'linear-gradient(155deg, rgba(255,251,242,0.86), rgba(241,230,211,0.72))',
  'linear-gradient(155deg, rgba(15,66,146,0.66), rgba(4,21,59,0.86))'
);
const subtle = (rgb) =>
  editorial(
    `linear-gradient(to top, rgba(${rgb},0.36), rgba(${rgb},0.22) 40%, rgba(${rgb},0) 85%)`,
    `radial-gradient(ellipse at center, rgba(${rgb},0.32), rgba(${rgb},0.18) 50%, rgba(${rgb},0) 85%)`
  );
const mediaOverlay = select(
  'options.overlay',
  {
    none: 'none',
    subtle: select(
      'options.theme',
      { poster: subtle('255,255,255') },
      subtle('0,0,0')
    ),
  },
  themed
);

const media = (type) => ({
  type,
  name: `background-${type}`,
  filter: { 'options.background': type },
  when: key(`options.${type}.files[@target].uri`, ''),
  style: { ...fill, overflow: 'hidden' },
  opts: {
    url: key(`options.${type}.files[@target].uri`, ''),
    size: 'cover',
    optional: true,
    ...(type === 'video'
      ? { muted: true, loop: true }
      : {
          retryOptional: true,
          motion: select(
            'options.photo_motion',
            { true: { effect: 'ken-burns', scale: 1.07 } },
            'none'
          ),
        }),
  },
});

const copy = {
  type: 'text',
  name: 'message-copy',
  style: {
    width: '100%',
    height: '100%',
    overflow: 'hidden',
    display: 'flex',
    'flex-direction': 'column',
    'font-family': editorial(sans, serif),
    'font-weight': editorial('400', '600'),
    'line-height': '1.16',
    'white-space': 'pre-line',
    'text-align': editorial('start', 'center'),
  },
  opts: {
    // Older players read the complete plain text without the type hierarchy.
    text: { concat: [key('$.text', ''), { fmt: '\n{$.support}' }] },
    caption: {
      title: key('$.text', ''),
      support: key('$.support', ''),
      inline: shape(false, false, false, true, true),
      rule: editorial(accent, ''),
      motion: key('options.motion', 'calm'),
    },
    autofit: { maxSize: shape(32, 29, 21, 26, 35) },
    autoscroll: {
      minSize: shape(9, 8, 5.4, 6.5, 8),
      duration,
      speed: 0.5,
      delay: 1.5,
      hold: 1.25,
      fade: 0.45,
    },
  },
};

const template = {
  type: 'group',
  name: 'messages',
  fontScale: true,
  previewTime: 1500,
  style: {
    ...fill,
    position: 'relative',
    overflow: 'hidden',
    'font-size': '1em',
    'background-color': theme('#0B111C', '#F1ECE3', '#0D3A8A'),
    color: theme('#F5F1E8', '#15171B', '#FFFFFF'),
  },
  components: [
    media('image'),
    media('video'),
    {
      type: 'group',
      name: 'contrast',
      style: {
        ...overlay,
        background: select(
          'options.background',
          { image: mediaOverlay, video: mediaOverlay },
          themed
        ),
      },
    },
    {
      type: 'paginated-list',
      name: 'message-pages',
      style: overlay,
      opts: {
        items: key('options.messages', []),
        pageSize: 1,
        activeOnly: true,
        pageDuration: duration,
        transition: select('options.motion', { still: 'none' }, 'fade'),
        transitionDuration: 0.7,
      },
      component: {
        type: 'group',
        name: 'safe-area',
        style: {
          position: 'absolute',
          left: '7%',
          width: '86%',
          top: editorial(shape('23%', '23%', '23%', '17%', '17%'), '14%'),
          height: editorial('66%', '72%'),
        },
        components: [copy],
      },
    },
  ],
};

for (const [file, indent] of [
  ['../priv/repo/migrations/data/20261227090000_messages_template.json', 0],
  ['../../player/tests/fixtures/messages-template.json', 2],
]) {
  const json = JSON.stringify(template, null, indent) + '\n';
  const output = path.resolve(__dirname, file);
  if (!process.argv.includes('--check')) fs.writeFileSync(output, json);
  else if (!fs.existsSync(output) || fs.readFileSync(output, 'utf8') !== json) {
    console.error(`${file} is out of date`);
    process.exitCode = 1;
  }
}

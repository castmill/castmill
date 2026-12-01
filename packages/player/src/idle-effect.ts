/**
 * Castmill's signature idle effect: a slow aurora of brand-coloured light,
 * shown instead of a blank screen when there is nothing to play.
 *
 * It is plain DOM and CSS so that the device shell and template widgets can
 * both use it. Each light is a soft radial gradient that only moves with
 * transforms, so the browser paints it once and the GPU composites the
 * motion. That keeps it smooth on legacy players (Chrome 38): no canvas,
 * filters, blend modes or unprefixed-only animation properties.
 */

export interface IdleEffectOptions {
  /** An image shown in the centre, e.g. a logo with a transparent background. */
  logoUrl?: string;
  /** A short text shown in the centre, below the logo. */
  label?: string;
  /** Show a still frame, e.g. for thumbnails. */
  still?: boolean;
}

export interface IdleEffect {
  el: HTMLElement;
  /** Shows or hides the effect. Hidden effects do not animate. */
  setVisible(visible: boolean): void;
  /** Pauses motion without hiding the effect. Still effects never animate. */
  setPaused(paused: boolean): void;
  destroy(): void;
}

const STYLE_ID = 'castmill-idle-effect-style';

// [name, colour (r, g, b), duration in seconds, keyframes as x/y offsets in %]
const LIGHTS: Array<[string, string, number, Array<[number, number, number]>]> =
  [
    // Castmill blue.
    [
      'a',
      '87, 146, 238',
      23,
      [
        [-22, -18, 1],
        [18, -8, 1.2],
        [6, 20, 0.9],
        [-22, -18, 1],
      ],
    ],
    // Violet.
    [
      'b',
      '124, 58, 237',
      31,
      [
        [24, 16, 1.1],
        [-14, 22, 0.9],
        [-20, -16, 1.25],
        [24, 16, 1.1],
      ],
    ],
    // Cyan.
    [
      'c',
      '34, 211, 238',
      37,
      [
        [8, -24, 0.85],
        [26, 12, 1.1],
        [-18, 6, 1],
        [8, -24, 0.85],
      ],
    ],
  ];

const transform = ([x, y, scale]: [number, number, number]) =>
  `translate3d(${x}%, ${y}%, 0) scale(${scale})`;

const keyframes = (name: string, frames: Array<[number, number, number]>) => {
  const steps = frames
    .map((frame, index) => {
      const value = transform(frame);
      const at = Math.round((index / (frames.length - 1)) * 100);
      return `${at}%{-webkit-transform:${value};transform:${value}}`;
    })
    .join('');
  return (
    `@-webkit-keyframes castmill-idle-${name}{${steps}}` +
    `@keyframes castmill-idle-${name}{${steps}}`
  );
};

const CSS =
  '.castmill-idle{position:absolute;left:0;top:0;width:100%;height:100%;' +
  'overflow:hidden;background:#070b1a;pointer-events:none}' +
  '.castmill-idle-light{position:absolute;left:-15%;top:-15%;width:130%;' +
  'height:130%;-webkit-backface-visibility:hidden;backface-visibility:hidden;' +
  '-webkit-animation-timing-function:ease-in-out;animation-timing-function:ease-in-out;' +
  '-webkit-animation-iteration-count:infinite;animation-iteration-count:infinite}' +
  '.castmill-idle-still .castmill-idle-light,.castmill-idle-hidden .castmill-idle-light,' +
  '.castmill-idle-paused .castmill-idle-light,.castmill-idle-still .castmill-idle-mark,' +
  '.castmill-idle-hidden .castmill-idle-mark,.castmill-idle-paused .castmill-idle-mark' +
  '{-webkit-animation-play-state:paused;animation-play-state:paused}' +
  '.castmill-idle-hidden{display:none}' +
  '.castmill-idle-vignette{position:absolute;left:0;top:0;width:100%;height:100%;' +
  'background:radial-gradient(ellipse at center,rgba(7,11,26,0) 45%,rgba(7,11,26,0.75) 100%)}' +
  '.castmill-idle-mark{position:absolute;left:0;top:0;width:100%;height:100%;' +
  'display:-webkit-box;display:-webkit-flex;display:flex;' +
  '-webkit-box-orient:vertical;-webkit-flex-direction:column;flex-direction:column;' +
  '-webkit-box-align:center;-webkit-align-items:center;align-items:center;' +
  '-webkit-box-pack:center;-webkit-justify-content:center;justify-content:center;' +
  '-webkit-animation:castmill-idle-breathe 8s ease-in-out infinite;' +
  'animation:castmill-idle-breathe 8s ease-in-out infinite}' +
  '.castmill-idle-logo{width:60vmin;max-width:80%;height:auto}' +
  '.castmill-idle-label{margin-top:0.75em;color:rgba(255,255,255,0.75);' +
  'font-family:sans-serif;font-size:0.8em;text-align:center}' +
  '@-webkit-keyframes castmill-idle-breathe{0%,100%{opacity:0.85}50%{opacity:1}}' +
  '@keyframes castmill-idle-breathe{0%,100%{opacity:0.85}50%{opacity:1}}' +
  '@media (prefers-reduced-motion:reduce){.castmill-idle-light,.castmill-idle-mark' +
  '{-webkit-animation-play-state:paused;animation-play-state:paused}}' +
  LIGHTS.map(([name, , , frames]) => keyframes(name, frames)).join('');

const ensureStyle = (doc: Document) => {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  (doc.head || doc.documentElement).appendChild(style);
};

export function createIdleEffect(
  doc: Document = document,
  opts: IdleEffectOptions = {}
): IdleEffect {
  ensureStyle(doc);

  const el = doc.createElement('div');
  el.className = opts.still
    ? 'castmill-idle castmill-idle-still'
    : 'castmill-idle';
  el.setAttribute('data-castmill-idle', '');
  if (!opts.label) el.setAttribute('aria-hidden', 'true');

  LIGHTS.forEach(([name, rgb, seconds, frames]) => {
    const light = doc.createElement('div');
    light.className = 'castmill-idle-light';
    light.style.background =
      // Fades out exactly at the layer's edges, so the edges never show.
      `radial-gradient(ellipse closest-side at center, rgba(${rgb}, 0.75) 0%, ` +
      `rgba(${rgb}, 0.25) 50%, rgba(${rgb}, 0) 100%)`;
    const start = transform(frames[0]);
    light.style.webkitTransform = start;
    light.style.transform = start;
    light.style.setProperty('-webkit-animation-name', `castmill-idle-${name}`);
    light.style.setProperty('-webkit-animation-duration', `${seconds}s`);
    light.style.animationName = `castmill-idle-${name}`;
    light.style.animationDuration = `${seconds}s`;
    el.appendChild(light);
  });

  const vignette = doc.createElement('div');
  vignette.className = 'castmill-idle-vignette';
  el.appendChild(vignette);

  if (opts.logoUrl || opts.label) {
    const mark = doc.createElement('div');
    mark.className = 'castmill-idle-mark';
    if (opts.logoUrl) {
      const logo = doc.createElement('img');
      logo.className = 'castmill-idle-logo';
      logo.src = opts.logoUrl;
      logo.alt = '';
      mark.appendChild(logo);
    }
    if (opts.label) {
      const label = doc.createElement('div');
      label.className = 'castmill-idle-label';
      label.textContent = opts.label;
      mark.appendChild(label);
    }
    el.appendChild(mark);
  }

  return {
    el,
    setVisible(visible: boolean) {
      el.classList.toggle('castmill-idle-hidden', !visible);
    },
    setPaused(paused: boolean) {
      el.classList.toggle('castmill-idle-paused', paused);
    },
    destroy() {
      if (el.parentNode) el.parentNode.removeChild(el);
    },
  };
}

/**
 * Castmill's signature idle effect: a slow aurora of brand-coloured light,
 * shown instead of a blank screen when there is nothing to play.
 *
 * It is plain DOM so that the device shell and template widgets can both use
 * it. The lights are drawn on a tiny canvas (about 1/16 of the screen) that
 * the browser scales up: soft light looks the same at that size, and the GPU
 * then composites a single layer. Large animated CSS gradient layers looked
 * the same but cost several full screens of blending per frame, which is
 * too slow without GPU compositing and on old players.
 *
 * The canvas is redrawn about 30 times a second, only while the effect is
 * visible and playing. Everything used works on legacy players (Chrome 38):
 * canvas 2D gradients, prefixed opacity transitions and animations.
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
  /** Fades the effect in or out. Hidden effects do not animate. */
  setVisible(visible: boolean): void;
  /** Pauses motion without hiding the effect. Still effects never animate. */
  setPaused(paused: boolean): void;
  destroy(): void;
}

const STYLE_ID = 'castmill-idle-effect-style';
const BACKGROUND = '#070b1a';
/** Fade in and out, in milliseconds. */
export const IDLE_FADE_MS = 1200;
const FRAME_MS = 1000 / 30;
/** Canvas pixels per screen pixel (before the device pixel ratio). */
const CANVAS_SCALE = 1 / 16;
const MIN_CANVAS = 32;
const MAX_CANVAS = 192;
/** How often the canvas size follows the element's size. */
const RESIZE_CHECK_MS = 1000;

type Frame = [x: number, y: number, scale: number];

// [colour (r, g, b), cycle in seconds, keyframes as x/y offsets in % of the
// light's size and its scale]. A light is an ellipse 1.3 times the size of
// the effect, centred, that fades out at its edges.
const LIGHTS: Array<[string, number, Frame[]]> = [
  // Castmill blue.
  [
    '87, 146, 238',
    23,
    [
      [-22, -18, 1],
      [18, -8, 1.2],
      [6, 20, 0.9],
    ],
  ],
  // Violet.
  [
    '124, 58, 237',
    31,
    [
      [24, 16, 1.1],
      [-14, 22, 0.9],
      [-20, -16, 1.25],
    ],
  ],
  // Cyan.
  [
    '34, 211, 238',
    37,
    [
      [8, -24, 0.85],
      [26, 12, 1.1],
      [-18, 6, 1],
    ],
  ],
];

/** The frame of a light `seconds` into its looping cycle, eased in and out. */
export function lightFrame(
  frames: Frame[],
  cycle: number,
  seconds: number
): Frame {
  const position = ((seconds % cycle) + cycle) % cycle;
  const step = (position / cycle) * frames.length;
  const index = Math.floor(step) % frames.length;
  const from = frames[index];
  const to = frames[(index + 1) % frames.length];
  const t = (1 - Math.cos((step - Math.floor(step)) * Math.PI)) / 2;
  return [0, 1, 2].map((i) => from[i] + (to[i] - from[i]) * t) as Frame;
}

const CSS =
  '.castmill-idle{position:absolute;left:0;top:0;width:100%;height:100%;' +
  `overflow:hidden;background:${BACKGROUND};pointer-events:none;opacity:1;` +
  `-webkit-transition:opacity ${IDLE_FADE_MS}ms ease-in-out,visibility 0s linear 0s;` +
  `transition:opacity ${IDLE_FADE_MS}ms ease-in-out,visibility 0s linear 0s;` +
  '}' +
  '.castmill-idle-entering{opacity:0}' +
  '.castmill-idle-still{-webkit-animation:none;animation:none}' +
  '.castmill-idle-hidden{opacity:0;visibility:hidden;' +
  `-webkit-transition:opacity ${IDLE_FADE_MS}ms ease-in-out,visibility 0s linear ${IDLE_FADE_MS}ms;` +
  `transition:opacity ${IDLE_FADE_MS}ms ease-in-out,visibility 0s linear ${IDLE_FADE_MS}ms}` +
  '.castmill-idle-canvas{position:absolute;left:0;top:0;width:100%;height:100%}' +
  '.castmill-idle-mark{position:absolute;left:0;top:0;width:100%;height:100%;' +
  'display:-webkit-box;display:-webkit-flex;display:flex;' +
  '-webkit-box-orient:vertical;-webkit-flex-direction:column;flex-direction:column;' +
  '-webkit-box-align:center;-webkit-align-items:center;align-items:center;' +
  '-webkit-box-pack:center;-webkit-justify-content:center;justify-content:center}' +
  // Only the logo breathes, so the animated layer is no larger than it.
  '.castmill-idle-logo{width:60vmin;max-width:80%;height:auto;' +
  '-webkit-animation:castmill-idle-breathe 8s ease-in-out infinite;' +
  'animation:castmill-idle-breathe 8s ease-in-out infinite}' +
  '.castmill-idle-still .castmill-idle-logo,.castmill-idle-hidden .castmill-idle-logo,' +
  '.castmill-idle-paused .castmill-idle-logo' +
  '{-webkit-animation-play-state:paused;animation-play-state:paused}' +
  '.castmill-idle-label{margin-top:0.75em;color:rgba(255,255,255,0.75);' +
  'font-family:sans-serif;font-size:0.8em;text-align:center}' +
  '@-webkit-keyframes castmill-idle-breathe{0%,100%{opacity:0.85}50%{opacity:1}}' +
  '@keyframes castmill-idle-breathe{0%,100%{opacity:0.85}50%{opacity:1}}' +
  '@media (prefers-reduced-motion:reduce){.castmill-idle-logo' +
  '{-webkit-animation-play-state:paused;animation-play-state:paused}}';

const ensureStyle = (doc: Document) => {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  (doc.head || doc.documentElement).appendChild(style);
};

/** Draws the lights `seconds` into their motion on a `width` x `height` canvas. */
export function drawIdleFrame(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  seconds: number
) {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = BACKGROUND;
  ctx.fillRect(0, 0, width, height);

  // A radial gradient stretched to an ellipse with radii rx and ry.
  const ellipse = (
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    stops: Array<[number, string]>
  ) => {
    const gradient = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    stops.forEach(([at, colour]) => gradient.addColorStop(at, colour));
    ctx.setTransform(rx, 0, 0, ry, cx, cy);
    ctx.fillStyle = gradient;
    ctx.fillRect(-1, -1, 2, 2);
  };

  LIGHTS.forEach(([rgb, cycle, frames]) => {
    const [x, y, scale] = lightFrame(frames, cycle, seconds);
    ellipse(
      width / 2 + (x / 100) * 1.3 * width,
      height / 2 + (y / 100) * 1.3 * height,
      0.65 * width * scale,
      0.65 * height * scale,
      [
        [0, `rgba(${rgb}, 0.75)`],
        [0.5, `rgba(${rgb}, 0.25)`],
        [1, `rgba(${rgb}, 0)`],
      ]
    );
  });

  // Vignette: darkens the corners (an ellipse reaching the corners).
  const corner = Math.SQRT2 / 2;
  ellipse(width / 2, height / 2, width * corner, height * corner, [
    [0.45, 'rgba(7, 11, 26, 0)'],
    [1, 'rgba(7, 11, 26, 0.75)'],
  ]);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
}

export function createIdleEffect(
  doc: Document = document,
  opts: IdleEffectOptions = {}
): IdleEffect {
  ensureStyle(doc);
  const win = doc.defaultView;

  const el = doc.createElement('div');
  el.className = opts.still
    ? 'castmill-idle castmill-idle-still castmill-idle-entering'
    : 'castmill-idle castmill-idle-entering';
  el.setAttribute('data-castmill-idle', '');
  if (!opts.label) el.setAttribute('aria-hidden', 'true');

  const canvas = doc.createElement('canvas');
  canvas.className = 'castmill-idle-canvas';
  canvas.width = 96;
  canvas.height = 54;
  el.appendChild(canvas);
  let ctx: CanvasRenderingContext2D | null = null;
  try {
    ctx = canvas.getContext('2d');
  } catch {
    // No canvas (e.g. tests): the plain background stays.
  }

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

  let motionQuery: MediaQueryList | undefined;
  let reducedMotion = (() => {
    try {
      motionQuery = win?.matchMedia?.('(prefers-reduced-motion: reduce)');
      return !!motionQuery?.matches;
    } catch {
      return false;
    }
  })();
  const forceStill = !!opts.still;
  let still = forceStill || reducedMotion;

  let visible = true;
  let paused = false;
  let destroyed = false;
  // Seconds of motion played so far, so a pause resumes where it stopped.
  let seconds = 0;
  let lastTick: number | undefined;
  let lastResize = -Infinity;
  let frameRequest: number | undefined;
  let fadeTimer: ReturnType<typeof setTimeout> | undefined;
  let entranceFrame: number | undefined;
  let entranceTimer: ReturnType<typeof setTimeout> | undefined;

  const now = () =>
    win?.performance?.now ? win.performance.now() : Date.now();

  const resize = (time: number) => {
    if (time - lastResize < RESIZE_CHECK_MS) return;
    lastResize = time;
    const width = el.clientWidth;
    const height = el.clientHeight;
    if (!width || !height) return;
    const ratio = Math.min(2, win?.devicePixelRatio || 1);
    const scale = Math.min(
      1,
      MAX_CANVAS / Math.max(width, height),
      Math.max(CANVAS_SCALE * ratio, MIN_CANVAS / Math.min(width, height))
    );
    const w = Math.max(1, Math.round(width * scale));
    const h = Math.max(1, Math.round(height * scale));
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
  };

  const draw = (time: number) => {
    if (!ctx) return;
    resize(time);
    drawIdleFrame(ctx, canvas.width, canvas.height, seconds);
  };

  const running = () =>
    !!ctx && !still && !paused && !destroyed && (visible || !!fadeTimer);

  const request = (callback: () => void) => {
    if (win?.requestAnimationFrame) {
      frameRequest = win.requestAnimationFrame(callback);
    } else {
      frameRequest = setTimeout(callback, FRAME_MS) as unknown as number;
    }
  };

  const cancel = () => {
    if (frameRequest === undefined) return;
    if (win?.cancelAnimationFrame) win.cancelAnimationFrame(frameRequest);
    else clearTimeout(frameRequest as unknown as ReturnType<typeof setTimeout>);
    frameRequest = undefined;
  };

  const tick = () => {
    frameRequest = undefined;
    if (!running()) {
      lastTick = undefined;
      return;
    }
    const time = now();
    // Drawing at about 30 fps is plenty for this slow motion.
    if (lastTick === undefined || time - lastTick >= FRAME_MS - 2) {
      if (lastTick !== undefined) {
        // A long gap (e.g. a throttled tab) does not jump the motion.
        seconds += Math.min(time - lastTick, 250) / 1000;
      }
      lastTick = time;
      draw(time);
    }
    request(tick);
  };

  const update = () => {
    if (running()) {
      if (frameRequest === undefined) request(tick);
    } else {
      cancel();
      lastTick = undefined;
    }
  };

  const finishEntrance = () => {
    entranceFrame = undefined;
    entranceTimer = undefined;
    if (destroyed) return;
    void el.offsetWidth;
    el.classList.remove('castmill-idle-entering');
  };
  if (win?.requestAnimationFrame) {
    entranceFrame = win.requestAnimationFrame(finishEntrance);
  } else {
    entranceTimer = setTimeout(finishEntrance, 0);
  }

  const onReducedMotionChange = () => {
    reducedMotion = !!motionQuery?.matches;
    still = forceStill || reducedMotion;
    update();
  };
  if (motionQuery?.addEventListener) {
    motionQuery.addEventListener('change', onReducedMotionChange);
  } else {
    motionQuery?.addListener?.(onReducedMotionChange);
  }

  draw(now());
  update();

  return {
    el,
    setVisible(show: boolean) {
      if (show === visible) return;
      visible = show;
      el.classList.toggle('castmill-idle-hidden', !show);
      clearTimeout(fadeTimer);
      fadeTimer = undefined;
      // Keeps moving while it fades out.
      if (!show) {
        fadeTimer = setTimeout(() => {
          fadeTimer = undefined;
          update();
        }, IDLE_FADE_MS);
      }
      update();
    },
    setPaused(pause: boolean) {
      paused = pause;
      el.classList.toggle('castmill-idle-paused', pause);
      update();
    },
    destroy() {
      destroyed = true;
      clearTimeout(fadeTimer);
      fadeTimer = undefined;
      if (entranceFrame !== undefined) {
        win?.cancelAnimationFrame?.(entranceFrame);
        entranceFrame = undefined;
      }
      clearTimeout(entranceTimer);
      entranceTimer = undefined;
      cancel();
      if (motionQuery?.removeEventListener) {
        motionQuery.removeEventListener('change', onReducedMotionChange);
      } else {
        motionQuery?.removeListener?.(onReducedMotionChange);
      }
      if (el.parentNode) el.parentNode.removeChild(el);
    },
  };
}

/**
 * Motion Module for Castmill Components
 *
 * Slow, smooth "screensaver" motion (the Ken Burns effect): the target is
 * zoomed and/or panned during the whole display time, which makes still
 * content such as images look more alive.
 *
 * Motion is generic: any component can animate an element with
 * `applyMotion`. The target must be clipped by its container
 * (`overflow: hidden`) because it is scaled beyond its bounds; it is moved
 * with transforms only, which is cheap on legacy players (Chrome 38).
 *
 * The motion runs as a GSAP timeline on the component's `Timeline`, so it is
 * seekable and restarts when the playlist item loops.
 */
import { gsap } from 'gsap';
import { applyAnimations, ComponentAnimation } from './animation';
import { Timeline } from './timeline';

export const MOTION_EFFECTS = [
  'none',
  'zoom-in',
  'zoom-out',
  'pan-left',
  'pan-right',
  'pan-up',
  'pan-down',
  'ken-burns',
  'random',
] as const;

export type MotionEffect = (typeof MOTION_EFFECTS)[number];

export interface MotionOptions {
  /** The motion preset. */
  effect: MotionEffect;
  /** Largest scale of the target, between 1.05 and 2. Default 1.2. */
  scale?: number;
  /** Duration in milliseconds. Default: the display time of the component. */
  duration?: number;
  /** GSAP ease. Default `sine.inOut`, a smooth start and stop. */
  ease?: string;
}

export interface MotionSchedule {
  displayDuration: number;
  startOffset?: number;
  cycleDuration?: number;
}

export const DEFAULT_MOTION_SCALE = 1.2;
export const DEFAULT_MOTION_EASE = 'sine.inOut';
const MIN_MOTION_SCALE = 1.05;
const MAX_MOTION_SCALE = 2;
// Share of the room left by the scale that pans use, so edges never show.
const PAN_TRAVEL = 0.8;

/** The effects `random` picks from. */
const RANDOM_EFFECTS: MotionEffect[] = MOTION_EFFECTS.filter(
  (effect) => effect !== 'none' && effect !== 'random'
);

interface MotionState {
  scale: number;
  xPercent: number;
  yPercent: number;
}

const isMotionEffect = (value: unknown): value is MotionEffect =>
  typeof value === 'string' &&
  (MOTION_EFFECTS as readonly string[]).indexOf(value) !== -1;

const positiveNumber = (value: unknown): number | undefined => {
  const number = typeof value === 'string' ? parseFloat(value) : value;
  return typeof number === 'number' && isFinite(number) && number > 0
    ? number
    : undefined;
};

/**
 * Normalizes a motion option: an effect name (`"zoom-in"`) or an object
 * (`{ "effect": "pan-left", "scale": 1.3 }`). The fields of an object are
 * passed through `resolve`, so they can be bindings. Returns undefined for
 * no motion (`"none"`, empty or unknown values).
 */
export function resolveMotion(
  value: unknown,
  resolve: (option: unknown) => unknown = (option) => option
): MotionOptions | undefined {
  const option = resolve(value);
  if (isMotionEffect(option)) {
    return option === 'none' ? undefined : { effect: option };
  }
  if (!option || typeof option !== 'object' || Array.isArray(option)) {
    return undefined;
  }
  const fields = option as Record<string, unknown>;
  const effect = resolve(fields.effect);
  if (!isMotionEffect(effect) || effect === 'none') return undefined;

  const motion: MotionOptions = { effect };
  const scale = positiveNumber(resolve(fields.scale));
  const duration = positiveNumber(resolve(fields.duration));
  const ease = resolve(fields.ease);
  if (scale !== undefined) motion.scale = scale;
  if (duration !== undefined) motion.duration = duration;
  if (typeof ease === 'string' && ease) motion.ease = ease;
  return motion;
}

/** True when both options describe the same motion. */
export function sameMotion(a?: MotionOptions, b?: MotionOptions): boolean {
  if (!a || !b) return a === b;
  return (
    a.effect === b.effect &&
    a.scale === b.scale &&
    a.duration === b.duration &&
    a.ease === b.ease
  );
}

/**
 * The start and end transforms of an effect. `random` picks one of the
 * other effects with `random` (0 <= n < 1).
 */
export function motionKeyframes(
  effect: MotionEffect,
  scale = DEFAULT_MOTION_SCALE,
  random: () => number = Math.random
): { from: MotionState; to: MotionState } | undefined {
  if (effect === 'random') {
    const index = Math.floor(random() * RANDOM_EFFECTS.length);
    effect = RANDOM_EFFECTS[Math.min(index, RANDOM_EFFECTS.length - 1)];
  }

  const s = Math.min(
    MAX_MOTION_SCALE,
    Math.max(MIN_MOTION_SCALE, positiveNumber(scale) || DEFAULT_MOTION_SCALE)
  );
  // A target scaled by `s` around its center overflows each side by
  // (s - 1) / 2 of its size, which is how far it can move.
  const travel = round(((s - 1) / 2) * 100 * PAN_TRAVEL);
  const state = (zoom: number, xPercent = 0, yPercent = 0): MotionState => ({
    scale: zoom,
    xPercent,
    yPercent,
  });

  switch (effect) {
    case 'zoom-in':
      return { from: state(1), to: state(s) };
    case 'zoom-out':
      return { from: state(s), to: state(1) };
    case 'pan-left':
      return { from: state(s, travel), to: state(s, -travel) };
    case 'pan-right':
      return { from: state(s, -travel), to: state(s, travel) };
    case 'pan-up':
      return { from: state(s, 0, travel), to: state(s, 0, -travel) };
    case 'pan-down':
      return { from: state(s, 0, -travel), to: state(s, 0, travel) };
    case 'ken-burns':
      // Zooms in while drifting towards the top left corner.
      return { from: state(1), to: state(s, travel, travel) };
    default:
      return undefined;
  }
}

/**
 * The component animation of a motion lasting `duration` milliseconds, or
 * undefined for no motion.
 */
export function motionAnimation(
  motion: MotionOptions | undefined,
  duration: number,
  random?: () => number
): ComponentAnimation | undefined {
  if (!motion || !(duration > 0)) return;
  const keyframes = motionKeyframes(motion.effect, motion.scale, random);
  if (!keyframes) return;
  return {
    keyframes: [
      { set: keyframes.from },
      {
        to: {
          ...keyframes.to,
          duration: duration / 1000,
          ease: motion.ease || DEFAULT_MOTION_EASE,
        },
      },
    ],
  };
}

/**
 * Animates `target` with `motion` on `timeline` for `duration` milliseconds
 * (`motion.duration` takes precedence). Returns a function that stops the
 * motion and clears the transform.
 */
export function applyMotion(
  timeline: Timeline,
  target: HTMLElement,
  motion: MotionOptions | undefined,
  duration: number,
  random?: () => number,
  schedule?: MotionSchedule
): () => void {
  const cycleDuration = schedule?.cycleDuration;
  const animationDuration = Math.min(
    (motion && motion.duration) || duration,
    cycleDuration || Number.POSITIVE_INFINITY
  );
  const animation = motionAnimation(motion, animationDuration, random);
  if (!animation) return () => {};
  if (cycleDuration) {
    animation.init = {
      repeat: -1,
      repeatDelay: Math.max(0, cycleDuration - animationDuration) / 1000,
    };
  }

  // Show the first frame before the timeline starts playing.
  gsap.set(target, animation.keyframes[0].set!);
  const cleanUp = applyAnimations(
    timeline,
    [animation],
    target,
    undefined,
    schedule?.startOffset || 0,
    cycleDuration || schedule?.displayDuration,
    Boolean(cycleDuration),
    Boolean(schedule)
  );
  return () => {
    cleanUp();
    gsap.set(target, { clearProps: 'transform' });
  };
}

const round = (value: number) => Math.round(value * 100) / 100;

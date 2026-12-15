import { CrossFade } from './crossfade';
import { Cube } from './cube';
import { Flip } from './flip';
import { SideScroll } from './side-scroll';
import { SweepRight } from './sweep-right';
import { Transition } from './transition';

export const PLAYLIST_TRANSITION_TYPES = [
  'none',
  'crossfade',
  'sweep-right',
  'side-scroll',
  'flip',
  'cube',
] as const;
export type PlaylistTransitionType = (typeof PLAYLIST_TRANSITION_TYPES)[number];

export const PLAYLIST_TRANSITION_DURATIONS = [
  'short',
  'medium',
  'long',
] as const;
export type PlaylistTransitionDuration =
  (typeof PLAYLIST_TRANSITION_DURATIONS)[number];

/** Milliseconds of each duration preset. */
export const PLAYLIST_TRANSITION_DURATION_MS: Record<
  PlaylistTransitionDuration,
  number
> = {
  short: 500,
  medium: 1000,
  long: 2000,
};

/** Transitions shorter than this are replaced by a cut. */
export const MIN_TRANSITION_MS = 100;

/**
 * `settings.transition` of a JSON playlist, or the `transition` of a playlist
 * item that overrides it.
 */
export interface JsonPlaylistTransition {
  type?: PlaylistTransitionType | string;
  duration?: PlaylistTransitionDuration | string;
}

export interface PlaylistTransition {
  type: Exclude<PlaylistTransitionType, 'none'>;
  preset: PlaylistTransitionDuration;
  /** Preset duration in milliseconds, before clamping to the item slots. */
  duration: number;
}

const isOneOf = <T extends string>(
  values: readonly T[],
  value: unknown
): value is T => typeof value === 'string' && values.indexOf(value as T) >= 0;

/**
 * Resolves the transition of a playlist from its settings. Missing, `none`
 * or unknown values disable transitions; an unknown duration falls back to
 * `medium`.
 */
export function resolvePlaylistTransition(
  settings: { transition?: JsonPlaylistTransition | null } | null | undefined
): PlaylistTransition | undefined {
  const json = settings?.transition;
  if (!json || !isOneOf(PLAYLIST_TRANSITION_TYPES, json.type)) return;
  if (json.type === 'none') return;
  return fromPreset(json.type, json.duration);
}

/**
 * Resolves the transition into a playlist item, which overrides the playlist
 * transition: `undefined` keeps the playlist transition (no or an unknown
 * override), `null` is a cut (`none`).
 */
export function resolveItemTransition(
  json: JsonPlaylistTransition | null | undefined
): PlaylistTransition | null | undefined {
  if (!json || !isOneOf(PLAYLIST_TRANSITION_TYPES, json.type)) return;
  if (json.type === 'none') return null;
  return fromPreset(json.type, json.duration);
}

function fromPreset(
  type: PlaylistTransition['type'],
  duration: unknown
): PlaylistTransition {
  const preset = isOneOf(PLAYLIST_TRANSITION_DURATIONS, duration)
    ? duration
    : 'medium';
  return {
    type,
    preset,
    duration: PLAYLIST_TRANSITION_DURATION_MS[preset],
  };
}

/**
 * The transition between two items takes at most half of each item's slot,
 * so it always ends long before the next one starts. Returns 0 (a cut) when
 * the result would be too short to be visible.
 */
export function clampTransitionDuration(
  duration: number,
  outgoingSlot: number,
  incomingSlot: number
): number {
  const value = Math.min(duration, outgoingSlot / 2, incomingSlot / 2);
  return Number.isFinite(value) && value >= MIN_TRANSITION_MS
    ? Math.floor(value)
    : 0;
}

export function createPlaylistTransition(
  type: PlaylistTransition['type'],
  duration: number
): Transition {
  switch (type) {
    case 'sweep-right':
      return new SweepRight({ duration });
    case 'side-scroll':
      return new SideScroll({ duration });
    case 'flip':
      return new Flip({ duration });
    case 'cube':
      return new Cube({ duration });
    case 'crossfade':
    default:
      return new CrossFade({ duration });
  }
}

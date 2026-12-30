export interface PlayerRuntimeError {
  category: 'playback' | 'media-load' | 'runtime';
  code?: string;
  error: unknown;
  context?: { playlistId?: string | number; layerName?: string };
}

export interface WidgetPlaybackSample {
  label: string;
  /** A bounded, URL-free description of unfinished work for stall reports. */
  pending?: string;
  /** Set only while an active operation has a known completion deadline. */
  deadline?: number;
}

/**
 * Per-video playback integration. Offsets are milliseconds.
 * Implementations own asynchronous preparation and must handle/report rejections.
 * Pause, newer operations, and disposal must cancel pending playback.
 */
export interface VideoPlaybackController {
  seek(offsetMs: number): void;
  play(offsetMs: number): void;
  pause(): void;
  dispose(): void;
  recoverMedia?(): Promise<string | void>;
  /** The controller owns errors while playing, including asynchronous recovery. */
  readonly handlesPlaybackErrors?: boolean;
  /**
   * Resolves when the element may load its source. Platforms with a limited
   * number of hardware decoders delay loading until one is free.
   */
  whenLoadable?(): Promise<void>;
}

export type VideoPlaybackControllerFactory = (
  video: HTMLVideoElement,
  context: {
    reportError?: (input: PlayerRuntimeError) => void;
    refreshMedia: () => Promise<string | void>;
    /** Decorative videos must give up their decoder when required playback needs it. */
    onPreempt?: () => void;
    /**
     * Signals that the video cannot play right now (e.g. no free hardware
     * decoder), or that it can again when called without a block. Playlists
     * skip an item that stays blocked and report the block.
     */
    setBlocked?: (block?: PlayerRuntimeError) => void;
  }
) => VideoPlaybackController;

/** `@shape` of a `fontScale` template, from its width / height ratio. */
export type WidgetShape =
  | 'portrait'
  | 'square'
  | 'landscape'
  | 'wide'
  | 'ultrawide';

/** `@size` of a `fontScale` template: compact when its base font is under 4px. */
export type WidgetSize = 'compact' | 'regular';

export interface PlayerGlobals {
  target: 'thumbnail' | 'preview' | 'poster';
  /**
   * Whether audio should be muted. This is important for browser previews
   * where autoplay restrictions require videos to be muted.
   * Default: false
   */
  muted?: boolean;
  /**
   * Set by dashboard previews while they are paused: a template parked at the
   * start of its item then shows its `previewTime` frame instead of the empty
   * start of its entrance animations. Never set on devices.
   */
  showPreviewFrames?: boolean | (() => boolean);
  /** Keep a paused editor preview at its requested position while assets load. */
  freezePreviewDuringLoad?: boolean | (() => boolean);
  /** Set by the owning playlist: only a sole item loops back within its slot. */
  loopPlaylistItem?: boolean;
  reportError?: (input: PlayerRuntimeError) => void;
  /** Enable playlist stall recovery on a signage device, not in previews. */
  recoverStalledPlayback?: boolean;
  /** Template-local probes. Registered components must unsubscribe on cleanup. */
  observeWidgetPlayback?: (
    read: () => WidgetPlaybackSample | undefined
  ) => () => void;
  /** Optional per-element integration; omitted to use the default HTML video behavior. */
  createVideoPlaybackController?: VideoPlaybackControllerFactory;
  /**
   * Set by each template widget for the components it renders, so a blocked
   * video marks the nearest playlist item as blocked. Not meant to be
   * provided by the player host.
   */
  setPlaybackBlocked?: (source: object, block?: PlayerRuntimeError) => void;
  /**
   * Locale for template formatters (day/month names, number separators), e.g.
   * the organization's display locale sent with each playlist. Defaults to "en".
   */
  locale?: string;
  /**
   * URL of the Castmill server. Root-relative widget font URLs (e.g.
   * `/widgets/weather/fonts/numerals.woff2`) load from its origin, so they
   * work on pages served from another origin (devices, the dashboard).
   * Without it they load from the page's own origin.
   */
  baseUrl?: string;
  /**
   * Reports nested playback readiness separately from the nearest item's
   * blocked state, so finite parent playback can wait without skipping it.
   */
  setPlaybackReadinessBlocked?: (
    source: object,
    block?: PlayerRuntimeError
  ) => void;
  /**
   * Called when an item of a playlist created with these globals starts
   * playing. The device uses it to resume programming at the next item after
   * an automation interruption. Errors thrown by the callback are ignored.
   */
  onItemStart?: (info: PlaylistItemStart) => void;
  /** Health monitor observation of the current, unblocked item advancing. */
  onItemProgress?: (element: HTMLElement) => void;
  /**
   * Read by the `@shape` binding. Set by each template for its components
   * (undefined without `fontScale`); not meant to be provided by the host.
   */
  shapeAccessor?: () => WidgetShape | undefined;
  /**
   * Real screen pixels per rendered pixel, for previews drawn smaller than the
   * screen they stand for. `@size` then follows that screen instead of the
   * preview's own size, so a preview shows the same design as the screen.
   * Defaults to 1 (devices). See `previewScreenScale`.
   */
  screenScale?: () => number;
  /** Read by the `@size` binding, like `shapeAccessor`. */
  sizeAccessor?: () => WidgetSize | undefined;
}

export function isPreviewLoadFrozen(globals: PlayerGlobals): boolean {
  const freeze = globals.freezePreviewDuringLoad;
  return typeof freeze === 'function' ? freeze() : freeze === true;
}

export interface PlaylistItemStart {
  playlistId?: number | string;
  index: number;
  count: number;
}

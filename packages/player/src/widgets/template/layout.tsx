import {
  Component,
  createEffect,
  createMemo,
  Index,
  JSX,
  mergeProps,
  onCleanup,
  onMount,
  untrack,
} from 'solid-js';
import {
  TemplateConfig,
  isPlainObject,
  resolveArrayOption,
  resolveOption,
  resolveStyle,
} from './binding';
import { Subscription, share, switchMap, take } from 'rxjs';
import { TemplateComponent, TemplateComponentType } from './template';
import { JsonPlaylist, LayoutZone } from '../../interfaces';
import { Playlist } from '../../playlist';
import { ResourceManager } from '@castmill/cache';
import { Renderer } from '../../renderer';
import { Timeline, TimelineItem } from './timeline';
import { timer } from '../../player';
import { ComponentAnimation } from './animation';
import { BaseComponentProps } from './interfaces/base-component-props';
import { PlayerGlobals } from '../../interfaces/player-globals.interface';
import { rectToStyle, zoneToStyle, LayoutRect } from './layout-utils';
import { createIdleEffect } from '../../idle-effect';

// Re-export from layout-utils for external use
export { rectToStyle, zoneToStyle } from './layout-utils';
export type { LayoutRect } from './layout-utils';

export interface LayoutContainer {
  playlist: JsonPlaylist;
  style: JSX.CSSProperties;
  rect?: LayoutRect; // Template can use rect instead of style
}

export interface LayoutComponentOptions {
  containers: LayoutContainer[];
}

/** A zone a layout can render: an object with an object `rect`. */
const isRenderableZone = (zone: unknown): zone is LayoutZone =>
  isPlainObject(zone) && isPlainObject(zone.rect);

/**
 * Converts the zones of a LayoutOptionValue (zone-based format) to a
 * LayoutContainer array.
 * This bridges the zone-based format with the existing container-based rendering.
 *
 * Note: Zones can specify either:
 * - A `playlist` binding (e.g., {"key": "options.playlist_zone1"}) which gets resolved
 * - A `playlistId` for direct reference (requires config to contain playlist mapping)
 */
function zonesToContainers(
  zones: LayoutZone[],
  config: TemplateConfig,
  context: any,
  globals: PlayerGlobals
): LayoutContainer[] {
  return zones.map((zone) => {
    // If the zone has a playlist binding, resolve it
    // This matches the existing container format for playlist resolution
    let resolvedPlaylist: JsonPlaylist | null = null;

    if ((zone as any).playlist) {
      // Zone has a playlist binding - resolve it
      resolvedPlaylist = resolveOption(
        (zone as any).playlist,
        config,
        context,
        globals
      );
    }

    return {
      playlist: resolvedPlaylist as JsonPlaylist,
      // Cast to JSX.CSSProperties as zoneToStyle returns compatible style properties
      style: zoneToStyle(zone) as JSX.CSSProperties,
    };
  });
}

const maxDuration = (playlists: Playlist[]) =>
  playlists.reduce((acc, playlist) => {
    const duration = playlist.duration();
    return Number.isFinite(duration) ? Math.max(acc, duration) : acc;
  }, 0);

export class LayoutComponent implements TemplateComponent {
  private playlists: Playlist[] = [];
  private renderedPlaylists = new Set<Playlist>();
  private lastRenderedDuration = 0;

  readonly type = TemplateComponentType.Layout;

  constructor(
    public name: string,
    public opts: LayoutComponentOptions,
    public style: JSX.CSSProperties,
    public animations?: ComponentAnimation[],
    public filter?: Record<string, any>
  ) {}

  resolveDuration(medias: { [index: string]: string }): number {
    // Only rendered playlists learn their items' real durations (e.g. video
    // lengths after metadata loads); the JSON copies keep default durations.
    const rendered = maxDuration([...this.renderedPlaylists]);
    if (rendered > 0) {
      this.lastRenderedDuration = rendered;
      return rendered;
    }
    return this.lastRenderedDuration || maxDuration(this.playlists);
  }

  /**
   * Registers a playlist rendered by a layout container so its live duration
   * is used. Returns a function that unregisters it.
   */
  attachRenderedPlaylist(playlist: Playlist): () => void {
    this.renderedPlaylists.add(playlist);
    return () => {
      this.renderedPlaylists.delete(playlist);
    };
  }

  static fromJSON(
    json: {
      opts: LayoutComponentOptions;
      style: JSX.CSSProperties;
      name: string;
      animations?: ComponentAnimation[];
      filter?: Record<string, any>;
    },
    resourceManager: ResourceManager,
    globals: PlayerGlobals,
    config?: TemplateConfig
  ): LayoutComponent {
    const layout = new LayoutComponent(
      json.name,
      json.opts,
      json.style,
      json.animations,
      json.filter
    );
    // Resolve the containers now so the layout's duration is known before it
    // renders. Layout widgets bind their playlists through the config (e.g.
    // `layoutRef`), so the raw template options contain no playlists; the
    // player would otherwise schedule the layout with a 10s default duration.
    const containers = LayoutComponent.resolveContainers(
      json.opts,
      config,
      globals
    );
    layout.playlists = containers
      .filter((container) => container?.playlist)
      .map((container) =>
        Playlist.fromJSON(container.playlist, resourceManager, globals)
      );

    return layout;
  }

  private static resolveContainers(
    opts: LayoutComponentOptions,
    config: TemplateConfig | undefined,
    globals: PlayerGlobals
  ): LayoutContainer[] {
    if (config) {
      try {
        return (
          LayoutComponent.resolveOptions(opts, config, null, globals)
            .containers || []
        );
      } catch (error) {
        console.warn('[Layout] Failed to resolve containers', error);
      }
    }
    return Array.isArray(opts?.containers) ? opts.containers : [];
  }

  static resolveOptions(
    opts: any,
    config: TemplateConfig,
    context: any,
    globals: PlayerGlobals
  ): LayoutComponentOptions {
    // Check for layout-ref format (from Layout Widget with layout reference)
    // The layoutRef has layoutId and zonePlaylistMap with playlist assignments
    if (opts.layoutRef) {
      const layoutRef = resolveOption(opts.layoutRef, config, context, globals);
      if (layoutRef?.zonePlaylistMap) {
        // Convert zonePlaylistMap to containers
        // We need the layout zones info - this should come from the stored layout data
        const containers: LayoutContainer[] = [];

        // Get zones from the layout (they should be stored with the layoutRef)
        const zones: unknown = layoutRef.zones?.zones;
        const renderable = Array.isArray(zones)
          ? zones.filter(isRenderableZone)
          : [];

        for (const zone of renderable) {
          const zoneAssignment = layoutRef.zonePlaylistMap[zone.id];
          containers.push({
            playlist: zoneAssignment?.playlist || null,
            style: zoneToStyle(zone) as JSX.CSSProperties,
          });
        }

        return { containers };
      }
    }

    // Zone-based format: a 'zones' array (literal or bound) and an
    // 'aspectRatio' property
    if (opts.zones != null) {
      const zones = resolveArrayOption(
        opts.zones,
        config,
        context,
        globals,
        isRenderableZone
      );
      return {
        containers: zonesToContainers(zones, config, context, globals),
      };
    }

    // Legacy format: template-based containers
    const resolvedContainers = resolveArrayOption(
      opts.containers,
      config,
      context,
      globals,
      isPlainObject
    );

    // Convert rect to style for each container if rect is provided
    // Also resolve the playlist binding for each container
    const containers = resolvedContainers.map((container: any) => {
      // Resolve the playlist binding - it might be {key: "options.playlist_1"} or already resolved
      const resolvedPlaylist = resolveOption(
        container.playlist,
        config,
        context,
        globals
      );

      // Style and rect values may be bindings; a rect sets absolute
      // positioning over the style.
      const style = resolveStyle(container.style, config, context, globals);
      if (isPlainObject(container.rect)) {
        Object.assign(
          style,
          rectToStyle(resolveStyle(container.rect, config, context, globals))
        );
      }

      return { playlist: resolvedPlaylist, style } as LayoutContainer;
    });

    return { containers };
  }
}
interface LayoutProps extends BaseComponentProps {
  opts: LayoutComponentOptions;
  component?: LayoutComponent;
  resourceManager: ResourceManager;
  globals: PlayerGlobals;
}

export const Layout: Component<LayoutProps> = (props) => {
  const timeline = new Timeline('layout', { loop: true });
  const containers = createMemo(() => props.opts.containers);
  // Slots whose current playlist is ready. The layout reports ready each
  // time all of its current slots become ready (an empty layout at once).
  const readyContainers = new Set<number>();
  let reportedReady = false;
  const checkReady = () => {
    const ready = containers().every((_, i) => readyContainers.has(i));
    if (ready && !reportedReady) props.onReady();
    reportedReady = ready;
  };
  const setContainerReady = (index: number, ready: boolean) => {
    if (ready) {
      readyContainers.add(index);
      checkReady();
    } else {
      readyContainers.delete(index);
      reportedReady = false;
    }
  };
  // Removing or emptying slots can make the remaining ones all ready.
  createEffect(() => {
    containers();
    untrack(checkReady);
  });

  // Override play to safeguard against NaN offset (can happen if parent timeline had duration 0)
  const originalPlay = timeline.play.bind(timeline);
  timeline.play = (offset: number = 0) => {
    const safeOffset = isNaN(offset) ? 0 : offset;
    originalPlay(safeOffset);
  };

  const timelineItem = {
    start: 0,
    child: timeline,
    repeat: true, // Layout should always be considered for playing
  };
  props.timeline.add(timelineItem);

  const merged = createMemo(() =>
    mergeProps(
      {
        width: '100%',
        height: '100%',
        position: 'relative' as const,
      },
      props.style
    )
  );

  let startTimer: ReturnType<typeof setTimeout> | undefined;

  onCleanup(() => {
    clearTimeout(startTimer);
    props.timeline.remove(timelineItem);
    timeline.pause();
  });

  onMount(() => {
    // If the parent timeline is already playing when we mount,
    // we need to manually start our timeline since we missed the initial play call
    if (props.timeline.isRunning()) {
      // Give a small delay to ensure container children have mounted and set up their play overrides
      startTimer = setTimeout(() => {
        // The parent may have paused (without unloading us) meanwhile.
        if (!props.timeline.isRunning()) return;
        timeline.play(props.timeline.time - timelineItem.start);
      }, 0);
    }
  });

  return (
    <div style={merged()}>
      {/* Options re-resolve when a reactive binding changes (e.g. "@shape" or
          "@now" in a style or rect), giving new container objects. Containers
          are kept by position and only remount when their playlist changes,
          so restyling or resizing a zone never restarts its media. */}
      <Index each={containers()}>
        {(container, index) => {
          const playlist = createMemo(() => container().playlist);
          const view = createMemo(() => {
            const json = playlist();
            // Readiness belongs to this slot's current playlist: forget it
            // when the playlist is replaced or the slot is removed, and
            // ignore late callbacks from a replaced container.
            let current = true;
            onCleanup(() => {
              current = false;
              setContainerReady(index, false);
            });
            return (
              <LayoutContainer
                playlist={json}
                style={container().style}
                timeline={timeline}
                resourceManager={props.resourceManager}
                globals={props.globals}
                component={props.component}
                onReady={() => current && setContainerReady(index, true)}
              />
            );
          });
          return <>{view()}</>;
        }}
      </Index>
    </div>
  );
};

/**
 * Placeholder for zones without a playlist: Castmill's idle effect. Previews
 * also name the reason, which screens on display do not show.
 */
const LayoutContainerPlaceholder: Component<{
  style: JSX.CSSProperties;
  globals: PlayerGlobals;
  timeline: Timeline;
}> = (props) => {
  const effect = createIdleEffect(document, {
    label:
      props.globals.target === 'poster' ? undefined : 'No playlist selected',
    still: props.globals.target === 'thumbnail',
  });
  const timelineItem: TimelineItem = {
    start: 0,
    repeat: true,
    child: {
      play: () => effect.setPaused(false),
      pause: () => effect.setPaused(true),
      seek: () => {},
      duration: () => 0,
    },
  };
  effect.setPaused(!props.timeline.isRunning());
  props.timeline.add(timelineItem);
  onCleanup(() => {
    props.timeline.remove(timelineItem);
    effect.destroy();
  });
  return (
    <div data-empty-zone="" style={{ ...props.style, overflow: 'hidden' }}>
      {effect.el}
    </div>
  );
};

const LayoutContainer: Component<{
  playlist: JsonPlaylist;
  resourceManager: ResourceManager;
  globals: PlayerGlobals;
  style: JSX.CSSProperties;
  timeline: Timeline;
  component?: LayoutComponent;
  onReady: () => void;
}> = (props) => {
  // If no playlist is selected or playlist has no items, render a placeholder
  const json = props.playlist;
  if (!json || !json.items || json.items.length === 0) {
    onMount(() => props.onReady());
    return (
      <LayoutContainerPlaceholder
        style={props.style}
        globals={props.globals}
        timeline={props.timeline}
      />
    );
  }

  let containerRef: HTMLDivElement | undefined;
  let renderer: Renderer | undefined;

  let timeline: Timeline;
  let timelineItem: TimelineItem;
  let showingSubscription: Subscription;
  let seekingSubscription: Subscription;
  let seekToPlaySubscription: Subscription | undefined;
  let unsubscribePlaying: (() => void) | undefined;

  const playlist = Playlist.fromJSON(
    json,
    props.resourceManager,
    props.globals
  );
  const detachPlaylist = props.component?.attachRenderedPlaylist(playlist);

  onCleanup(() => {
    detachPlaylist?.();
    showingSubscription?.unsubscribe();
    seekingSubscription?.unsubscribe();
    seekToPlaySubscription?.unsubscribe();
    unsubscribePlaying?.();
    if (timelineItem) props.timeline.remove(timelineItem);
    timeline?.pause();
    playlist.layers.forEach((item) => item.unload());
    renderer?.clean();
  });

  onMount(() => {
    // Don't pass a fixed duration - let the timeline calculate it dynamically
    // from its children (e.g., scroller items). This allows the duration to
    // be determined after all widgets are mounted and their durations are known.
    timeline = new Timeline('layout-container', {
      loop: true,
    });

    // Override duration to return the playlist's actual duration
    // This allows the parent timeline to calculate the correct max duration
    const originalDuration = timeline.duration.bind(timeline);
    timeline.duration = () => {
      const playlistDur = playlist.duration();
      return playlistDur > 0 ? playlistDur : originalDuration();
    };

    // Mark as repeat so parent timeline knows to keep it playing during loops
    // The duration is 0/dynamic but it should continue playing
    timelineItem = {
      start: 0,
      child: timeline,
      repeat: true,
    };

    props.timeline.add(timelineItem);

    if (containerRef) {
      // Position is set via style prop from rectToStyle conversion
      renderer = new Renderer(containerRef);

      let playing$: Subscription;
      let timerSubscription: Subscription;
      let isPlaying = false;
      let isReady = false;
      let pendingPlayOffset: number | null = null;
      let isSeeking = false;
      let seekTarget: number = 0;

      // Helper to unsubscribe from playback subscriptions
      const stopPlayback = () => {
        playing$?.unsubscribe();
        timerSubscription?.unsubscribe();
      };
      unsubscribePlaying = stopPlayback;

      // Helper to start/restart playback from a given time (synchronous, assumes seek is done)
      const startPlaybackImmediate = (startTime: number = 0) => {
        // Clean up previous playback
        stopPlayback();

        // Wrap at the current playlist duration: item durations measured
        // during playback (e.g. auto-timed lists) move the loop boundary.
        const timer$ = timer(Date.now(), startTime, 100, () =>
          playlist.duration()
        ).pipe(share());

        timerSubscription = timer$.subscribe();

        playing$ = playlist.play(renderer!, timer$, { loop: true }).subscribe({
          error: (err) =>
            console.error('[LayoutContainer] playlist.play error:', err),
        });
      };

      const seekToPlay = (offset: number) => {
        seekToPlaySubscription?.unsubscribe();
        seekToPlaySubscription = playlist
          .seek(offset)
          .pipe(take(1))
          .subscribe({
            next: () => {
              if (isPlaying) startPlaybackImmediate(offset);
            },
            error: (err) =>
              console.error('[LayoutContainer] playlist.seek error:', err),
          });
      };

      // The first frame is shown: playback can start.
      const markReady = () => {
        if (isReady) return;
        isReady = true;
        showingSubscription?.unsubscribe();
        props.onReady();
        // If play was called before show completed, start playback now
        if (pendingPlayOffset !== null) {
          const offset = pendingPlayOffset;
          pendingPlayOffset = null;
          seekToPlay(offset);
        }
      };

      const originalSeek = timeline.seek.bind(timeline);
      (timeline as any).seek = (time: number) => {
        // Track that we're seeking and to what position
        isSeeking = true;
        seekTarget = time;

        // Stop current playback before seeking - this is critical!
        // Without this, nested widgets' timelines may still be in "playing" state
        // and will throw "Cannot seek while playing"
        stopPlayback();
        seekToPlaySubscription?.unsubscribe();

        // When seeking (e.g., during loop restart), prepare playlist for the new position
        seekingSubscription?.unsubscribe();

        // Reset playlist time immediately
        playlist.time = time;

        seekingSubscription = playlist
          .seek(time)
          .pipe(switchMap(() => playlist.show(renderer!)))
          .subscribe(() => {
            isSeeking = false;
            // Playback starts below from the seek position instead.
            pendingPlayOffset = null;
            originalSeek(time);
            // Its frame may have replaced the first one before that showed
            // (e.g. a catch-up seek on mount), so it also makes us ready.
            markReady();
            // If we should be playing, start playback from the seek position
            if (isPlaying) {
              startPlaybackImmediate(time);
            }
          });
      };

      // Show the playlist content first - this must complete before play works correctly
      showingSubscription = playlist
        .show(renderer!)
        .pipe(take(1))
        .subscribe({
          next: markReady,
          error: (err) => {
            console.error('Error showing playlist in layout container', err);
          },
        });

      const originalPlay = timeline.play.bind(timeline);
      (timeline as any).play = (offset: number = 0) => {
        isPlaying = true;

        // If we're in the middle of a seek operation, don't start playback here.
        // The seek callback will start playback when it completes.
        if (isSeeking) {
          originalPlay(offset);
          return;
        }

        if (isReady) {
          // Seek first, then start playback
          stopPlayback();
          seekToPlay(offset);
        } else {
          // Defer playback until show completes
          pendingPlayOffset = offset;
        }
        originalPlay(offset);
      };

      const originalPause = timeline.pause.bind(timeline);
      (timeline as any).pause = () => {
        isPlaying = false;
        pendingPlayOffset = null;
        seekToPlaySubscription?.unsubscribe();
        stopPlayback();
        originalPause();
      };

      // If the parent timeline (layout's timeline) is already running,
      // we need to start our playlist playback manually since we missed the play call
      if (props.timeline.isRunning()) {
        const currentTime = props.timeline.time;
        // Trigger our overridden play method
        // Safeguard against NaN (can happen if parent timeline started with duration 0)
        const safeTime = isNaN(currentTime) ? 0 : currentTime;
        (timeline as any).play(safeTime);
      }

      // props.onReady();
    }
  });

  return <div ref={containerRef} style={props.style}></div>;
};

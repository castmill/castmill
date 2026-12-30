import { ResourceManager } from '@castmill/cache';

import { Status } from './playable';
import { Layer } from './layer';
import { EventEmitter } from 'eventemitter3';
import { of, from, race, defer, Observable, Subject, Subscription } from 'rxjs';
import {
  concatMap,
  filter,
  finalize,
  take,
  map,
  repeat,
  share,
  takeUntil,
  takeWhile,
  tap,
  switchMap,
} from 'rxjs/operators';
import { PlaybackPhase, Renderer, RendererPlayOptions } from './renderer';
import { JsonPlaylist } from './';
import {
  PlayerGlobals,
  PlayerRuntimeError,
} from './interfaces/player-globals.interface';
import {
  DebugItemInfo,
  DebugTransitionInfo,
  isDebugOverlayEnabled,
} from './debug';
import {
  PlaylistTransition,
  clampTransitionDuration,
  createPlaylistTransition,
  resolveItemTransition,
  resolvePlaylistTransition,
} from './transitions/playlist-transition';
import { Transition } from './transitions/transition';

/**
 * How long the current item may stay blocked (e.g. a video waiting for a
 * hardware decoder) before the playlist skips to the next item.
 */
export const BLOCKED_ITEM_SKIP_MS = 1000;

/** Emitted by looping playback when `endPass` ends it. */
const PASS_ENDED = 'playlist:pass-ended';

const SAMPLE_MS = 1000;
const PREPARATION_TIMEOUT_MS = 45_000;
const STALL_GRACE_MS = 5000;
const RESTART_COOLDOWN_MS = 120_000;

/**
 * With a transition, the next item starts loading this long before the
 * current item ends (or twice the transition, when longer), so it can be
 * shown at once when its slot starts.
 */
export const PRELOAD_LEAD_MS = 5000;

/** Options of `playMonitoredItem` that depend on the playlist transition. */
interface ItemPlayback {
  /** The layer instance to play, the item's layer or its twin. */
  instance: Layer;
  /** Transition from the visible layer into this item. */
  transition?: Transition;
  /** Starts loading the next item. */
  preload?: () => void;
  /** How long before the slot ends `preload` runs. */
  preloadLead?: number;
  /** End the slot when the playlist time wraps (a single looping item). */
  endOnWrap?: boolean;
}

interface PlaybackStats {
  items: number;
  skips: number;
  restarts: number;
  lastRestart?: string;
  tickGap: number;
  lastTick?: number;
  lastDraw?: number;
  slowestPreparation: number;
  slowestTransition: number;
}

/**
 * Maps the timer onto playlist time. The mapping can be shifted forward to
 * skip an item, and held while the current item is blocked so the item still
 * starts from its beginning. The shift lasts for one `play` call.
 */
class PlaylistClock {
  /** Completed passes: wraps, also when an item is skipped past the end. */
  passes = 0;
  private skew = 0;
  private held?: number;
  private last = 0;
  private lastValue?: number;
  private period: number;

  // `start` is the playlist time playback starts at, so an item that is
  // already blocked before the first tick is held at its start offset.
  constructor(
    private readonly duration: () => number,
    start = 0,
    private readonly loop = true
  ) {
    this.period = duration();
    this.last = this.wrap(start);
  }

  map(value: number): number {
    const period = this.duration();
    if (period !== this.period) {
      // An item duration changed (e.g. measured during playback): continue
      // from the last playlist time instead of re-wrapping the skewed time.
      if (this.lastValue !== undefined) this.skew = this.last - this.lastValue;
      this.period = period;
    }
    this.lastValue = value;
    if (this.held !== undefined) {
      this.skew = this.held - value;
    }
    const next = this.wrap(value + this.skew);
    if (next < this.last) this.passes++;
    this.last = next;
    return this.last;
  }

  hold(start: number, end: number): void {
    if (this.held !== undefined) return;
    // Hold inside the item's slot, also when the previous slot's last tick
    // is the latest mapped time.
    this.held = this.last >= start && this.last < end ? this.last : start;
  }

  release(): void {
    this.held = undefined;
  }

  jumpTo(time: number): void {
    this.held = undefined;
    const next = this.wrap(time);
    if (next !== time) this.passes++;
    this.skew += next - this.last;
    this.last = next;
  }

  private wrap(value: number): number {
    const duration = this.duration();
    return this.loop && duration > 0
      ? ((value % duration) + duration) % duration
      : value;
  }
}

interface LayerWithOffsets {
  start: number;
  end: number;
  duration: number;
  layer: Layer;
}

function debugItem({ layer, duration }: LayerWithOffsets): DebugItemInfo {
  let itemDuration: number | undefined;
  try {
    itemDuration = layer.duration();
  } catch {
    itemDuration = undefined;
  }
  return {
    name: layer.name,
    widget: layer.debugInfo.widget,
    type: layer.debugInfo.type,
    media: layer.debugInfo.media,
    duration,
    itemDuration,
  };
}

export class Playlist extends EventEmitter {
  public layers: Layer[] = [];
  private _revision = 0;
  // Every item of the playing layers is blocked: none can be skipped to.
  private _waitingForPlayableItem = false;

  time: number = 0;

  status: Status = Status.NotReady;

  private debugLayer?: HTMLElement;

  /** Id of the JSON playlist this playlist was created from, if any. */
  public id?: number | string;

  /**
   * Transition between consecutive items, from the playlist settings. An
   * item's `Layer.transition` overrides it for the transition into the item.
   */
  public transition?: PlaylistTransition;

  /**
   * Loads the next item ahead of its slot even without a transition, so it
   * is shown at once. Set for JSON playlists; queues of whole playlists (the
   * device content queue) don't preload, which keeps at most two layers
   * mounted.
   */
  public preloadItems = false;

  // A single item transitions into a copy of itself, its twin.
  private twins = new Map<Layer, Layer>();
  private originals = new WeakMap<Layer, Layer>();

  private lastRestartAt = -Infinity;
  private readonly playbackStats: PlaybackStats = {
    items: 0,
    skips: 0,
    restarts: 0,
    tickGap: 0,
    slowestPreparation: 0,
    slowestTransition: 0,
  };

  constructor(
    public name: string,
    private resourceManager: ResourceManager,
    private globals?: PlayerGlobals
  ) {
    super();
    // this.toggleDebug();
  }

  /**
   * Deserializes a plain object (as the result of JSON.parse) into a Playlist
   * including all the items, settings, etc.
   *
   * @param json
   */
  static fromJSON(
    json: JsonPlaylist,
    resourceManager: ResourceManager,
    globals: PlayerGlobals = { target: 'preview' }
  ) {
    if (json.locale && !globals.locale) {
      globals = { ...globals, locale: json.locale };
    }
    const playlist = new Playlist(json.name, resourceManager, globals);
    playlist.id = json.id;
    // `target` only selects the media file variant; devices play 'poster'.
    playlist.transition = resolvePlaylistTransition(json.settings);
    playlist.preloadItems = true;
    const items = json.items || [];
    // A single item loops by itself, unless it transitions into itself.
    const single =
      items.length === 1 ? resolveItemTransition(items[0].transition) : null;
    const itemGlobals = {
      ...globals,
      loopPlaylistItem:
        items.length === 1 &&
        !(single === undefined ? playlist.transition : single),
    };

    for (let i = 0; i < items.length; i++) {
      const layer = Layer.fromJSON(items[i], resourceManager, itemGlobals);
      playlist.add(layer);
    }
    return playlist;
  }

  /**
   * `endPass` is asked when looping playback completes a pass, also when the
   * pass ends with a skipped item; returning true completes playback there.
   */
  play(
    renderer: Renderer,
    timer$: Observable<number>,
    opts?: { loop?: boolean; endPass?: () => boolean }
  ) {
    return defer(() => this.playLayers(renderer, timer$, opts ?? {})).pipe(
      finalize(() => renderer.debugOverlay?.hide())
    );
  }

  toggleDebug() {
    this.layers.map((layer) => layer.toggleDebug());
  }

  private getLayersWithOffsets(): LayerWithOffsets[] {
    // Offsets follow the entries, not `this.layers`: running playback keeps
    // them when layers are edited, and sees layers replaced on recovery.
    const entries: LayerWithOffsets[] = this.layers.map((layer, index) => {
      const start = () =>
        entries
          .slice(0, index)
          .reduce((end, previous) => end + previous.layer.duration(), 0);
      return {
        get start() {
          return start();
        },
        get duration() {
          return this.layer.duration();
        },
        get end() {
          return start() + this.layer.duration();
        },
        layer,
      };
    });
    return entries;
  }

  private playLayers(
    renderer: Renderer,
    timer$: Observable<number>,
    { loop = false, endPass }: { loop?: boolean; endPass?: () => boolean }
  ) {
    const item = this.findLayer(this.time);

    if (item) {
      const { offset, index, layersWithOffsets } = item;
      // The first layer must be seeked at a relative offset, the rest after it with offset 0.
      let first = 1;

      // Rotate array when loop is active
      // (so that we can have a complete array to loop with from current item offset)
      const elements = loop
        ? layersWithOffsets
            .slice(index)
            .concat(layersWithOffsets.slice(0, index))
        : layersWithOffsets.slice(index);

      // We start playing from the found layer at the current offset.
      const duration = () =>
        layersWithOffsets.reduce((acc, item) => acc + item.duration, 0);
      const clock = new PlaylistClock(duration, this.time, loop);
      const skips = { count: 0 };
      this._waitingForPlayableItem = false;
      const stats = this.playbackStats;
      stats.lastTick = undefined;
      stats.lastDraw = undefined;
      // Looping playback asks `endPass` whenever a pass completes.
      const passEnded$ = new Subject<void>();
      let passes = clock.passes;
      const endsPass = () => {
        if (clock.passes === passes) return false;
        passes = clock.passes;
        return endPass?.() === true;
      };
      const playlistTimer$ = timer$.pipe(
        map((value) => clock.map(value)),
        tap(() => {
          if (endsPass()) passEnded$.next();
        }),
        tap((value) => {
          const now = Date.now();
          if (stats.lastTick !== undefined) {
            stats.tickGap = Math.max(stats.tickGap, now - stats.lastTick);
          }
          stats.lastTick = now;
          this.time = value;
        }),
        share()
      );

      const playing$ = from(elements).pipe(
        concatMap((element, i) => {
          // A skipped last item ends the pass before the next tick.
          if (!first && element === layersWithOffsets[0] && endsPass()) {
            return of(PASS_ENDED);
          }
          const isFirst = !!first;
          const layerOffset = first ? offset : 0;
          first = 0;
          stats.items++;
          const itemIndex = layersWithOffsets.indexOf(element);
          this.notifyItemStart(itemIndex, layersWithOffsets.length);
          const next =
            i + 1 < elements.length
              ? elements[i + 1]
              : loop
                ? elements[0]
                : undefined;
          const count = layersWithOffsets.length;
          const previous =
            layersWithOffsets[(itemIndex - 1 + count) % count] ?? element;
          const playback = this.itemPlayback(
            renderer,
            element,
            previous,
            next,
            isFirst
          );
          return this.playMonitoredItem(
            renderer,
            clock,
            playlistTimer$,
            element,
            skips,
            layersWithOffsets.length,
            layerOffset,
            stats,
            (health) =>
              this.updateDebugOverlay(
                renderer,
                Math.max(
                  0,
                  Math.min(this.time - element.start, element.duration)
                ),
                element,
                next,
                {
                  index: itemIndex,
                  count: layersWithOffsets.length,
                  duration: duration(),
                },
                health
              ),
            !loop,
            playback
          );
        })
      );

      if (loop) {
        return playing$.pipe(
          repeat(),
          takeWhile((value) => value !== PASS_ENDED),
          takeUntil(passEnded$)
        );
      } else {
        return playing$;
      }
    } else {
      return of('end');
    }
  }

  /** Transition from the previous item into `layer`, if any. */
  transitionInto(layer: Layer): PlaylistTransition | undefined {
    const override = this.originalOf(layer).transition;
    return override === undefined ? this.transition : (override ?? undefined);
  }

  private originalOf(layer: Layer): Layer {
    return this.originals.get(layer) ?? layer;
  }

  private twinOf(layer: Layer): Layer | undefined {
    let twin = this.twins.get(layer);
    if (!twin) {
      twin = layer.clone();
      if (twin) {
        this.twins.set(layer, twin);
        this.originals.set(twin, layer);
      }
    }
    return twin;
  }

  /**
   * The instance of the item `layer` to show after the `visible` layer: its
   * twin when the item would otherwise transition into itself.
   */
  private instanceFor(layer: Layer, visible?: Layer): Layer {
    if (visible !== layer || !this.transitionInto(layer)) return layer;
    return this.twinOf(layer) ?? layer;
  }

  private itemPlayback(
    renderer: Renderer,
    element: LayerWithOffsets,
    previous: LayerWithOffsets,
    next: LayerWithOffsets | undefined,
    isFirst: boolean
  ): ItemPlayback {
    const config = this.transitionInto(element.layer);
    const nextConfig = next && this.transitionInto(next.layer);
    // Loads the next item ahead of its slot: for its transition, or to cut
    // to an item that is already loaded. A single item without transitions
    // loops inside its widget instead.
    const preload =
      next &&
      (nextConfig || (this.preloadItems && next.layer !== element.layer))
        ? () =>
            renderer.prepare(
              this.instanceFor(next.layer, renderer.getCurrentLayer())
            )
        : undefined;
    const preloadLead = Math.max(
      PRELOAD_LEAD_MS,
      2 * (nextConfig?.duration ?? 0)
    );
    if (!config) return { instance: element.layer, preload, preloadLead };
    const visible = renderer.getCurrentLayer();
    // Playback that (re)starts on the item that is visible continues it.
    const instance =
      isFirst && visible && this.originalOf(visible) === element.layer
        ? visible
        : this.instanceFor(element.layer, visible);

    const duration = clampTransitionDuration(
      config.duration,
      previous.duration,
      element.duration
    );
    return {
      instance,
      transition: duration
        ? createPlaylistTransition(config.type, duration)
        : undefined,
      preload,
      preloadLead,
      // A single item without a twin keeps looping inside its slot.
      endOnWrap: this.layers.length === 1 && element.layer.canClone(),
    };
  }

  private transitionDebug(
    renderer: Renderer,
    current: Layer
  ): DebugTransitionInfo | undefined {
    const config = this.transitionInto(current);
    if (!config && !this.preloadItems) return;
    const { active, prepared, stats } = renderer.getTransitionDebug();
    return {
      type: config?.type ?? 'none',
      preset: config?.preset,
      duration: config?.duration,
      override: this.originalOf(current).transition !== undefined,
      twin: this.twins.size > 0,
      active,
      next: prepared,
      run: stats.run,
      cut: stats.cut,
      forced: stats.forced,
      preloads: stats.preloads,
      peakPreload: stats.peakPreload,
      lastHold: stats.lastHold,
    };
  }

  private notifyItemStart(index: number, count: number) {
    const onItemStart = this.globals?.onItemStart;
    if (!onItemStart) return;
    try {
      onItemStart({ playlistId: this.id, index, count });
    } catch {
      // A host callback must never break playback.
    }
  }

  /**
   * Plays an item, holding the playlist clock while the item is blocked. An
   * item blocked for BLOCKED_ITEM_SKIP_MS is skipped. When every item has
   * been skipped in a row, skipping would only cycle through blocked items,
   * so the area is left empty and the item plays as soon as it can.
   * Unsignalled stalls can retry without restarting the zone's clock.
   */
  private playMonitoredItem(
    renderer: Renderer,
    clock: PlaylistClock,
    timer$: Observable<number>,
    element: LayerWithOffsets,
    skips: { count: number },
    count: number,
    layerOffset: number,
    stats: PlaybackStats,
    draw: (health: string[]) => void,
    holdOnReadiness: boolean,
    playback: ItemPlayback = { instance: element.layer }
  ): Observable<string | number> {
    return new Observable<string | number>((subscriber) => {
      let skipTimer: ReturnType<typeof setTimeout> | undefined;
      let waiting = false;
      let playing: Subscription | undefined;
      let layer = playback.instance;
      let phase: PlaybackPhase = 'seeking';
      let phaseStarted = Date.now();
      let preparationStarted = phaseStarted;
      let phaseDeadline = phaseStarted + PREPARATION_TIMEOUT_MS;
      let slotEnded: number | undefined;
      let preparingRetry = false;
      let lastSample = phaseStarted;
      let lastPosition = this.time;
      let suspendedAt = -Infinity;
      const recover = this.globals?.recoverStalledPlayback;
      const onProgress = this.globals?.onItemProgress;
      let shortItemPending =
        !!onProgress && element.duration - layerOffset <= SAMPLE_MS;

      const setPhase = (next: PlaybackPhase, expected = 0) => {
        const now = Date.now();
        if (phase === 'showing') {
          stats.slowestPreparation = Math.max(
            stats.slowestPreparation,
            now - preparationStarted
          );
        }
        if (phase === 'transitioning') {
          stats.slowestTransition = Math.max(
            stats.slowestTransition,
            now - phaseStarted
          );
        }
        phase = next;
        phaseStarted = now;
        phaseDeadline =
          now +
          (next === 'transitioning'
            ? expected + STALL_GRACE_MS
            : PREPARATION_TIMEOUT_MS);
        if (
          preparingRetry &&
          (next === 'playing' || next === 'transitioning')
        ) {
          preparingRetry = false;
          updateClock();
        }
      };

      const stopTimer = () => {
        clearTimeout(skipTimer);
        skipTimer = undefined;
      };

      const onBlockExpired = () => {
        skipTimer = undefined;
        if (!block) return;
        layer.reportError(block);
        if (skips.count + 1 < count) {
          skips.count++;
          stats.skips++;
          clock.jumpTo(element.end);
          playing?.unsubscribe();
          subscriber.complete();
        } else {
          waiting = true;
          this._waitingForPlayableItem = true;
          renderer.blank(layer);
        }
      };

      let block: PlayerRuntimeError | undefined;
      let readinessBlock: PlayerRuntimeError | undefined;
      const updateClock = () => {
        if (preparingRetry || block || (holdOnReadiness && readinessBlock)) {
          clock.hold(element.start, element.end);
        } else {
          clock.release();
        }
      };
      const onBlocked = (value: PlayerRuntimeError | undefined) => {
        if (block && !value) suspendedAt = Date.now();
        block = value;
        if (value) {
          if (!waiting && skipTimer === undefined) {
            skipTimer = setTimeout(onBlockExpired, BLOCKED_ITEM_SKIP_MS);
          }
        } else {
          stopTimer();
          if (waiting) {
            // The item recovered: it can be skipped again if it fails later.
            waiting = false;
            this._waitingForPlayableItem = false;
            skips.count = 0;
          }
        }
        updateClock();
      };

      // Keeps the clock running while the item waits to be shown, so holds
      // and skips start from the current time.
      const ticking = timer$.subscribe((position) => {
        // Short slots can disappear before the first health interval. Sample
        // one advancing tick in the slot, never the tick that wraps or ends it.
        if (!shortItemPending) return;
        if (
          phase === 'playing' &&
          !block &&
          !readinessBlock &&
          position > lastPosition &&
          position >= element.start &&
          position < element.end
        )
          sample(true);
        else lastPosition = position;
      });
      const watchLayer = () => {
        const subscriptions = layer.blocked$().subscribe(onBlocked);
        if (holdOnReadiness || recover || renderer.debugOverlay || onProgress) {
          subscriptions.add(
            (layer.readiness$?.() ?? of(undefined)).subscribe((value) => {
              if (readinessBlock && !value) suspendedAt = Date.now();
              readinessBlock = value;
              updateClock();
            })
          );
        }
        return subscriptions;
      };
      let layerSubscriptions = watchLayer();
      const start = (offset: number, retry = false) =>
        this.playLayer(
          renderer,
          timer$,
          layer,
          offset,
          () => element.start,
          () => element.end,
          setPhase,
          () => {
            slotEnded ??= Date.now();
          },
          retry,
          {
            transition: retry ? undefined : playback.transition,
            elapsed: () => Math.max(0, this.time - element.start),
          },
          !!playback.endOnWrap
        ).subscribe({
          next: (value) => subscriber.next(value),
          error: (error) => subscriber.error(error),
          complete: () => {
            skips.count = 0;
            subscriber.complete();
          },
        });

      const sample = (progressOnly = false) => {
        const now = Date.now();
        const debug = !!renderer.debugOverlay && isDebugOverlayEnabled();
        const late = now - lastSample > SAMPLE_MS + STALL_GRACE_MS;
        lastSample = now;
        if (late || (typeof document !== 'undefined' && document.hidden)) {
          suspendedAt = now;
        }
        if (!debug && !recover && !onProgress) return;
        const widget = layer.samplePlayback?.() ?? [];
        const expired = (deadline: number) =>
          now >= deadline && now >= suspendedAt + STALL_GRACE_MS;
        const stall =
          phase !== 'playing' && expired(phaseDeadline)
            ? phase
            : phase === 'playing' &&
                slotEnded !== undefined &&
                expired(slotEnded + STALL_GRACE_MS)
              ? 'finishing'
              : widget.some(
                    ({ deadline }) =>
                      deadline !== undefined && expired(deadline)
                  )
                ? 'widget transition'
                : undefined;
        const intentionalWait =
          block ||
          readinessBlock?.category === 'playback' ||
          (readinessBlock &&
            phase === 'playing' &&
            stall !== 'widget transition');
        if (
          onProgress &&
          phase === 'playing' &&
          !stall &&
          !block &&
          !readinessBlock &&
          slotEnded === undefined &&
          this.time !== lastPosition &&
          renderer.getCurrentLayer() === layer
        ) {
          shortItemPending = false;
          try {
            onProgress(layer.el);
          } catch {
            // Host telemetry must never interrupt playback or recovery.
          }
        }
        lastPosition = this.time;
        if (progressOnly) return;
        if (
          debug &&
          (stats.lastDraw === undefined || now - stats.lastDraw >= SAMPLE_MS)
        ) {
          stats.lastDraw = now;
          const reason = block || readinessBlock;
          const health = [
            `${block ? 'blocked' : phase} ${now - phaseStarted}ms${reason?.code ? ` (${reason.code})` : ''}`,
            `Items ${stats.items} · skips ${stats.skips} · restarts ${stats.restarts}`,
            `Peak ms tick ${stats.tickGap} · prep ${stats.slowestPreparation} · trans ${stats.slowestTransition}`,
          ];
          if (stats.lastRestart)
            health.push(`Last restart: ${stats.lastRestart}`);
          if (stall && !intentionalWait) health.push(`Stalled: ${stall}`);
          if (
            stats.lastTick !== undefined &&
            now - stats.lastTick > STALL_GRACE_MS
          )
            health.push(`No clock tick for ${now - stats.lastTick}ms`);
          const el = renderer.el;
          health.push(
            `DOM ${el.getElementsByTagName('*').length} · video ${el.getElementsByTagName('video').length} · img ${el.getElementsByTagName('img').length}`
          );
          widget.slice(0, 4).forEach(({ label }) => health.push(label));
          draw(health);
        }
        if (
          !recover ||
          !stall ||
          intentionalWait ||
          now - this.lastRestartAt < RESTART_COOLDOWN_MS
        )
          return;

        this.lastRestartAt = now;
        stats.restarts++;
        stats.lastRestart = stall;
        const pending = new Set<string>();
        for (let i = widget.length - 1; i >= 0 && pending.size < 6; i--) {
          const detail = widget[i].pending;
          if (detail) pending.add(detail);
        }
        if (pending.size) {
          console.warn('[Playback] Playlist stall', {
            phase: stall,
            elapsedMs: now - phaseStarted,
            pending: [...pending],
          });
        }
        layer.reportError({
          category: 'playback',
          code: 'playlist-stall-restart',
          error: `Restarting stalled playlist item (${stall})${pending.size ? `: ${[...pending].join('; ')}` : ''}`,
          context: { playlistId: this.id, layerName: layer.name },
        });
        playing?.unsubscribe();
        renderer.resetStalledLayer(layer);
        clock.jumpTo(element.start);
        preparingRetry = true;
        updateClock();
        if (layer === renderer.getCurrentLayer()) {
          const replacement = layer.createRetryLayer();
          if (replacement) {
            layerSubscriptions.unsubscribe();
            if (layer === element.layer) {
              const index = this.layers.indexOf(layer);
              if (index !== -1) this.layers[index] = replacement;
              this.twins.delete(layer);
              element.layer = replacement;
              this.emit('layer:replaced', layer, replacement);
            } else {
              this.twins.set(element.layer, replacement);
              this.originals.set(replacement, element.layer);
            }
            layer = replacement;
            layerSubscriptions = watchLayer();
          }
        }
        slotEnded = undefined;
        preparationStarted = now;
        setPhase('seeking');
        playing = start(0, true);
      };
      playing = start(layerOffset);
      // Loads the next item ahead of its slot, once this item is visible.
      const preload = playback.preload;
      const lead = playback.preloadLead ?? PRELOAD_LEAD_MS;
      let preloaded = false;
      const preloading =
        preload && !subscriber.closed
          ? timer$.subscribe((value) => {
              if (
                preloaded ||
                (phase !== 'playing' && phase !== 'transitioning') ||
                value < element.start ||
                element.end - value > lead
              )
                return;
              preloaded = true;
              preload();
            })
          : undefined;
      // Short items may complete before the periodic sample.
      if (
        !subscriber.closed &&
        renderer.debugOverlay &&
        isDebugOverlayEnabled()
      )
        sample();
      const healthTimer =
        !subscriber.closed && (renderer.debugOverlay || recover || onProgress)
          ? setInterval(sample, SAMPLE_MS)
          : undefined;

      return () => {
        preloading?.unsubscribe();
        clearInterval(healthTimer);
        stopTimer();
        layerSubscriptions.unsubscribe();
        playing?.unsubscribe();
        ticking.unsubscribe();
        clock.release();
        if (waiting) this._waitingForPlayableItem = false;
      };
    });
  }

  private playLayer(
    renderer: Renderer,
    timer$: Observable<number>,
    layer: Layer,
    layerOffset: number,
    start: () => number,
    end: () => number,
    onPhase: (phase: PlaybackPhase, expectedMs?: number) => void,
    onSlotEnd: () => void,
    retry: boolean,
    opts: RendererPlayOptions = {},
    endOnWrap = false
  ): Observable<string | number> {
    const volume = 100;
    let last: number | undefined;
    return renderer.play(
      layer,
      timer$.pipe(
        takeWhile((value) => {
          // A single item's slot spans the whole playlist, so it only ends
          // when the playlist time wraps.
          const wrapped = endOnWrap && last !== undefined && value < last;
          last = value;
          const inSlot = !wrapped && value >= start() && value < end();
          if (!inSlot) onSlotEnd();
          return inSlot;
        }),
        map((value) => value - start()),
        share()
      ),
      layerOffset,
      volume,
      onPhase,
      retry,
      opts
    );
  }

  private updateDebugOverlay(
    renderer: Renderer,
    elapsed: number,
    current: LayerWithOffsets,
    next: LayerWithOffsets | undefined,
    {
      index,
      count,
      duration,
    }: { index: number; count: number; duration: number },
    health: string[]
  ): void {
    const overlay = renderer.debugOverlay;
    if (!overlay) return;
    if (!isDebugOverlayEnabled()) {
      overlay.hide();
      return;
    }
    overlay.update({
      index,
      count,
      elapsed,
      health,
      transition: this.transitionDebug(renderer, current.layer),
      current: debugItem(current),
      next: next && next !== current ? debugItem(next) : undefined,
      playlist: {
        name: this.name,
        elapsed: current.start + elapsed,
        duration,
      },
    });
  }

  /**
   * Toggles debug mode.
   * TODO: We need to show debug information per layer, such as the current time, name, and duration.
   * We also need to show other global information such as memory consumption, etc.
   */
  /*
 private toggleDebug() {
   if (this.debugLayer) {
     this.el.removeChild(this.debugLayer);
     delete this.debugLayer;
   } else {
     this.debugLayer = document.createElement("div");
     this.debugLayer.style.position = "absolute";
     this.debugLayer.style.left = "0";
     this.debugLayer.style.top = "0";
     this.debugLayer.style.width = "100%";
     this.debugLayer.style.height = "100%";
     this.debugLayer.style.zIndex = "10000";
     this.el.appendChild(this.debugLayer);

     // Add element for displaying current layer info
     this.debugLayer.innerHTML = `<div style="position: absolute; left: 0; top: 0; width: 100%; height: 100%; background: rgba(0,0,0,0.5); color: white; font-size: 1.5em; text-align: center;">No layer</div>`;
   }
 }
 */

  seek(_offset: number) {
    const duration = this.duration();
    const offset =
      Number.isFinite(duration) && duration > 0
        ? ((_offset % duration) + duration) % duration
        : 0;
    this.time = offset;

    let result: [number, number] = [offset, duration];
    const item = this.findLayer(offset);
    if (item) {
      const { layer, offset: relativeOffset = 0 } = item;
      return layer.seek(relativeOffset).pipe(
        switchMap(() => {
          result = [offset, duration];
          return of(result);
        })
      );
    }
    return of(result);
  }

  show(renderer: Renderer) {
    const item = this.findLayer(this.time);
    if (item) {
      const { layer, offset = 0 } = item;
      // A blocked item may never get ready; let playback start so the item
      // can be skipped.
      return race(
        renderer.show(layer, offset),
        layer.blocked$().pipe(
          filter((block) => !!block),
          take(1),
          map(() => 'layer:show:blocked')
        )
      );
    }
    return of('end');
  }

  unload(): void {
    this.layers.forEach((layer) => layer.unload());
    this.twins.forEach((twin) => twin.unload());
    this.twins.clear();
  }

  private findLayer(offset: number) {
    const layersWithOffsets = this.getLayersWithOffsets();
    for (let i = 0; i < layersWithOffsets.length; i++) {
      const item = layersWithOffsets[i];
      if (offset >= item.start && offset < item.end) {
        return {
          index: i,
          offset: offset - item.start,
          duration: item.duration,
          layer: item.layer,
          layersWithOffsets,
        };
      }
    }
  }

  layerDurations(): number[] {
    return this.layers.map((layer) => layer.duration());
  }

  duration(): number {
    return this.layers.reduce((acc, entry) => acc + entry.duration(), 0);
  }

  public get position(): number {
    return this.time;
  }

  /** True while every playing item is blocked (see BLOCKED_ITEM_SKIP_MS). */
  public get waitingForPlayableItem(): boolean {
    return this._waitingForPlayableItem;
  }

  /**
   * Increases when layers are added or removed, so that players notice a
   * replaced layer even when the number of layers is unchanged.
   */
  public get revision(): number {
    return this._revision;
  }

  add(entry: Layer, index?: number): Playlist {
    this._revision++;
    if (index) {
      this.layers.splice(index, 0, entry);
    } else {
      this.layers.push(entry);
    }
    return this;
  }

  remove(entry: Layer): Playlist {
    const index = this.layers.indexOf(entry);
    if (index > -1) {
      this.layers.splice(index, 1);
      this._revision++;
    }
    return this;
  }

  get length(): number {
    return this.layers.length;
  }
}

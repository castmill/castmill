/**
 * renderer.ts
 * (c) Castmill AB 2022
 *
 */
/**
 * Renderer
 *
 * This class renders the content on the DOM.
 */
/**
 *
 * This module helps in playing content in order without risk for
 * overlapping content and other issues. It also allows to use
 * transitions between elements.
 *
 * Basically a Renderer manages one DOM element and the content just beneath it.
 * It can also be seen as a playables orchestrator for a given element.
 *
 */
import { Layer } from './layer';
import { DebugOverlay } from './debug';
import { Transition } from './transitions/transition';
import { MIN_TRANSITION_MS } from './transitions/playlist-transition';
import {
  combineLatest,
  Observable,
  of,
  ReplaySubject,
  Subscription,
} from 'rxjs';
import { filter, switchMap, take, tap, map } from 'rxjs/operators';
import { getLogicalSize } from './utils/logical-size';
import { whenPainted } from './utils/when-painted';
export { PAINT_HOLD_MAX_MS } from './utils/when-painted';
import { findBackdrop } from './transitions/gsap-transition';

export type PlaybackPhase = 'seeking' | 'showing' | 'transitioning' | 'playing';

/** Extra time a transition may take before it is finished at once. */
export const TRANSITION_DEADLINE_GRACE_MS = 1000;

export interface RendererPlayOptions {
  /** Transition from the visible layer to the played one. */
  transition?: Transition;
  /**
   * Milliseconds since the slot of the played layer started. A layer that
   * gets ready late starts its transition part way, or is cut in when the
   * transition would already have ended, so playback stays in sync.
   */
  elapsed?: () => number;
}

export interface RendererTransitionStats {
  /** Transitions started. */
  run: number;
  /** Transitions replaced by a cut because the layer got ready too late. */
  cut: number;
  /** Transitions ended early, e.g. to show another layer. */
  forced: number;
  /** Layers prepared ahead of their slot. */
  preloads: number;
  /** Prepared layers that were played. */
  preloadsUsed: number;
  peakPreload: number;
  lastPreload?: number;
  /** How long the last cut kept the outgoing layer while the next painted. */
  lastHold?: number;
}

export interface RendererTransitionDebug {
  active?: { name: string; elapsed: number; duration: number };
  prepared?: { name: string; state: 'preparing' | 'ready'; ms: number };
  stats: RendererTransitionStats;
}

/** An outgoing layer kept on top after a cut until the next one has painted. */
interface HeldLayer {
  layer: Layer;
  background: string;
  started: number;
  cancel: () => void;
}

interface PreparedLayer {
  layer: Layer;
  ready: boolean;
  /** Whether `play` is waiting for the layer. */
  consumed: boolean;
  started: number;
  ms?: number;
  /** Emits true when the layer is ready, or false when preparing stopped. */
  ready$: ReplaySubject<boolean>;
  subscription?: Subscription;
  blocked?: Subscription;
}

interface ActiveTransition {
  transition: Transition;
  outgoing: Layer;
  incoming: Layer;
  started: number;
  done$: ReplaySubject<string>;
  remaining: () => number;
  subscription?: Subscription;
  deadline?: ReturnType<typeof setTimeout>;
}

/**
 * Viewport
 *
 * Units must be in percentage. Where 100% means the whole element.
 */
export interface Viewport {
  left: number;
  top: number;
  height: number;
  width: number;
}
export class Renderer {
  public el: HTMLElement;
  public volume: number = 0;

  private currentLayer?: Layer;
  private pendingLayer?: Layer;
  private prepared?: PreparedLayer;
  private queuedPrepare?: Layer;
  private held?: HeldLayer;
  private activeTransition?: ActiveTransition;

  readonly transitionStats: RendererTransitionStats = {
    run: 0,
    cut: 0,
    forced: 0,
    preloads: 0,
    preloadsUsed: 0,
    peakPreload: 0,
  };

  private debugLayer?: HTMLElement;

  readonly debugOverlay: DebugOverlay;

  constructor(el: HTMLElement) {
    this.el = el;
    this.debugOverlay = new DebugOverlay(el);
  }

  setViewport(viewport: Viewport) {
    const parent = this.el.parentElement;
    const { width, height } = getLogicalSize(
      parent?.hasAttribute('data-castmill-orientation') ? parent : this.el
    );

    const useTransform = false;
    if (useTransform) {
      const scale = 100 / viewport.width;
      this.el.style.transform = `scale(${scale}) translate(${
        25 - viewport.left
      }%, ${25 - viewport.top}%)`;

      this.el.style.clip = `rect(0px, ${width / scale}px, ${height / scale}px, 0px)`;
      this.el.style.webkitMaskClip = `rect(0px, ${width / scale}px, ${height / scale}px, 0px)`;
      this.el.style.clipPath = `inset(0px ${width / scale}px ${height / scale}px 0px)`;
    } else {
      const newWidth = 100 * (100 / viewport.width);
      const newHeight = 100 * (100 / viewport.height);

      const newLeft = -(viewport.left / 100) * newWidth;
      const newTop = -(viewport.top / 100) * newHeight;

      this.el.style.width = `${newWidth}%`;
      this.el.style.height = `${newHeight}%`;
      this.el.style.left = `${newLeft}%`;
      this.el.style.top = `${newTop}%`;

      const clipTop = height * (viewport.top / viewport.height);
      const clipLeft = width * (viewport.left / viewport.width);
      const clipRight = width + clipLeft;
      const clipBottom = height + clipTop;

      this.el.style.clip = `rect(${clipTop}px, ${clipRight}px, ${clipBottom}px, ${clipLeft}px)`;
      this.el.style.webkitMaskClip = `rect(${clipTop}px, ${clipRight}px, ${clipBottom}px, ${clipLeft}px)`;

      const clipPathBottom =
        (height * 100) / viewport.height - (clipTop + height);
      const clipPathRight = (width * 100) / viewport.width - (clipLeft + width);

      this.el.style.clipPath = `inset(${clipTop}px ${clipPathRight}px ${clipPathBottom}px ${clipLeft}px)`;

      this.el.dataset.clip = JSON.stringify({
        x: clipLeft,
        width,
        y: clipTop,
        height,
      });
    }
  }

  toggleDebug() {
    if (this.debugLayer) {
      this.el.removeChild(this.debugLayer);
      delete this.debugLayer;
    } else {
      this.debugLayer = document.createElement('div');
      this.debugLayer.style.position = 'absolute';
      this.debugLayer.style.left = '0';
      this.debugLayer.style.top = '0';
      this.debugLayer.style.width = '100%';
      this.debugLayer.style.height = '100%';
      this.debugLayer.style.zIndex = '10000';
      this.debugLayer.style.color = 'white';
      this.debugLayer.style.fontSize = '1.5em';
      this.el.appendChild(this.debugLayer);
      // Add element for displaying current layer info
      /*
      this.debugLayer.innerHTML = `
        <div style="background: rgba(0,0,0,0.5); text-align: center;">
          No layer
        </div>`;
      */
    }
  }

  private updateDebug(text: string) {
    if (this.debugLayer) {
      this.debugLayer.innerHTML = `
      <div style="position: absolute; bottom: 0;background: rgba(0,0,0,0.5); text-align: center;">
        ${text}
      </div>`;
    }
  }

  private removeLayer(layer?: Layer) {
    if (!layer) {
      return;
    }

    layer.unload();
    layer.el.parentElement?.removeChild(layer.el);
  }

  private clearPendingLayer(layer = this.pendingLayer) {
    if (!layer) {
      return;
    }

    this.releasePrepared(layer);

    if (this.pendingLayer === layer) {
      delete this.pendingLayer;
    }

    if (layer !== this.currentLayer) {
      this.removeLayer(layer);
    }
  }

  private setPendingLayer(layer: Layer) {
    const previousPendingLayer = this.pendingLayer;

    if (previousPendingLayer && previousPendingLayer !== layer) {
      this.clearPendingLayer(previousPendingLayer);
    }

    this.pendingLayer = layer;
  }

  /**
   * Loads `layer` hidden underneath the visible layer, so that it can be
   * shown at once when its slot starts. At most one layer is prepared, and
   * never while a transition runs or another layer is being loaded: the
   * request is then queued until they are done, so no more than two layers
   * are mounted at any time.
   */
  prepare(layer: Layer): void {
    if (
      layer === this.currentLayer ||
      layer === this.pendingLayer ||
      this.prepared?.layer === layer
    ) {
      if (this.queuedPrepare === layer) this.queuedPrepare = undefined;
      return;
    }
    const loading =
      this.pendingLayer && this.pendingLayer !== this.prepared?.layer;
    // Playback may be waiting for the prepared layer: prepare after it.
    if (
      this.activeTransition ||
      loading ||
      this.held ||
      this.prepared?.consumed
    ) {
      this.queuedPrepare = layer;
      return;
    }
    this.queuedPrepare = undefined;
    // Replaces an earlier preparation, releasing it before it is forgotten.
    if (this.prepared) this.clearPendingLayer(this.prepared.layer);

    const prepared: PreparedLayer = {
      layer,
      ready: false,
      consumed: false,
      started: Date.now(),
      ready$: new ReplaySubject<boolean>(1),
    };
    this.prepared = prepared;
    this.transitionStats.preloads++;
    layer.el.style.zIndex = '0';
    layer.el.style.visibility = 'hidden';
    this.setPendingLayer(layer);

    const settle = (ready: boolean) => {
      if (prepared.ready || this.prepared !== prepared) return;
      prepared.ready = ready;
      prepared.blocked?.unsubscribe();
      if (ready) {
        prepared.ms = Date.now() - prepared.started;
        this.transitionStats.lastPreload = prepared.ms;
        this.transitionStats.peakPreload = Math.max(
          this.transitionStats.peakPreload,
          prepared.ms
        );
        prepared.ready$.next(true);
      } else {
        this.clearPendingLayer(layer);
      }
    };

    // A layer that cannot load now (e.g. no free hardware decoder) must not
    // hold resources while the current layer plays: it is loaded again when
    // its slot starts.
    prepared.blocked = layer
      .blocked$()
      .pipe(
        filter((block) => !!block),
        take(1)
      )
      .subscribe(() => {
        if (!prepared.consumed) settle(false);
      });
    if (this.prepared !== prepared) return;

    prepared.subscription = layer
      .seek(0)
      .pipe(
        switchMap(() => {
          // Append before showing, so that auto-fitted text can measure.
          this.el.appendChild(layer.el);
          // Without load-time compensation (as a retry): the layer must
          // start from its beginning when its slot starts.
          return layer.show(0, true);
        }),
        take(1)
      )
      .subscribe({
        next: () => settle(true),
        error: () => settle(false),
      });
  }

  /** Stops preparing `layer`, without unmounting it. */
  private releasePrepared(layer: Layer) {
    const prepared = this.prepared;
    if (!prepared || prepared.layer !== layer) return;
    delete this.prepared;
    prepared.subscription?.unsubscribe();
    prepared.blocked?.unsubscribe();
    if (!prepared.ready) prepared.ready$.next(false);
    prepared.ready$.complete();
  }

  private flushPrepare() {
    const queued = this.queuedPrepare;
    if (
      queued &&
      !this.activeTransition &&
      !this.held &&
      (!this.pendingLayer || this.pendingLayer === this.prepared?.layer)
    ) {
      this.queuedPrepare = undefined;
      this.prepare(queued);
    }
  }

  /**
   * Shows the layer, i.e. it displays it on the screen, replacing the
   * visible layer without a transition.
   * @param layer
   * @param offset
   */
  show(layer: Layer, offset: number) {
    this.releaseHeld();
    // Unlike `play`, also for the incoming layer: showing it (e.g. a seek in
    // a paused preview) must not leave the animation running.
    this.finishTransition(true);
    // It is annoying that seek and show are separate methods, in this case.
    // if the layout widget supported show with offset we could skip it.
    const prevLayer = this.currentLayer;
    if (prevLayer) {
      prevLayer.el.style.zIndex = '1000';
      if (prevLayer === layer) {
        if (this.pendingLayer && this.pendingLayer !== layer) {
          this.clearPendingLayer(this.pendingLayer);
        }
        return of('layer:show:end');
      }
    }

    this.releasePrepared(layer);
    layer.el.style.zIndex = '0';
    layer.el.style.visibility = 'hidden';
    this.setPendingLayer(layer);
    this.el.appendChild(layer.el);

    return layer.show(offset).pipe(
      tap(() => {
        if (this.pendingLayer !== layer && this.currentLayer !== layer) {
          return;
        }

        layer.el.style.visibility = 'visible';
        this.swap(prevLayer, layer);
      })
    );
  }

  private swap(previous: Layer | undefined, layer: Layer) {
    if (previous && previous !== layer) {
      this.removeLayer(previous);
    }
    this.currentLayer = layer;
    if (this.pendingLayer === layer) {
      delete this.pendingLayer;
    }
    this.flushPrepare();
  }

  private load(
    layer: Layer,
    offset: number,
    onPhase?: (phase: PlaybackPhase, expectedMs?: number) => void,
    retry = false
  ) {
    onPhase?.('seeking');
    return layer.seek(offset).pipe(
      switchMap(() => {
        onPhase?.('showing');
        // We need to append BEFORE we show, so that Autofittext works properly.
        this.setPendingLayer(layer);
        this.el.appendChild(layer.el);
        return layer.show(offset, retry);
      })
    );
  }

  /**
   * Makes the shown `layer` the current one, with the requested transition
   * from the visible layer. Emits when the transition has ended.
   */
  private reveal(
    layer: Layer,
    offset: number,
    onPhase: ((phase: PlaybackPhase, expectedMs?: number) => void) | undefined,
    { transition, elapsed }: RendererPlayOptions
  ): Observable<string> {
    const previous = this.currentLayer;
    const active = this.activeTransition;
    if (active && active.incoming === layer) {
      // Playback restarted while this layer was transitioning in.
      onPhase?.('transitioning', active.remaining());
      return active.done$.pipe(tap(() => onPhase?.('playing')));
    }
    if (this.pendingLayer !== layer && previous !== layer) {
      // Another layer replaced this one while it was loading.
      onPhase?.('playing');
      return of('play:transition:end');
    }
    if (previous && previous !== layer && transition) {
      const at = Math.max(0, elapsed ? elapsed() : offset);
      const remaining = transition.duration - at;
      if (remaining >= MIN_TRANSITION_MS) {
        onPhase?.('transitioning', remaining);
        return this.startTransition(previous, layer, transition, at).pipe(
          tap(() => onPhase?.('playing'))
        );
      }
      // The layer got ready too late to transition into it.
      this.transitionStats.cut++;
    }
    onPhase?.('playing');
    this.cut(previous, layer);
    return of('play:transition:end');
  }

  /**
   * Like `swap`, but keeps `previous` on top until `layer` has painted
   * underneath it, so that slow players don't show an empty frame between
   * them. The letterbox of `previous` is painted with the backdrop meanwhile,
   * so `layer` doesn't show through it.
   */
  private cut(previous: Layer | undefined, layer: Layer) {
    if (!previous || previous === layer || !previous.el.parentElement) {
      this.swap(previous, layer);
      return;
    }
    this.currentLayer = layer;
    if (this.pendingLayer === layer) {
      delete this.pendingLayer;
    }
    const held: HeldLayer = {
      layer: previous,
      background: previous.el.style.backgroundColor,
      started: Date.now(),
      cancel: () => {},
    };
    const backdrop = findBackdrop(previous.el.parentElement);
    if (backdrop) previous.el.style.backgroundColor = backdrop;
    previous.el.style.zIndex = '1000';
    layer.el.style.zIndex = '0';
    this.held = held;
    held.cancel = whenPainted(layer.el, () => {
      if (this.held !== held) return;
      this.transitionStats.lastHold = Date.now() - held.started;
      this.releaseHeld();
    });
  }

  /** Removes the layer kept on top after a cut. */
  private releaseHeld() {
    const held = this.held;
    if (!held) return;
    delete this.held;
    held.cancel();
    held.layer.el.style.backgroundColor = held.background;
    if (
      held.layer !== this.currentLayer &&
      held.layer !== this.pendingLayer &&
      held.layer !== this.prepared?.layer
    ) {
      this.removeLayer(held.layer);
    }
    this.flushPrepare();
  }

  private startTransition(
    outgoing: Layer,
    incoming: Layer,
    transition: Transition,
    at: number
  ): Observable<string> {
    const started = Date.now() - at;
    const active: ActiveTransition = {
      transition,
      outgoing,
      incoming,
      started,
      done$: new ReplaySubject<string>(1),
      remaining: () =>
        Math.max(0, transition.duration - (Date.now() - started)),
    };
    this.activeTransition = active;
    this.currentLayer = incoming;
    if (this.pendingLayer === incoming) {
      delete this.pendingLayer;
    }
    this.transitionStats.run++;

    // Animations may be throttled (e.g. a hidden page), so a transition
    // that runs late is finished, as playback waits for it.
    active.deadline = setTimeout(
      () => this.finishTransition(true, active),
      transition.duration - at + TRANSITION_DEADLINE_GRACE_MS
    );
    try {
      transition.init(outgoing, incoming);
      const subscription = transition.run(at).subscribe({
        complete: () => this.finishTransition(false, active),
        error: () => this.finishTransition(false, active),
      });
      if (this.activeTransition === active) active.subscription = subscription;
      else subscription.unsubscribe();
    } catch (error) {
      console.error('Renderer: transition error', error);
      this.finishTransition(false, active);
    }
    return active.done$;
  }

  /**
   * Ends the running transition at once, e.g. when another layer must be
   * shown before it has ended, restoring the layer styles and removing the
   * outgoing layer.
   */
  private finishTransition(forced: boolean, active = this.activeTransition) {
    if (!active || this.activeTransition !== active) return;
    delete this.activeTransition;
    clearTimeout(active.deadline);
    active.subscription?.unsubscribe();
    active.transition.reset();
    if (forced) this.transitionStats.forced++;
    const { outgoing } = active;
    if (outgoing !== this.currentLayer && outgoing !== this.pendingLayer) {
      this.removeLayer(outgoing);
    }
    active.done$.next('play:transition:end');
    active.done$.complete();
    this.flushPrepare();
  }

  play(
    layer: Layer,
    timer$: Observable<number>,
    offset: number,
    volume: number,
    onPhase?: (phase: PlaybackPhase, expectedMs?: number) => void,
    retry = false,
    opts: RendererPlayOptions = {}
  ) {
    this.releaseHeld();
    if (this.activeTransition && this.activeTransition.incoming !== layer) {
      this.finishTransition(true);
    }
    if (this.queuedPrepare === layer) this.queuedPrepare = undefined;
    const prepared =
      !retry && offset === 0 && this.prepared?.layer === layer
        ? this.prepared
        : undefined;
    if (!prepared) this.releasePrepared(layer);

    layer.el.style.zIndex = '0';
    const prevLayer = this.currentLayer;
    if (prevLayer !== layer) layer.el.style.visibility = 'hidden';
    if (prevLayer) {
      prevLayer.el.style.zIndex = '1000';
    }

    let shown$: Observable<unknown>;
    if (prepared) {
      prepared.consumed = true;
      this.transitionStats.preloadsUsed++;
      onPhase?.('showing');
      shown$ = prepared.ready$.pipe(
        take(1),
        switchMap((ready) =>
          ready ? of(true) : this.load(layer, offset, onPhase, retry)
        )
      );
    } else {
      shown$ = this.load(layer, offset, onPhase, retry);
    }

    return shown$.pipe(
      switchMap(() => {
        this.releasePrepared(layer);
        layer.el.style.visibility = 'visible';
        return combineLatest([
          layer.play(timer$),
          this.reveal(layer, offset, onPhase, opts),
        ]);
      }),
      map(() => 'play:layer:end')
    );
  }

  seek(offset: number) {
    return this.currentLayer?.seek(offset);
  }

  resetStalledLayer(layer: Layer) {
    this.queuedPrepare = undefined;
    this.releaseHeld();
    this.finishTransition(false);
    const pending = this.pendingLayer;
    this.clearPendingLayer(pending);
    // Keep the last visible layer mounted until the retry is ready.
    if (layer !== this.currentLayer && layer !== pending) {
      this.removeLayer(layer);
    }
  }

  clear() {
    this.queuedPrepare = undefined;
    this.releaseHeld();
    this.finishTransition(false);

    const currentLayer = this.currentLayer;
    if (currentLayer) {
      this.removeLayer(currentLayer);
      delete this.currentLayer;
    }

    const pendingLayer = this.pendingLayer;
    if (pendingLayer && pendingLayer !== currentLayer) {
      this.clearPendingLayer(pendingLayer);
    }
    delete this.pendingLayer;
  }

  /**
   * Removes the visible layer, unless it is `keep`, leaving the area empty
   * until the next layer is shown.
   */
  blank(keep?: Layer) {
    const currentLayer = this.currentLayer;
    this.releaseHeld();
    if (!currentLayer || currentLayer === keep) {
      return;
    }
    this.finishTransition(false);
    this.removeLayer(currentLayer);
    delete this.currentLayer;
  }

  /** State of transitions and preloading, for the debug overlay. */
  getTransitionDebug(): RendererTransitionDebug {
    const active = this.activeTransition;
    const prepared = this.prepared;
    return {
      active: active && {
        name: active.incoming.name,
        elapsed: Math.min(
          active.transition.duration,
          Date.now() - active.started
        ),
        duration: active.transition.duration,
      },
      prepared: prepared && {
        name: prepared.layer.name,
        state: prepared.ready ? 'ready' : 'preparing',
        ms: prepared.ready ? (prepared.ms ?? 0) : Date.now() - prepared.started,
      },
      stats: { ...this.transitionStats },
    };
  }

  /**
   * Forgets a layer that was removed from the playlist: stops preparing it
   * and unmounts it. A visible or outgoing layer is left alone; the renderer
   * removes it once the next layer replaces it.
   */
  discard(layer: Layer) {
    if (this.queuedPrepare === layer) this.queuedPrepare = undefined;
    if (
      layer === this.currentLayer ||
      layer === this.held?.layer ||
      layer === this.activeTransition?.outgoing ||
      layer === this.activeTransition?.incoming
    ) {
      return;
    }
    if (this.prepared?.layer === layer || this.pendingLayer === layer) {
      this.clearPendingLayer(layer);
      this.flushPrepare();
    }
  }

  /** The layer being loaded hidden for the next slot, if any. */
  getPreparedLayer(): Layer | undefined {
    return this.prepared?.layer;
  }

  getCurrentLayer() {
    return this.currentLayer;
  }

  async clean() {
    // Note, what if we are playing when this is called?
    this.el.parentElement?.removeChild(this.el);
    this.clear();
    this.debugOverlay.remove();
    /*
    this.stop();
    if (this.currentLayer) {
      this.currentLayer.unload();
      delete this.currentLayer;
    }
    this.shown = false;
    */
  }
}

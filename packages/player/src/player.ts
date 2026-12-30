import EventEmitter from 'eventemitter3';
import { Observable, Subscription } from 'rxjs';
import { finalize, filter, share, tap, first, concatMap } from 'rxjs/operators';
import { Playlist } from './playlist';
import type { Layer } from './layer';
import { Renderer, Viewport } from './renderer';

const TIMER_RESOLUTION = 50;

function playable(durations: number[]): boolean {
  const total = durations.reduce((acc, duration) => acc + duration, 0);
  return Number.isFinite(total) && total > 0;
}

function timingChanged(previous: number[], current: number[]): boolean {
  if (!playable(current)) return false;
  if (previous.length !== current.length) return true;
  return current.some(
    (duration, index) => Math.abs(duration - previous[index]) >= 1
  );
}

export interface PlayerErrorReporter {
  report(input: {
    category: 'playback' | 'media-load' | 'runtime';
    error: unknown;
    code?: string;
    context?: { layerName?: string };
  }): void;
}

/**
 * Viewport
 *
 * Defines the visible area for the player.
 * It is possible to create playlists than can be shared with several players, but where each player
 * only shows a small area (defined by the viewport). This can be used for creating video walls for example.
 *
 */

export class Player extends EventEmitter {
  constructor(
    private playlist: Playlist,
    private renderer: Renderer,
    viewport?: Viewport,
    private errorReporter?: PlayerErrorReporter
  ) {
    super();

    if (viewport) {
      renderer.setViewport(viewport);
    }
  }
  timerSubscription?: Subscription;
  playing?: Subscription;
  private detach?: () => void;

  show() {}

  toggleDebug() {
    this.renderer.toggleDebug();
    this.playlist.toggleDebug();
  }

  play(
    opts: { loop?: boolean; synced?: boolean; baseline?: number } = {
      loop: false,
      synced: false,
    }
  ) {
    const timerIsActive = Boolean(
      this.timerSubscription && !this.timerSubscription.closed
    );
    const playIsActive = Boolean(this.playing && !this.playing.closed);

    // Ignore redundant play calls while already running in non-synced mode.
    // External callers may invoke play() repeatedly (e.g. UI/watchers), which
    // would otherwise stop/restart playback and truncate current segments.
    if (timerIsActive && playIsActive && !opts.synced) {
      return;
    }

    // Define the baseline time for the timer
    const baseline = opts.baseline || Date.now();

    this.stop();

    // Do we really need to seek here, since we also seek when doing "show"?
    const startTime = opts.synced ? baseline : this.playlist.time || 0;
    // The layer list is snapshotted when playback starts. Finite playback
    // also compares each layer's duration: offsets can shift even when the
    // total is unchanged.
    const refreshOffsets = !opts.synced;
    const layerDurations = refreshOffsets ? this.playlist.layerDurations() : [];
    const revision = this.playlist.revision;
    // Looping playback repeats the layers it started with until it restarts.
    const snapshot = this.playlist.layers?.slice();
    // Edits then take effect when the playlist completes a pass of the
    // snapshot, including passes that end with a skipped item.
    const tracksSnapshot =
      opts.loop === true &&
      refreshOffsets &&
      snapshot !== undefined &&
      snapshot.length > 0;
    const snapshotDuration = () =>
      snapshot!.reduce((acc, layer) => acc + layer.duration(), 0);
    let resumeAt = 0;
    let restartScheduled = false;
    let passEnded = false;
    if (tracksSnapshot) {
      // Stall recovery swaps the layer instance without editing the list.
      const onReplaced = (previous: Layer, replacement: Layer) => {
        const index = snapshot!.indexOf(previous);
        if (index !== -1) snapshot![index] = replacement;
      };
      this.playlist.on('layer:replaced', onReplaced);
      this.detach = () => this.playlist.off('layer:replaced', onReplaced);
    }
    // Restarts outside of the callback that is emitting.
    const restart = () => {
      setTimeout(() => {
        if (this.timerSubscription !== subscription) return;
        if (!opts.loop && this.playlist.time >= this.playlist.duration()) {
          this.stop();
          this.emit('completed');
          return;
        }
        this.stop();
        if (opts.loop) this.playlist.time = resumeAt;
        this.play({ ...opts, baseline: Date.now() });
      }, 0);
    };
    const timer$ = this.playlist.seek(startTime).pipe(
      first(),
      concatMap(([time]) => {
        let currTime = time;
        // Wrap at the current duration, so a duration measured during
        // playback moves the loop boundary instead of cutting items. Looping
        // playback wraps at the running snapshot, like the playlist clock,
        // so edited layers cannot move the clock back before it ends.
        return timer(
          baseline,
          time,
          TIMER_RESOLUTION,
          tracksSnapshot ? snapshotDuration : () => this.playlist.duration(),
          opts.loop === true
        ).pipe(
          tap((value) => {
            // Unsure why this is needed
            if (value < currTime) {
              this.emit('end');
            }
          }),
          filter((value) => {
            const wrapped = value < currTime;
            currTime = value;
            if (restartScheduled) return false;
            // A layer was added, removed or replaced: the playlist ends the
            // pass (see `endPass`); only when every item of the snapshot is
            // blocked does playback move on to the queued layers right away.
            if (
              tracksSnapshot &&
              (this.playlist.revision === revision ||
                this.playlist.waitingForPlayableItem !== true)
            ) {
              return true;
            }
            // Items without an explicit duration (e.g. videos) use a 10 s
            // fallback until their media has loaded. Finite playback
            // restarts to refresh its offsets when durations change. Looping
            // playback reads offsets and the loop length live, so it only
            // restarts at a loop boundary when layers were added, removed or
            // replaced: restarting re-seeks the layers, which would cut the
            // transition from the last item to the first.
            // Only read the durations when they matter, not on every tick.
            if (!refreshOffsets || (opts.loop && !wrapped && !tracksSnapshot)) {
              return true;
            }
            const current = this.playlist.layerDurations();
            const layersChanged =
              this.playlist.revision !== revision ||
              current.length !== layerDurations.length;
            if (
              opts.loop
                ? layersChanged && playable(current)
                : timingChanged(layerDurations, current) ||
                  (layersChanged && playable(current))
            ) {
              restartScheduled = true;
              resumeAt = tracksSnapshot
                ? this.resumeOffset(snapshot![snapshot!.length - 1], current)
                : 0;
              restart();
              return false;
            }
            return true;
          })
        );
      }),
      share()
    );

    this.emit('playback-state', 'starting');
    const subscription = (this.timerSubscription = timer$.subscribe({
      next: (time) => this.emit('time', time),
      error: (err) => {
        console.log('Timer error', err);
        this.emit('playback-state', 'failed');
        this.errorReporter?.report({ category: 'playback', error: err });
      },
    }));

    this.playing = this.playlist
      .play(this.renderer, timer$, {
        loop: opts?.loop,
        endPass: tracksSnapshot
          ? () => {
              if (restartScheduled || this.playlist.revision === revision) {
                return false;
              }
              const current = this.playlist.layerDurations();
              if (!playable(current)) return false;
              passEnded = restartScheduled = true;
              resumeAt = this.resumeOffset(
                snapshot![snapshot!.length - 1],
                current
              );
              return true;
            }
          : undefined,
      })
      .pipe(
        finalize(() => {
          this.timerSubscription?.unsubscribe();
        })
      )
      // Note for the future: for some reason, this subscribe call is a bit slow, between 10-40ms
      // on my machine. This is probably due to the fact that it is a cold observable, and the
      // first time it is subscribed to, it needs to be "hot" (i.e. start playing).
      // The amount of slowness seems to depend on the size of the playlist, and the complexity of the
      // playlist (i.e. how many layers, how many items in each layer, etc).
      .subscribe({
        error: (err) => {
          console.log('Playing error', err);
          this.emit('playback-state', 'failed');
          this.errorReporter?.report({ category: 'playback', error: err });
        },
        complete: () => {
          if (passEnded) {
            restart();
            return;
          }
          this.timerSubscription?.unsubscribe();
          this.emit('playback-state', 'stopped');
          this.emit('completed');
        },
      });
  }

  /** Playlist time of the layer after `last`, or 0 when it was the last. */
  private resumeOffset(last: Layer, durations: number[]): number {
    const index = this.playlist.layers.indexOf(last);
    const next = index >= 0 && index + 1 < durations.length ? index + 1 : 0;
    return durations.slice(0, next).reduce((acc, value) => acc + value, 0);
  }

  stop() {
    const wasPlaying = !!this.playing;
    this.detach?.();
    this.detach = void 0;
    this.timerSubscription?.unsubscribe();
    this.playing?.unsubscribe();

    this.timerSubscription = void 0;
    this.playing = void 0;
    if (wasPlaying) this.emit('playback-state', 'stopped');
  }

  clear() {
    this.stop();
    this.renderer.clear();
  }

  getCurrentLayer() {
    return this.renderer.getCurrentLayer();
  }
}

// Custom timer. Simpler than RxJS and more accurate.
// A dynamic period (e.g. a playlist whose item durations are measured during
// playback) wraps at the current period while keeping the time continuous.
export function timer(
  baseline: number,
  start: number,
  interval: number,
  period: number | (() => number),
  loop = true
) {
  return new Observable<number>((subscriber) => {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let position: number | undefined;
    let lastElapsed = 0;

    const currentPeriod = () => {
      const value = typeof period === 'function' ? period() : period;
      return loop && Number.isFinite(value) && value > 0 ? value : 0;
    };
    const normalize = (value: number, modulo: number) =>
      ((value % modulo) + modulo) % modulo;

    const updateTick = () => {
      const elapsed = Date.now() - baseline;
      const delta = elapsed - lastElapsed;
      lastElapsed = elapsed;
      const cycle = currentPeriod();
      let tick: number;
      if (position === undefined) {
        tick = start + elapsed;
        if (cycle) tick = normalize(tick, cycle);
      } else if (!cycle) {
        tick = position + delta;
      } else {
        tick = normalize(position + delta, cycle);
      }
      position = tick;

      subscriber.next(tick);
      if (subscriber.closed) return;
      timeout = setTimeout(updateTick, interval);
    };
    updateTick();

    return () => {
      if (timeout !== undefined) {
        clearTimeout(timeout);
      }
    };
  });
}

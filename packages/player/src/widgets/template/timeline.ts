import { gsap } from 'gsap';
import { untrack } from 'solid-js';

/**
 * This class represents a timeline.
 * It is very similar to GSAP's Timeline but includes some hooks that are useful
 * for Castmill widgets.
 */
export interface TimelineBasic {
  play(offset: number): void;
  seek(offset: number): void;
  pause(): void;
  duration(): number;
}

export interface PauseOptions {
  /**
   * Lets `coast` items keep playing. Used when playback reaches its end, so
   * decorative motion carries on while the content transitions out.
   */
  coast?: boolean;
}

export interface TimelineItem {
  // Start time in milliseconds.
  start: number;

  // Enable repeat for this child
  repeat?: boolean;

  // This duration overrides the duration of the child.
  duration?: number;

  // Decorative items (such as image motion) play along with the content but
  // never count towards the timeline's duration.
  decorative?: boolean;

  // Keeps playing when playback ends or wraps, until the next seek, play
  // or stop, instead of freezing (e.g. image motion during a transition).
  coast?: boolean;

  // The child timeline.
  child: TimelineBasic;
}

export class Timeline implements TimelineBasic {
  time: number = 0;

  items: TimelineItem[] = [];

  playing: Set<TimelineItem> = new Set();
  // `coast` items still running after playback ended or wrapped.
  private coasting: Set<TimelineItem> = new Set();
  nextEndTick: number = 0;

  intervalTimer: ReturnType<typeof setInterval> | undefined;

  // The playback position while playing (set by `play`).
  private clock?: () => number;

  // Seeked or played at least once, so items added later must catch up.
  private positioned = false;

  private opts: { loop?: boolean; duration?: number };

  private playbackDurationProvider?: () => number;

  // A repeating background must not prevent foreground content wrapping.
  private hasRepeat: boolean = false;

  constructor(
    public name: string,
    opts: { loop?: boolean; duration?: number } = {}
  ) {
    // Copy opts to prevent side effects.
    this.opts = {
      ...opts,
    };
  }

  setLoop(loop: boolean) {
    this.opts.loop = loop;
  }

  setDuration(duration: number) {
    this.opts.duration = duration;
  }

  setPlaybackDurationProvider(provider: () => number) {
    this.playbackDurationProvider = provider;
  }

  /**
   * The duration set explicitly (e.g. a widget's fixed display duration),
   * or 0 when the duration comes from the items.
   */
  fixedDuration(): number {
    return this.opts.duration || 0;
  }

  play(offset: number = 0) {
    this.clearInterval();
    this.stopCoasting();

    const basetime = Date.now();
    this.time = offset;
    this.positioned = true;
    let prevPosition = 0;

    // If duration is 0 (e.g., empty timeline or items not yet added),
    // still proceed - items may be added dynamically (like LayoutContainers)

    const clock = (time = Date.now() - basetime + offset) => {
      const currentDuration = this.cycleDuration();
      // Use time directly if duration is 0 or if we have repeat items
      // (repeat items don't use modulo, they just keep playing)
      return this.hasRepeat || currentDuration === 0
        ? time
        : time % currentDuration;
    };

    const tick = () => {
      try {
        // Recalculate duration each tick since items may be added dynamically
        const currentDuration = this.cycleDuration();

        let time = Date.now() - basetime + offset;
        if (currentDuration > 0 && time >= currentDuration && !this.opts.loop) {
          this.pause({ coast: true });
          return;
        }

        const position = (this.time = clock(time));

        // Check if we have looped around.
        if (position < prevPosition) {
          this.nextEndTick = 0;
          // When looping, we need to reset all items so they can be replayed
          this.playing.forEach((item) => {
            if (item.coast) {
              // Carries on instead of jumping back to its start.
              this.coastItem(item);
            } else if (!item.repeat) {
              // Non-repeat items get paused and moved back to items list
              this.pauseItem(item);
            } else {
              // Repeat items need to be restarted from the looped position
              // Calculate the offset for the repeat item
              const duration = item.duration || this.childDuration(item);
              const effectivePosition = position - item.start;
              const childOffset =
                duration > 0 ? effectivePosition % duration : 0;

              // For GSAP timelines with infinite repeat (-1), don't restart - let them continue
              // They handle their own looping internally
              if (item.child instanceof gsap.core.Timeline) {
                const gsapTimeline = item.child as gsap.core.Timeline;
                if (gsapTimeline.repeat() === -1) {
                  // Infinite repeat - just let it continue, don't restart
                  return;
                }
                // Finite or no repeat - seek to position then play
                // Using seek + play instead of restart + seek to avoid race condition
                gsapTimeline.seek(childOffset / 1000);
                gsapTimeline.play();
              } else {
                item.child.seek(childOffset);
                item.child.play(childOffset);
              }
            }
          });
        }

        // Pause items that should no longer be playing and move them back to the items list.
        if (position >= this.nextEndTick) {
          let nextEndTick = Number.MAX_SAFE_INTEGER;
          this.playing.forEach((item) => {
            if (item.repeat) {
              return;
            }

            const end =
              item.start + (item.duration || this.childDuration(item));
            if (position < item.start || position >= end) {
              this.pauseItem(item);
            } else {
              nextEndTick = Math.min(nextEndTick, end);
            }
          });
          this.nextEndTick = nextEndTick;
        }

        prevPosition = position;
        this.playItemsFrom(position);
      } catch (e) {
        console.error(e);
      }
    };

    // Every 100 ms we will check if we need to stop or start any items.
    this.intervalTimer = setInterval(tick, 100);
    this.clock = clock;
    tick();
  }

  private playItemsFrom(position: number) {
    // Coasting items play again once they have run out.
    this.coasting.forEach((item) => {
      if (!isActive(item)) this.stopCoasting(item);
    });

    const itemsToPlay = this.items.filter((item) => {
      if (this.coasting.has(item)) return false;
      if (item.repeat) {
        return item.start <= position;
      } else {
        const duration = item.duration || this.childDuration(item);
        const end = item.start + duration;
        // For items with duration 0, consider them always playable once their start time is reached
        // This handles cases like LayoutContainer where duration is dynamic/unknown
        if (duration === 0) {
          return item.start <= position;
        }
        return item.start <= position && end > position;
      }
    });

    // Play all items that are within the current position.
    itemsToPlay.forEach((item) => {
      const duration = item.duration || this.childDuration(item);
      let effectivePosition = position - item.start;

      this.items.splice(this.items.indexOf(item), 1);
      this.playing.add(item);

      // Only update nextEndTick if duration > 0
      if (duration > 0) {
        this.nextEndTick = Math.min(this.nextEndTick, item.start + duration);
      }

      // The offset to pass to the child (GSAP timelines take seconds).
      const childOffset =
        item.child instanceof gsap.core.Timeline
          ? effectivePosition / 1000
          : this.childOffset(item, effectivePosition);

      // For GSAP timelines with infinite repeat that are already playing,
      // don't restart them - let them continue seamlessly
      if (item.child instanceof gsap.core.Timeline) {
        const gsapTimeline = item.child as gsap.core.Timeline;
        if (gsapTimeline.repeat() === -1 && gsapTimeline.isActive()) {
          // Already playing with infinite repeat - just continue
          return;
        }
        // Seek to the correct position first, then play
        // This avoids the restart() + seek() race condition where the animation
        // might render a frame at position 0 before seeking to the correct offset
        gsapTimeline.seek(childOffset);
        gsapTimeline.play();
      } else {
        item.child.play(childOffset);
      }
    });
  }

  private pauseItem(item: TimelineItem, force = false) {
    // For GSAP timelines with infinite repeat that are actively playing,
    // don't pause them during normal playback - they should continue seamlessly.
    // But if force is true (explicit pause()), always pause.
    if (!force && item.child instanceof gsap.core.Timeline) {
      const gsapTimeline = item.child as gsap.core.Timeline;
      if (gsapTimeline.repeat() === -1 && gsapTimeline.isActive()) {
        // Don't pause infinite repeat timelines and keep them in playing set.
        // Don't move to items list - they should just keep running.
        return;
      }
    }
    item.child.pause();
    this.playing.delete(item);
    this.items.push(item);
    this.items.sort((a, b) => a.start - b.start);
  }

  seek(offset: number) {
    this.stopCoasting();
    // If there are still playing items, pause them first
    // This can happen when seek is called during cleanup/restart scenarios
    if (this.playing.size !== 0) {
      this.pause();
    }
    this.time = offset;
    this.positioned = true;

    this.items.forEach((item) => this.seekItem(item, offset));
  }

  private seekItem(item: TimelineItem, offset: number) {
    // Skip infinite-repeat GSAP timelines that are actively playing
    // They handle their own looping and shouldn't be seeked externally
    if (item.child instanceof gsap.core.Timeline) {
      const gsapTimeline = item.child as gsap.core.Timeline;
      if (gsapTimeline.repeat() === -1 && gsapTimeline.isActive()) {
        return;
      }
    }

    const relativeOffset = offset - item.start;
    if (offset < item.start) {
      return;
    }

    const targetOffset = this.childOffset(item, relativeOffset);

    if (item.child instanceof gsap.core.Timeline) {
      const seconds = targetOffset / 1000;
      item.child.seek(seconds);
      // GSAP skips rendering when the playhead does not move, so a fresh
      // timeline seeked to 0 would never apply its zero-duration `set`
      // steps (e.g. pages hidden until their turn) and a paused preview
      // would show every page at once. Force the frame at that time.
      item.child.render(seconds, true, true);
    } else {
      item.child.seek(targetOffset);
    }
  }

  /**
   * The position within `item` at `relativeOffset` from its start, for its
   * seek or play.
   */
  private childOffset(item: TimelineItem, relativeOffset: number) {
    const duration = item.duration || this.childDuration(item);
    if (item.repeat && duration > 0) {
      // A repeating item (e.g. a layout zone) may be in a later cycle.
      return relativeOffset % duration;
    }
    if (!duration && item.child instanceof Timeline) {
      // A nested timeline without a known end (e.g. a layout whose zones
      // repeat) keeps the offset, so its own children get their position.
      return relativeOffset;
    }
    return Math.min(Math.max(relativeOffset, 0), duration);
  }

  private childDuration(item: TimelineItem) {
    const duration = item.child.duration();
    return item.child instanceof gsap.core.Timeline
      ? duration * 1000
      : duration;
  }

  pause(opts: PauseOptions = {}) {
    this.clearInterval();
    this.nextEndTick = 0;
    if (!opts.coast) this.stopCoasting();
    this.playing.forEach((item) => {
      if (opts.coast && item.coast) {
        this.coastItem(item);
      } else {
        this.pauseItem(item, true); // Force pause all items, including infinite-repeat
      }
    });
    // A nested timeline started by its own component (e.g. a layout mounted
    // under a running parent) stays in `items` until the next tick.
    this.items.forEach((item) => {
      if (!this.coasting.has(item)) this.pauseRunningTimeline(item);
    });
  }

  private pauseRunningTimeline(item: TimelineItem) {
    if (item.child instanceof Timeline && item.child.isRunning()) {
      item.child.pause();
    }
  }

  // Moves a playing item back to the items list but lets it run.
  private coastItem(item: TimelineItem) {
    this.playing.delete(item);
    this.coasting.add(item);
    this.items.push(item);
    this.items.sort((a, b) => a.start - b.start);
  }

  private stopCoasting(item?: TimelineItem) {
    const items = item ? [item] : [...this.coasting];
    items.forEach((coasting) => {
      if (this.coasting.delete(coasting)) coasting.child.pause();
    });
  }

  add(item: TimelineItem) {
    if (item.repeat && !item.decorative) {
      this.hasRepeat = true;
    }
    this.items.push(item);
    this.items.sort((a, b) => a.start - b.start);

    // Children mounted later (e.g. a `when` branch or a layout swapped on
    // resize) catch up with the current time. While paused, any child shows
    // its frame there through its own seek (a video seeks without playing),
    // since nothing else would position it. While playing, the next tick
    // plays them from that position; animations also get that frame now.
    // Untracked: a child added from an effect must not make that effect
    // depend on the signals its seek reads, or it would remount the child.
    if (!this.positioned) return;
    const clock = this.clock;
    if (!clock) {
      const seek = item.child.seek;
      untrack(() => this.seekItem(item, this.time));
      // A child that wraps its seek right after registering (e.g. a layout
      // container) gets the catch-up again through its wrapper.
      Promise.resolve().then(() => {
        if (
          item.child.seek !== seek &&
          this.positioned &&
          !this.clock &&
          this.items.indexOf(item) >= 0
        ) {
          untrack(() => this.seekItem(item, this.time));
        }
      });
    } else if (item.child instanceof gsap.core.Timeline) {
      untrack(() => this.seekItem(item, clock()));
    }
  }

  /**
   * Forgets the playback position, e.g. when the widget is unloaded: what
   * mounts next waits for its own seek or play instead of showing the
   * frame where the previous show ended.
   */
  reset() {
    this.positioned = false;
  }

  remove(item: TimelineItem) {
    const index = this.items.findIndex((_item) => _item === item);
    if (index >= 0) {
      this.items.splice(index, 1);
    }

    if (this.playing.delete(item) || this.coasting.delete(item)) {
      item.child.pause();
    } else {
      this.pauseRunningTimeline(item);
    }

    this.nextEndTick = 0;
    this.hasRepeat =
      this.items.some((item) => item.repeat && !item.decorative) ||
      [...this.playing].some((item) => item.repeat && !item.decorative);
  }

  isPlaying(item: TimelineItem) {
    return this.playing.has(item);
  }

  /**
   * Check if this timeline is currently running (has an active interval timer).
   */
  isRunning() {
    return !!this.intervalTimer;
  }

  wrapsTime() {
    return !!this.opts.loop && !this.hasRepeat;
  }

  duration() {
    // Return static duration if explicitly set
    if (this.opts.duration) {
      return this.opts.duration;
    }

    return this.itemsEnd(false);
  }

  /**
   * The length of one playthrough: the duration, or the end of the
   * decorative items when there is no content to time it.
   */
  private cycleDuration() {
    return (
      this.playbackDurationProvider?.() ||
      this.duration() ||
      this.itemsEnd(true)
    );
  }

  private itemsEnd(includeDecorative: boolean) {
    // Calculate duration from all items.
    // For repeat items, use their explicit duration if set (one loop cycle).
    // This gives us the total duration for one complete playthrough.
    const end = (acc: number, item: TimelineItem) => {
      if (item.decorative && !includeDecorative) {
        return acc;
      }
      // For repeat items, only count them if they have an explicit duration
      // (representing one loop cycle). Repeat items without duration play indefinitely.
      if (item.repeat) {
        if (item.duration) {
          return Math.max(acc, item.start + item.duration);
        }
        return acc; // Skip repeat items without explicit duration
      }
      return Math.max(
        acc,
        item.start + (item.duration || this.childDuration(item))
      );
    };

    return Math.max(
      this.items.reduce(end, 0),
      [...this.playing].reduce(end, 0)
    );
  }

  private clearInterval() {
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = undefined;
      this.clock = undefined;
    }
  }
}

const isActive = (item: TimelineItem) =>
  item.child instanceof gsap.core.Timeline && item.child.isActive();

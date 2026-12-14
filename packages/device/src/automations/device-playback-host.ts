import type {
  JsonPlaylist,
  Layer,
  Player,
  PlayerGlobals,
  Playlist,
  PlaylistItemStart,
} from '@castmill/player';
import type { AbortSignalLike, PlaybackHost } from './types';

/** Maximum number of plays expanded into one interruption layer. */
const MAX_PLAYS = 100;

export interface DevicePlaybackDeps {
  player(): Player | undefined;
  queue(): Playlist | undefined;
  /** Fetches a playlist (cached for offline use) and caches its media. */
  loadPlaylist(playlistId: number | string): Promise<JsonPlaylist | void>;
  createLayer(json: JsonPlaylist, globals: PlayerGlobals): Promise<Layer>;
  playerGlobals(): PlayerGlobals;
  /** Stops the player and empties the content queue. */
  clearPlayback(): void;
  /**
   * Queues a playlist of normal programming, scheduled by `channel`, and
   * starts playback.
   */
  enqueueProgramming(
    json: JsonPlaylist,
    channel?: string
  ): Promise<void | boolean>;
  /** Notifies the shell before newly queued interruption content starts playing. */
  onContentQueued?(): void;
  /** Wakes the programming loop so it schedules content immediately. */
  wake(): void;
  /** Rewinds the scheduler for normal playlists discarded after the current one. */
  rewindProgramming?(pendingPlaylists: number): void;
}

interface ItemPosition {
  json: JsonPlaylist;
  /** The channel that scheduled the playlist, if any. */
  channel?: string;
  index: number;
  count: number;
}

export function rotateItems(json: JsonPlaylist, start: number): JsonPlaylist {
  const items = json.items || [];
  const index = items.length ? start % items.length : 0;
  return {
    ...json,
    items: items.slice(index).concat(items.slice(0, index)),
  };
}

export function repeatItems(json: JsonPlaylist, plays: number): JsonPlaylist {
  const items = json.items || [];
  let repeated: JsonPlaylist['items'] = [];
  const count = Math.max(1, Math.min(MAX_PLAYS, Math.floor(plays) || 1));
  for (let i = 0; i < count; i++) repeated = repeated.concat(items);
  return { ...json, items: repeated };
}

/**
 * Runs automation interruptions on the device's single player and resumes
 * normal programming afterwards with the item after the interrupted one
 * (playlist rotation; the interrupted item is not resumed with a seek).
 */
export class DevicePlaybackHost implements PlaybackHost {
  private interruptionActive = false;
  private resume?: { json: JsonPlaylist; channel?: string; nextIndex: number };
  private current?: ItemPosition;
  private boundaryResume?: ItemPosition;
  private boundaryListeners: Array<(atBoundary?: boolean) => void> = [];

  constructor(private readonly deps: DevicePlaybackDeps) {}

  /** True while automations own playback; programming must not queue. */
  get interrupted(): boolean {
    return this.interruptionActive;
  }

  /**
   * Player globals for a playlist of normal programming, reporting its item
   * boundaries so interruptions can wait for them and resume after them
   * (still labeled with the `channel` that scheduled it).
   */
  programmingGlobals(json: JsonPlaylist, channel?: string): PlayerGlobals {
    return {
      ...this.deps.playerGlobals(),
      onItemStart: (info: PlaylistItemStart) => {
        if (this.interruptionActive) return;
        if (String(info.playlistId) !== String(json.id)) return;
        this.current = {
          json,
          channel,
          index: info.index,
          count: info.count,
        };
        const listeners = this.boundaryListeners;
        this.boundaryListeners = [];
        listeners.forEach((listener) => listener(true));
      },
    };
  }

  /**
   * Programming changed (e.g. a channel or playlist update) during an
   * interruption: resume with fresh programming instead of the saved one.
   */
  invalidateResume() {
    this.resume = undefined;
    this.current = undefined;
    this.boundaryResume = undefined;
  }

  async preparePlaylist(playlistId: number | string): Promise<JsonPlaylist> {
    const json = await this.deps.loadPlaylist(playlistId);
    if (!json) throw new Error(`Playlist ${playlistId} is not available`);
    return json;
  }

  waitForItemBoundary(
    timeoutMs: number,
    signal: AbortSignalLike
  ): Promise<boolean> {
    const queue = this.deps.queue();
    if (this.interruptionActive || !queue || queue.length === 0) {
      return Promise.resolve(false);
    }
    this.boundaryResume = undefined;
    return new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (atBoundary = false) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const index = this.boundaryListeners.indexOf(finish);
        if (index !== -1) this.boundaryListeners.splice(index, 1);
        if (atBoundary) this.boundaryResume = this.current;
        resolve(atBoundary);
      };
      const timer = setTimeout(finish, Math.max(0, timeoutMs));
      this.boundaryListeners.push(finish);
      signal.onAbort(() => finish());
    });
  }

  async playInterruption(
    playlist: unknown,
    plays: number,
    signal: AbortSignalLike,
    resumeAtCurrent = false
  ): Promise<void> {
    const json = playlist as JsonPlaylist;
    const player = this.deps.player();
    const queue = this.deps.queue();
    if (!player || !queue || !json || !(json.items || []).length) return;

    const looping = plays === Infinity;
    const layer = await this.deps.createLayer(
      looping ? json : repeatItems(json, plays),
      this.deps.playerGlobals()
    );
    if (signal.aborted) {
      layer.unload?.();
      return;
    }

    if (!this.interruptionActive) {
      this.deps.rewindProgramming?.(Math.max(0, queue.length - 1));
      this.interruptionActive = true;
      const current = resumeAtCurrent ? this.boundaryResume : this.current;
      this.resume = current
        ? {
            json: current.json,
            channel: current.channel,
            nextIndex: resumeAtCurrent
              ? current.index
              : (current.index + 1) % current.count,
          }
        : undefined;
    }
    this.boundaryResume = undefined;

    this.deps.clearPlayback();
    queue.add(layer);
    this.deps.onContentQueued?.();
    queue.time = 0;

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        player.off('completed', onCompleted);
        resolve();
      };
      const onCompleted = () => {
        if (!looping) finish();
      };
      player.on('completed', onCompleted);
      signal.onAbort(finish);
      player.play({ loop: looping });
    });
  }

  resumeProgramming(): void {
    if (!this.interruptionActive) {
      this.boundaryResume = undefined;
      return;
    }
    const resume = this.resume;
    this.interruptionActive = false;
    this.resume = undefined;
    this.current = undefined;
    this.deps.clearPlayback();
    if (resume && (resume.json.items || []).length) {
      void this.deps
        .enqueueProgramming(
          rotateItems(resume.json, resume.nextIndex),
          resume.channel
        )
        .catch(() => this.deps.wake());
    } else {
      this.deps.wake();
    }
  }

  /** Stops interruptions without resuming (e.g. before a reload). */
  dispose() {
    if (this.interruptionActive) this.deps.clearPlayback();
    this.interruptionActive = false;
    this.resume = undefined;
    this.boundaryResume = undefined;
    const listeners = this.boundaryListeners;
    this.boundaryListeners = [];
    listeners.forEach((listener) => listener(false));
  }
}

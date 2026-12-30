import { afterEach, describe, expect, it, vi } from 'vitest';
import { ResourceManager, type StorageIntegration } from '@castmill/cache';
import { Layer, Player } from '@castmill/player';
import type { Machine } from '../interfaces/machine';
import { Device } from './device';
import { AbortFlag } from '../automations/types';

type Internals = {
  resourceManager?: unknown;
  contentQueue?: unknown;
  player?: unknown;
  enqueueProgramming(
    json: unknown,
    generation?: number,
    channel?: string
  ): Promise<boolean>;
  isOnlyQueuedContent(json: unknown): boolean;
  clearPlayback(): void;
};

describe('Device programming queue', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('immediately reloads updated image options and duration on notification', async () => {
    vi.useFakeTimers();
    const device = new Device(
      {
        setTimers: vi.fn(),
        getSetting: vi.fn().mockResolvedValue(null),
      } as unknown as Machine,
      {} as StorageIntegration
    );
    const internals = device as any;
    const listeners: Record<string, (message: any) => void> = {};
    internals.initListeners({
      on: (event: string, handler: (message: any) => void) => {
        listeners[event] = handler;
        return 1;
      },
    });
    vi.spyOn(device, 'getCredentials').mockResolvedValue({
      device: { id: 'dev-1', token: 'test', name: 'Test' },
    } as never);
    vi.spyOn(internals.errorReporter, 'init').mockResolvedValue(undefined);
    vi.spyOn(internals.orientationManager, 'ready').mockResolvedValue(
      undefined
    );
    vi.spyOn(internals.orientationManager, 'attach').mockImplementation(
      (element: HTMLElement) => element
    );
    vi.spyOn(internals, 'fetchChannels').mockResolvedValue([
      {
        attrs: { name: 'Channel' },
        getPlaylistAt: () => ({ playlist: 12 }),
      },
    ]);
    vi.spyOn(internals, 'startIdleEffect').mockImplementation(() => {});
    vi.spyOn(internals, 'startAutomations').mockImplementation(() => {});
    vi.spyOn(internals, 'cachePlaylistMedias').mockResolvedValue(undefined);
    vi.spyOn(ResourceManager.prototype, 'init').mockResolvedValue(undefined);
    vi.spyOn(Player.prototype, 'play').mockImplementation(() => {});
    vi.spyOn(Player.prototype, 'clear').mockImplementation(() => {});
    const fromPlaylist = vi
      .spyOn(Layer, 'fromPlaylist')
      .mockImplementation(async () => ({ unload: vi.fn() }) as never);
    let server = {
      id: 12,
      name: 'Images',
      items: [
        { id: 1, duration: 5000, config: { options: { autozoom: false } } },
      ],
    };
    let cached = server;
    const getData = vi
      .spyOn(ResourceManager.prototype, 'getData')
      .mockImplementation(async (_url, freshness) => {
        if (freshness === 0) cached = server;
        return cached;
      });
    const flush = async () => {
      for (let i = 0; i < 30; i++) await Promise.resolve();
    };
    const running = device.start(document.createElement('div'));
    try {
      await flush();
      expect(fromPlaylist).toHaveBeenCalledTimes(1);
      server = {
        ...server,
        items: [
          { id: 1, duration: 5000, config: { options: { autozoom: true } } },
        ],
      };
      listeners.playlist_updated({ playlist_id: 12 });
      await flush();
      expect(fromPlaylist).toHaveBeenCalledTimes(2);
      expect(fromPlaylist.mock.calls[1][0]).toEqual(server);

      server = {
        ...server,
        items: [
          { id: 1, duration: 8000, config: { options: { autozoom: true } } },
        ],
      };
      listeners.playlist_updated({ playlist_id: 12 });
      await flush();
      expect(fromPlaylist).toHaveBeenCalledTimes(3);
      expect(fromPlaylist.mock.calls[2][0]).toEqual(server);
      expect(getData).toHaveBeenLastCalledWith(
        '/devices/dev-1/playlists/12',
        0
      );
    } finally {
      internals.closing = true;
      internals.wakeProgramming?.();
      await running;
      vi.useRealTimers();
    }
  });

  it('keeps looping a single queued playlist until its content changes', async () => {
    const device = new Device({} as Machine, {} as StorageIntegration);
    const internals = device as unknown as Internals;
    const layers: unknown[] = [];
    internals.resourceManager = {};
    internals.player = { play: vi.fn(), clear: vi.fn() };
    internals.contentQueue = {
      layers,
      get length() {
        return layers.length;
      },
      add: (layer: unknown) => layers.push(layer),
      remove: (layer: unknown) => layers.splice(layers.indexOf(layer), 1),
      time: 0,
    };
    vi.spyOn(Layer, 'fromPlaylist').mockImplementation(
      async () => ({ on: vi.fn(), off: vi.fn(), unload: vi.fn() }) as never
    );

    const playlist = { id: 12, items: [{ id: 1, duration: 5000 }] };
    expect(internals.isOnlyQueuedContent(playlist)).toBe(false);
    await internals.enqueueProgramming(playlist);
    expect(internals.isOnlyQueuedContent({ ...playlist })).toBe(true);
    // Changed content (e.g. an update missed while offline) is queued again.
    expect(
      internals.isOnlyQueuedContent({
        ...playlist,
        items: [{ id: 1, duration: 8000 }],
      })
    ).toBe(false);
    expect(internals.isOnlyQueuedContent({ id: 13, items: [] })).toBe(false);

    await internals.enqueueProgramming({ id: 13, items: [] });
    expect(internals.isOnlyQueuedContent(playlist)).toBe(false);

    internals.clearPlayback();
    expect(internals.isOnlyQueuedContent(playlist)).toBe(false);
  });

  it('labels queued programming with its channel without keeping a per-playlist map', async () => {
    const device = new Device({} as Machine, {} as StorageIntegration);
    const internals = device as unknown as Internals & {
      playlistChannels?: Map<string, string>;
    };
    // A layer per playlist id, as in a channel rotating through playlists.
    const layers: unknown[] = [];
    internals.resourceManager = {};
    internals.player = { play: vi.fn(), clear: vi.fn() };
    internals.contentQueue = {
      layers,
      get length() {
        return layers.length;
      },
      add: (layer: unknown) => layers.push(layer),
      remove: (layer: unknown) => layers.splice(layers.indexOf(layer), 1),
      time: 0,
    };
    vi.spyOn(Layer, 'fromPlaylist').mockImplementation(
      async () => ({ on: vi.fn(), off: vi.fn(), unload: vi.fn() }) as never
    );

    for (let id = 1; id <= 20; id++) {
      await internals.enqueueProgramming(
        { id, name: `Playlist ${id}`, items: [] },
        undefined,
        `Channel ${id}`
      );
      const sources = (device as any).playbackSources as WeakMap<
        object,
        unknown
      >;
      expect(sources.get(layers[layers.length - 1] as object)).toEqual({
        playlist: `Playlist ${id}`,
        channel: `Channel ${id}`,
      });
    }
    expect(internals.playlistChannels).toBeUndefined();
  });

  it('keeps the channel label when programming resumes after an automation', async () => {
    const device = new Device({} as Machine, {} as StorageIntegration);
    const internals = device as any;
    const layers: unknown[] = [];
    const listeners: Record<string, () => void> = {};
    internals.resourceManager = {};
    internals.player = {
      play: vi.fn(),
      clear: vi.fn(),
      on: (event: string, listener: () => void) => {
        listeners[event] = listener;
      },
      off: vi.fn(),
    };
    internals.contentQueue = {
      layers,
      get length() {
        return layers.length;
      },
      add: (layer: unknown) => layers.push(layer),
      remove: (layer: unknown) => layers.splice(layers.indexOf(layer), 1),
      time: 0,
    };
    vi.spyOn(internals, 'refreshAutomations').mockResolvedValue(undefined);
    const fromPlaylist = vi
      .spyOn(Layer, 'fromPlaylist')
      .mockImplementation(
        async () => ({ on: vi.fn(), off: vi.fn(), unload: vi.fn() }) as never
      );
    internals.startAutomations('dev-1', document.createElement('div'));
    try {
      const host = internals.automationPlayback;
      const playlist = {
        id: 12,
        name: 'Menu',
        items: [{ id: 1 }, { id: 2 }],
      };
      await internals.enqueueProgramming(playlist, undefined, 'Lobby');
      fromPlaylist.mock.calls[0][2]!.onItemStart!({
        playlistId: 12,
        index: 0,
        count: 2,
      });

      const done = host.playInterruption(
        { id: 5, name: 'Alert', items: [{ id: 9 }] },
        1,
        new AbortFlag()
      );
      await vi.waitFor(() => expect(listeners.completed).toBeDefined());
      listeners.completed();
      await done;
      host.resumeProgramming();

      await vi.waitFor(() => expect(layers).toHaveLength(1));
      expect(device.getPlaybackInfo()).toEqual({
        playlist: 'Menu',
        channel: 'Lobby',
      });
    } finally {
      internals.stopAutomations(true);
    }
  });

  it('prefetches optional backgrounds without waiting but still waits for a shared required file', async () => {
    const device = new Device({} as Machine, {} as StorageIntegration);
    const internals = device as unknown as Internals & {
      cachePlaylistMedias(json: unknown): Promise<void>;
    };
    const item = (uri: string, optional_playback: boolean) => ({
      widget: {
        options_schema: {
          clip: {
            type: 'ref',
            collection: 'medias|type:video',
            optional_playback,
          },
        },
      },
      config: {
        options: {
          clip: {
            files: optional_playback
              ? { poster: { uri }, default: { uri: 'original' } }
              : { poster: { uri } },
          },
        },
      },
    });
    let finish!: () => void;
    let finishOptional!: () => void;
    const cacheMedia = vi.fn(
      (url: string) =>
        new Promise<void>((resolve) => {
          if (url === 'shared') finish = resolve;
          if (url === 'missing') finishOptional = resolve;
        })
    );
    internals.resourceManager = { cacheMedia };
    let done = false;
    const queued = internals
      .cachePlaylistMedias({
        items: [
          item('missing', true),
          item('obsolete', true),
          item('shared', true),
          item('shared', false),
        ],
      })
      .then(() => (done = true));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(done).toBe(false);
    expect(cacheMedia.mock.calls).toEqual([['shared']]);
    finish();
    await queued;
    expect(cacheMedia.mock.calls).toEqual([['shared'], ['missing']]);
    internals.clearPlayback();
    await internals.cachePlaylistMedias({ items: [item('new', true)] });
    expect(cacheMedia).toHaveBeenCalledTimes(2);
    finishOptional();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(cacheMedia.mock.calls).toEqual([['shared'], ['missing'], ['new']]);
  });

  it('waits for both default and poster files of required media', async () => {
    const device = new Device({} as Machine, {} as StorageIntegration);
    const internals = device as any;
    let finishDefault!: () => void;
    const cacheMedia = vi.fn((url: string) =>
      url === 'original'
        ? new Promise<void>((resolve) => (finishDefault = resolve))
        : Promise.resolve()
    );
    internals.resourceManager = { cacheMedia };
    let done = false;
    const queued = internals
      .cachePlaylistMedias({
        items: [
          {
            widget: {
              options_schema: {
                clip: { type: 'ref', collection: 'medias|type:video' },
              },
            },
            config: {
              options: {
                clip: {
                  files: {
                    default: { uri: 'original' },
                    poster: { uri: 'poster' },
                  },
                },
              },
            },
          },
        ],
      })
      .then(() => (done = true));
    await Promise.resolve();
    expect(cacheMedia).toHaveBeenCalledWith('original');
    expect(cacheMedia).toHaveBeenCalledWith('poster');
    expect(done).toBe(false);
    finishDefault();
    await queued;
    expect(done).toBe(true);
  });

  it('waits a bounded time for widget template media before queueing', async () => {
    vi.useFakeTimers();
    try {
      const device = new Device({} as Machine, {} as StorageIntegration);
      const internals = device as unknown as {
        resourceManager?: unknown;
        baseUrl: string;
        cachePlaylistMedias(json: unknown): Promise<void>;
      };
      internals.baseUrl = 'https://server.test';
      const cacheMedia = vi.fn((url: string) =>
        // An unresponsive photo host never answers.
        url.includes('photos.test') ? new Promise(() => {}) : Promise.resolve()
      );
      internals.resourceManager = { cacheMedia };
      const widget = {
        name: 'carousel',
        fonts: [{ name: 'Demi', url: '/widget_assets/acme/demi.woff2' }],
        template: {
          type: 'image-carousel',
          opts: { images: ['https://photos.test/a.jpg'] },
        },
      };
      const playlist = { id: 1, items: [{ widget, config: {} }] };

      let done = false;
      void internals.cachePlaylistMedias(playlist).then(() => (done = true));
      await vi.advanceTimersByTimeAsync(9000);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1000);
      expect(done).toBe(true);

      // Relative widget fonts are cached from the server, at the URL the
      // player loads them from; the playlist itself is left as it is.
      expect(playlist.items[0].widget.fonts[0].url).toBe(
        '/widget_assets/acme/demi.woff2'
      );
      expect(cacheMedia).toHaveBeenCalledWith(
        'https://server.test/widget_assets/acme/demi.woff2'
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ResourceManager, type StorageIntegration } from '@castmill/cache';
import { Layer, Player } from '@castmill/player';
import type { Machine } from '../interfaces/machine';
import { Device } from './device';

type Internals = {
  resourceManager?: unknown;
  contentQueue?: unknown;
  player?: unknown;
  enqueueProgramming(json: unknown): Promise<boolean>;
  isOnlyQueuedContent(json: unknown): boolean;
  clearPlayback(): void;
};

describe('Device programming queue', () => {
  afterEach(() => vi.restoreAllMocks());

  it('immediately reloads updated image options and duration on notification', async () => {
    vi.useFakeTimers();
    const device = new Device(
      { setTimers: vi.fn() } as unknown as Machine,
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

  it('recognizes queued content with server-relative widget fonts', async () => {
    const device = new Device({} as Machine, {} as StorageIntegration);
    const internals = device as unknown as Internals & {
      baseUrl: string;
      resolvePlaylistFonts(json: unknown): void;
    };
    const layers: unknown[] = [];
    internals.baseUrl = 'https://server.test';
    internals.resourceManager = {};
    internals.player = { play: vi.fn(), clear: vi.fn() };
    internals.contentQueue = {
      layers,
      get length() {
        return layers.length;
      },
      add: (layer: unknown) => layers.push(layer),
      time: 0,
    };
    vi.spyOn(Layer, 'fromPlaylist').mockImplementation(
      async () => ({ on: vi.fn(), off: vi.fn(), unload: vi.fn() }) as never
    );
    const fetched = () => ({
      id: 12,
      items: [
        {
          widget: {
            fonts: [{ name: 'Demi', url: '/widget_assets/acme/demi.woff2' }],
          },
        },
      ],
    });

    const first = fetched();
    internals.resolvePlaylistFonts(first);
    await internals.enqueueProgramming(first);

    // The next fetch of the unchanged playlist is resolved the same way.
    const next = fetched();
    internals.resolvePlaylistFonts(next);
    expect(internals.isOnlyQueuedContent(next)).toBe(true);
  });

  it('waits a bounded time for widget template media before queueing', async () => {
    vi.useFakeTimers();
    try {
      const device = new Device({} as Machine, {} as StorageIntegration);
      const internals = device as unknown as {
        resourceManager?: unknown;
        baseUrl: string;
        resolvePlaylistFonts(json: unknown): void;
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
      internals.resolvePlaylistFonts(playlist);
      void internals.cachePlaylistMedias(playlist).then(() => (done = true));
      await vi.advanceTimersByTimeAsync(9000);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1000);
      expect(done).toBe(true);

      // Relative widget fonts are loaded and cached from the server.
      expect(playlist.items[0].widget.fonts[0].url).toBe(
        'https://server.test/widget_assets/acme/demi.woff2'
      );
      expect(cacheMedia).toHaveBeenCalledWith(
        'https://server.test/widget_assets/acme/demi.woff2'
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StorageIntegration } from '@castmill/cache';
import { Layer } from '@castmill/player';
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

      // Relative widget fonts are loaded and cached from the server.
      expect(widget.fonts[0].url).toBe(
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

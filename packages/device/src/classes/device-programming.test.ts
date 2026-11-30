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
});

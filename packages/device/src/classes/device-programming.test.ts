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
  isOnlyQueuedPlaylist(id: number | string): boolean;
  clearPlayback(): void;
};

describe('Device programming queue', () => {
  afterEach(() => vi.restoreAllMocks());

  it('keeps looping a single queued playlist instead of queueing a copy', async () => {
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

    expect(internals.isOnlyQueuedPlaylist(12)).toBe(false);
    await internals.enqueueProgramming({ id: 12, items: [] });
    // Calendar entries carry the playlist id as a string.
    expect(internals.isOnlyQueuedPlaylist('12')).toBe(true);
    expect(internals.isOnlyQueuedPlaylist('13')).toBe(false);

    await internals.enqueueProgramming({ id: 13, items: [] });
    expect(internals.isOnlyQueuedPlaylist('12')).toBe(false);

    internals.clearPlayback();
    expect(internals.isOnlyQueuedPlaylist('12')).toBe(false);
  });
});

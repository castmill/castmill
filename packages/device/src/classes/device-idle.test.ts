import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StorageIntegration } from '@castmill/cache';
import { Layer, Playlist } from '@castmill/player';
import { EventEmitter } from 'eventemitter3';
import { AbortFlag } from '../automations/types';
import type { Machine } from '../interfaces/machine';
import { Device } from './device';

describe('Device idle effect', () => {
  let device: any;
  let container: HTMLElement;
  const queue = { length: 0 };

  const effect = () =>
    container.querySelector('[data-castmill-idle]') as HTMLElement | null;
  const visible = () =>
    !!effect() && !effect()!.classList.contains('castmill-idle-hidden');

  beforeEach(() => {
    vi.useFakeTimers();
    device = new Device({} as Machine, {} as StorageIntegration);
    device.contentQueue = queue;
    queue.length = 0;
    container = document.createElement('div');
    container.appendChild(document.createElement('div'));
    device.startIdleEffect(container);
  });

  afterEach(() => {
    device.stopAutomations(true);
    device.stopIdleEffect();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('shows below the content while nothing is queued', () => {
    expect(container.firstChild).toBe(effect());
    expect(visible()).toBe(true);
    expect(effect()!.querySelector('img')).not.toBe(null);
  });

  it('hides as soon as content is queued', () => {
    queue.length = 1;
    device.updateIdleEffect();
    expect(visible()).toBe(false);
  });

  it('hides before an interruption starts without waiting for the poll', async () => {
    device.contentQueue = new Playlist('device', {} as never);
    const player = Object.assign(new EventEmitter(), {
      play: vi.fn(() => expect(visible()).toBe(false)),
      clear: vi.fn(),
    });
    device.player = player;
    vi.spyOn(device, 'refreshAutomations').mockResolvedValue(undefined);
    vi.spyOn(Layer, 'fromPlaylist').mockResolvedValue({
      unload: vi.fn(),
    } as unknown as Layer);
    device.startAutomations('device', container);

    expect(visible()).toBe(true);
    const signal = new AbortFlag();
    const done = device.automationPlayback.playInterruption(
      { id: 1, items: [{}] },
      1,
      signal
    );
    try {
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(player.play).toHaveBeenCalledTimes(1);
      expect(visible()).toBe(false);
    } finally {
      signal.abort();
      await done;
    }
  });

  it('waits a few seconds before showing again, to bridge gaps', () => {
    queue.length = 1;
    vi.advanceTimersByTime(1000);
    expect(visible()).toBe(false);

    queue.length = 0;
    vi.advanceTimersByTime(2000);
    expect(visible()).toBe(false);
    vi.advanceTimersByTime(1000);
    expect(visible()).toBe(true);
  });

  it('is removed when stopped', () => {
    device.stopIdleEffect();
    expect(effect()).toBe(null);
    vi.advanceTimersByTime(5000);
    expect(effect()).toBe(null);
  });
});

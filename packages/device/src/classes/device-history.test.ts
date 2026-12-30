import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Channel } from 'phoenix';
import type { StorageIntegration } from '@castmill/cache';
import type { Machine } from '../interfaces/machine';
import { Device } from './device';
import { DeviceHistory } from './device-history';
import {
  HistoryMetrics,
  PlaybackEvidence,
  PlatformRead,
} from './history-evidence';
import {
  HistoryQueue,
  MINUTE,
  SERIES,
  type Metrics,
  type HistoryRecord,
} from './history-queue';

const epoch = Date.UTC(2026, 0, 1);
const start = epoch / MINUTE;

function channel() {
  const requests: {
    records: HistoryRecord[];
    through?: number;
    reply: (event: string, data?: unknown) => void;
  }[] = [];
  const push = vi.fn((name, payload) => {
    expect(name).toBe('history');
    const handlers: Record<string, (data?: unknown) => void> = {};
    requests.push({
      ...payload,
      reply: (event, data) => handlers[event](data),
    });
    const result = {
      receive: (event: string, callback: (data?: unknown) => void) => {
        handlers[event] = callback;
        return result;
      },
    };
    return result;
  });
  return { requests, socket: { push } as unknown as Channel };
}

function joinWithHeartbeat(
  history: DeviceHistory,
  socket: Channel,
  response: Parameters<DeviceHistory['join']>[1]
) {
  history.join(socket, response);
  if (response.history_v1 && response.server_ms)
    history.checkClock(response.server_ms);
}

function anchorOffline(history: DeviceHistory) {
  joinWithHeartbeat(history, channel().socket, {
    history_v1: true,
    server_ms: Date.now(),
  });
  history.disconnect();
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers({ now: epoch });
  vi.spyOn(Math, 'random').mockReturnValue(0);
  vi.spyOn(performance, 'now').mockImplementation(() => Date.now() - epoch);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
});

describe('device history', () => {
  it.each(['timer-off boot', 'software timer'])(
    'records standby on %s only after the player actually enters it',
    async (cause) => {
      const now = new Date();
      const device = new Device(
        {
          getSetting: async (key: string) =>
            key === 'TIMERS'
              ? JSON.stringify({
                  on: [],
                  off: [
                    {
                      hours: now.getHours(),
                      minutes: now.getMinutes(),
                      weekDays: ['ALL'],
                    },
                  ],
                })
              : undefined,
          setSetting: async () => {},
        } as unknown as Machine,
        {} as StorageIntegration
      );
      device['startHistory']('one');
      anchorOffline(device['history']!);
      const identity = device['history']!.identity;
      expect(new HistoryQueue(identity).batch(start + 1)[0].activity).toBe('i');
      if (cause === 'timer-off boot') {
        vi.spyOn(
          device['timerManager'],
          'startTimerMonitoring'
        ).mockImplementation(() => {});
        device.startTimerMonitoring();
      } else {
        const stage = document.createElement('div');
        device['playerContainer'] = stage;
        await device['timerManager'].checkTimers(now);
        expect(stage.querySelector('[data-timer-off-overlay]')).not.toBeNull();
      }
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(
        new HistoryQueue(identity).batch(start + 2).map((r) => r.activity)
      ).toEqual(['t', 't']);
      await device.stop();
    }
  );

  it('collects offline, negotiates capability and retries unchanged after a lost ACK or recovery without rejoin', async () => {
    const { socket, requests } = channel();
    const read = vi.fn(async () => ({
      cpuUsagePercent: 0,
      uptimeSeconds: 300,
    }));
    const history = new DeviceHistory('one', new PlatformRead(read), () => 'p');
    history.join(socket, {});
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(requests).toHaveLength(0);
    expect(read).toHaveBeenCalledTimes(2);
    joinWithHeartbeat(history, socket, {
      history_v1: true,
      server_ms: Date.now(),
    });
    await vi.advanceTimersByTimeAsync(10);
    const first = requests[0].records;
    expect(first[0]).toMatchObject({
      at: epoch,
      start: true,
      boot: epoch - 300_000,
      activity: 'p',
    });
    expect(first).toContainEqual({
      at: epoch,
      minutes: 5,
      metrics: { cpu: [0, 1, 0, 0] },
    });
    requests[0].reply('timeout');
    await vi.advanceTimersByTimeAsync(2000);
    expect(requests[1].records).toEqual(first);
    history.disconnect();
    requests[1].reply('ok');
    history.recover(socket);
    await vi.advanceTimersByTimeAsync(10);
    expect(requests[2].records).toEqual(first);
    requests[2].reply('ok');
    await vi.advanceTimersByTimeAsync(1000);
    expect(requests[3]).toMatchObject({
      records: [],
      through: epoch + 5 * MINUTE,
    });
    requests[3].reply('ok');
    history.stop();
    const next = new HistoryQueue('one').batch(start + 10);
    expect(next.some((record) => record.at < epoch + 5 * MINUTE)).toBe(false);
    expect(next[0]).toMatchObject({ shutdown: true });
  });

  it('defers a trusted clock rollback so an ACK cannot erase newer playback', async () => {
    const { socket, requests } = channel();
    const history = new DeviceHistory('one', undefined, () => 'i');
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    joinWithHeartbeat(history, socket, {
      history_v1: true,
      server_ms: Date.now(),
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(requests[0].records).toContainEqual(
      expect.objectContaining({ at: epoch + MINUTE, activity: 'i' })
    );
    history.checkClock(Date.now() - 2 * MINUTE);
    history.change('p');
    requests[0].reply('ok');
    await vi.advanceTimersByTimeAsync(1000);
    expect(requests[1].through).toBe(epoch + MINUTE);
    history.stop();
    expect(new HistoryQueue('one').batch(start + 4)).toContainEqual(
      expect.objectContaining({ at: epoch + 3 * MINUTE, activity: 'p' })
    );
  });

  it.each(['ok', 'error'])(
    'defers an offline clock correction until the immutable retry gets %s',
    async (reply) => {
      const { socket, requests } = channel();
      const history = new DeviceHistory('one', undefined, () => 'p');
      await vi.advanceTimersByTimeAsync(MINUTE);
      joinWithHeartbeat(history, socket, {
        history_v1: true,
        server_ms: Date.now(),
      });
      await vi.advanceTimersByTimeAsync(1);
      const original = JSON.stringify(requests[0].records);
      history.disconnect();
      vi.setSystemTime(Date.now() + 70 * MINUTE);
      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      joinWithHeartbeat(history, socket, {
        history_v1: true,
        server_ms: Date.now() - 70 * MINUTE,
      });
      await vi.advanceTimersByTimeAsync(1);
      requests[0].reply('ok');
      requests[1].reply('timeout');
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(JSON.stringify(requests[2].records)).toBe(original);
      requests[2].reply(reply, { permanent: true });
      await vi.advanceTimersByTimeAsync(1000);
      expect(requests[3].records).toMatchObject([
        { at: epoch + MINUTE, activity: 'p', incomplete: true },
        { at: epoch + 2 * MINUTE, activity: 'p' },
        { at: epoch + 3 * MINUTE, activity: 'p' },
      ]);
      requests[3].reply('ok');
      await vi.advanceTimersByTimeAsync(1000);
      expect(requests[4].through).toBe(epoch + 4 * MINUTE);
      history.stop();
    }
  );

  it.each(['reboot', 'clock jump'])(
    'drops only undated playback and metrics after a %s before the first heartbeat',
    async (event) => {
      new HistoryQueue('one').record(start, 'i', {}, { cpu: [9, 1, 9, 9] });
      let history = new DeviceHistory(
        'one',
        new PlatformRead(async () => ({ cpuUsagePercent: 42 })),
        () => 'p'
      );
      await vi.advanceTimersByTimeAsync(6 * MINUTE);
      if (event === 'reboot') history.stop();
      vi.setSystemTime(epoch + 10 * MINUTE);
      if (event === 'reboot')
        history = new DeviceHistory('one', undefined, () => 'i');
      await vi.advanceTimersByTimeAsync(5000);
      anchorOffline(history);
      history.stop();
      const records = new HistoryQueue('one').batch(start + 15);
      expect(records.filter((r) => r.activity)).toMatchObject([
        { at: epoch, activity: 'i' },
        { at: epoch + 10 * MINUTE, incomplete: true },
      ]);
      expect(records.filter((r) => r.metrics)).toMatchObject([
        { at: epoch, metrics: { cpu: [9, 1, 9, 9] } },
      ]);
    }
  );

  it('only shifts the new epoch when a slow reboot clock crosses persisted playback', async () => {
    const { socket, requests } = channel();
    new HistoryQueue('one').record(
      start,
      'c',
      { start: true, boot: epoch - MINUTE },
      {
        cpu: [9, 1, 9, 9],
      }
    );
    vi.setSystemTime(epoch - 5 * MINUTE);
    const history = new DeviceHistory(
      'one',
      new PlatformRead(async () => ({ cpuUsagePercent: 42 })),
      () => 'i'
    );
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    joinWithHeartbeat(history, socket, {
      history_v1: true,
      server_ms: Date.now() + 120 * MINUTE,
    });
    await vi.advanceTimersByTimeAsync(1);
    const records = requests[0].records;
    expect(records[0]).toMatchObject({
      at: epoch,
      activity: 'c',
      boot: epoch - MINUTE,
    });
    expect(
      records.filter((r) => r.metrics).map((r) => [r.at, r.metrics!.cpu![0]])
    ).toEqual([
      [epoch, 9],
      [epoch + 115 * MINUTE, 42],
      [epoch + 120 * MINUTE, 42],
    ]);
    expect(records.map((r) => r.activity).join('')).toBe('c' + 'i'.repeat(10));
    history.stop();
  });

  it('does not upload metrics or advance the watermark until the sent boundary is durable', async () => {
    const { socket, requests } = channel();
    const history = new DeviceHistory(
      'one',
      new PlatformRead(async () => ({ cpuUsagePercent: 10 })),
      () => 'p'
    );
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    const set = Storage.prototype.setItem;
    const writes = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(function (this: Storage, key, value) {
        if (key === 'castmill.history.v1:sent') throw Error('quota');
        set.call(this, key, value);
      });
    joinWithHeartbeat(history, socket, {
      history_v1: true,
      server_ms: Date.now(),
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(requests[0].records.every((r) => r.activity)).toBe(true);
    requests[0].reply('ok');
    await vi.advanceTimersByTimeAsync(2000);
    expect(requests).toHaveLength(1);
    writes.mockRestore();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(requests[1].records[0]).toMatchObject({
      at: epoch,
      metrics: { cpu: [10, 1, 10, 10] },
    });
    history.stop();
    const restarted = new HistoryQueue('one');
    restarted.record(start + 72 * 60, 'i');
    expect(
      restarted
        .batch(start + 72 * 60)
        .filter((r) => r.metrics)
        .map((r) => r.minutes)
    ).toEqual([5, 5]);
  });

  it('retains recent persisted history when an offline reboot starts 40 days fast', async () => {
    const { socket, requests } = channel();
    new HistoryQueue('one').record(start - 5, 'c', {}, { cpu: [9, 1, 9, 9] });
    vi.setSystemTime(epoch + 40 * 24 * 60 * MINUTE);
    const history = new DeviceHistory('one', undefined, () => 'i');
    history.join(socket, { history_v1: true });
    await vi.advanceTimersByTimeAsync(1);
    expect(requests).toHaveLength(0);
    history.checkClock(epoch);
    await vi.advanceTimersByTimeAsync(1);
    expect(requests[0].records.slice(0, 2)).toMatchObject([
      { at: epoch - 5 * MINUTE, activity: 'c' },
      { at: epoch - 5 * MINUTE, metrics: { cpu: [9, 1, 9, 9] } },
    ]);
    history.stop();
  });

  it('sends stable sensor labels only to supporting servers, even after a reordered boot', async () => {
    const { socket, requests } = channel();
    const temperatures = [
      { label: 'soc-thermal', celsius: 57.2 },
      { label: 'gpu-thermal', celsius: 54.4 },
      { label: 'test_battery', celsius: 2.6 },
    ];
    const platform = new PlatformRead(async () => ({
      temperatures,
      fanSpeeds: [{ label: 'case', rpm: 1200 }],
    }));
    const first = new DeviceHistory('one', platform, () => 'p');
    joinWithHeartbeat(first, socket, {
      history_v1: true,
      server_ms: Date.now(),
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(requests[0]).toMatchObject({ through: epoch });
    expect(requests[0]).not.toHaveProperty('sensor_labels', expect.anything());
    first.stop();
    temperatures.reverse();
    const second = new DeviceHistory('one', platform, () => 'p');
    joinWithHeartbeat(second, socket, {
      history_v1: true,
      history_sensor_labels: true,
      server_ms: Date.now(),
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(requests[1]).toMatchObject({
      records: [],
      sensor_labels: {
        temp0: 'soc-thermal',
        temp1: 'gpu-thermal',
        temp2: 'test_battery',
        fan0: 'case',
      },
    });
    second.stop();
  });

  it('queues storage with CPU in every five-minute bucket without extra reads', async () => {
    const read = vi.fn(async () => ({
      cpuUsagePercent: 10,
      storage: { usedBytes: 344, totalBytes: 10000 },
    }));
    const history = new DeviceHistory('one', new PlatformRead(read), () => 'p');
    await vi.advanceTimersByTimeAsync(15 * MINUTE);
    anchorOffline(history);
    history.stop();
    const records = new HistoryQueue('one').batch(start + 15);
    expect(read).toHaveBeenCalledTimes(4);
    expect(records.filter((r) => r.metrics).map((r) => r.metrics)).toEqual(
      Array(3).fill({ cpu: [10, 1, 10, 10], storage: [3.44, 1, 3.44, 3.44] })
    );
  });

  it('keeps startup uptime on the start minute across a slow read, and handles a failed shutdown', async () => {
    vi.setSystemTime(epoch + 59_000);
    const { socket, requests } = channel();
    const history = new DeviceHistory(
      'one',
      new PlatformRead(
        () =>
          new Promise((resolve) =>
            setTimeout(() => resolve({ uptimeSeconds: 120 }), 3000)
          )
      ),
      () => 'i'
    );
    joinWithHeartbeat(history, socket, {
      history_v1: true,
      server_ms: Date.now(),
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(requests).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2000);
    expect(requests[0].records[0]).toMatchObject({
      start: true,
      at: epoch,
      boot: epoch - 61_000,
    });
    history.shutdown();
    history.resume();
    expect(
      new HistoryQueue('one').batch(start + 5).some((record) => record.shutdown)
    ).toBe(false);
    window.dispatchEvent(new PageTransitionEvent('pagehide'));
    expect(
      new HistoryQueue('one').batch(start + 5).some((record) => record.shutdown)
    ).toBe(true);
    history.stop();
  });

  it('isolates a permanently rejected record, then continues with the remaining history', async () => {
    const { socket, requests } = channel();
    const history = new DeviceHistory('one', undefined, () => 's');
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    joinWithHeartbeat(history, socket, {
      history_v1: true,
      server_ms: Date.now(),
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(requests[0].records).toHaveLength(2);
    requests[0].reply('error', { permanent: true });
    await vi.advanceTimersByTimeAsync(1000);
    expect(requests[1].records).toHaveLength(1);
    requests[1].reply('error', { permanent: true });
    await vi.advanceTimersByTimeAsync(1000);
    expect(requests[2].records).toEqual(requests[0].records.slice(1));
    requests[2].reply('ok');
    await vi.advanceTimersByTimeAsync(1000);
    expect(requests[3].through).toBeDefined();
    history.stop(true);
    expect(localStorage.length).toBe(0);
  });

  it('recovers a failed watermark without skipping observations collected in the meantime', async () => {
    const { socket, requests } = channel();
    const history = new DeviceHistory('one', undefined, () => 'i');
    vi.mocked(socket.push).mockImplementationOnce(() => {
      throw Error('disconnected');
    });
    joinWithHeartbeat(history, socket, {
      history_v1: true,
      server_ms: Date.now(),
    });
    await vi.advanceTimersByTimeAsync(2500);
    expect(requests[0]).toMatchObject({ records: [], through: epoch });
    history.disconnect();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    history.recover(socket);
    await vi.advanceTimersByTimeAsync(50);
    expect(requests[1].records[0].at).toBe(epoch);
    history.stop();
  });

  it('leaves a suspension gap instead of extending the last known state', async () => {
    const history = new DeviceHistory('one', undefined, () => 'c');
    anchorOffline(history);
    history.transition('starting');
    await vi.advanceTimersByTimeAsync(10_000);
    vi.setSystemTime(epoch + 10 * MINUTE);
    await vi.advanceTimersByTimeAsync(5000);
    anchorOffline(history);
    const records = new HistoryQueue('one').batch(start + 11);
    expect(records).toHaveLength(2);
    expect(records[1]).toMatchObject({
      activity: 'u',
      incomplete: true,
      at: epoch + 10 * MINUTE,
    });
    history.stop();
  });

  it('discards pre-sleep item progress while allowing new observations after wake', async () => {
    const history = new DeviceHistory('one', undefined, (player) =>
      player.observe(undefined, true)
    );
    const item = document.createElement('div');
    item.innerHTML = '<div data-component="text">Message</div>';
    document.body.appendChild(item);
    try {
      history.transition('starting');
      history.playback.itemProgress(item);
      vi.setSystemTime(epoch + 10 * MINUTE);
      await vi.advanceTimersByTimeAsync(10_000);
      anchorOffline(history);
      const queue = () => new HistoryQueue('one').batch(start + 11);
      expect(queue().map((record) => record.activity)).toEqual(['s']);
      history.playback.itemProgress(item);
      await vi.advanceTimersByTimeAsync(5000);
      expect(queue()[0].activity).toBe('p');
    } finally {
      item.remove();
      history.stop();
    }
  });

  it('accounts item-progress callbacks in the minute observed', async () => {
    const history = new DeviceHistory('one', undefined, () => 's');
    anchorOffline(history);
    const item = document.createElement('div');
    item.innerHTML = '<div data-component="text">Message</div>';
    document.body.appendChild(item);
    try {
      history.transition('starting');
      vi.setSystemTime(epoch + MINUTE - 1);
      history.itemProgress(item);
      expect(new HistoryQueue('one').batch(start + 1)[0].activity).toBe('p');
      item.remove();
      await vi.advanceTimersByTimeAsync(5000);
      expect(
        new HistoryQueue('one')
          .batch(start + 2)
          .map((record) => record.activity)
          .join('')
      ).toBe('ps');
    } finally {
      item.remove();
      history.stop();
    }
  });

  it('retains playlist progress for the next checkpoint after an item callback', async () => {
    const layer = document.createElement('div');
    layer.innerHTML =
      '<div data-component="image" data-image-ready="true" style="background-image:url(blob:photo)"></div>';
    const observe = vi.fn((playback: PlaybackEvidence) =>
      playback.observe(layer)
    );
    const history = new DeviceHistory('one', undefined, observe);
    const item = document.createElement('div');
    item.innerHTML = '<div data-component="text">Message</div>';
    document.body.appendChild(item);
    try {
      history.transition('starting');
      history.playback.tick(1);
      history.playback.tick(2);
      history.itemProgress(item);
      await vi.advanceTimersByTimeAsync(5000);
      expect(observe).toHaveReturnedWith('c');
    } finally {
      item.remove();
      history.stop();
    }
  });

  it.each(['c', 'p'] as const)(
    'keeps %s through a same-minute restart but allows standby',
    (activity) => {
      const history = new DeviceHistory('one', undefined, () => activity);
      anchorOffline(history);
      const recorded = () =>
        new HistoryQueue('one').batch(start + 1)[0].activity;
      history.change(activity);
      history.transition('stopped');
      expect(recorded()).toBe(activity);
      history.transition('starting');
      expect(recorded()).toBe(activity);
      history.transition('standby');
      expect(recorded()).toBe('t');
      history.stop();
    }
  );

  it('withdraws an expected shutdown when a legacy host keeps running', async () => {
    vi.stubGlobal('performance', undefined);
    const history = new DeviceHistory('one', undefined, () => 'i');
    try {
      anchorOffline(history);
      history.shutdown();
      await vi.advanceTimersByTimeAsync(3 * MINUTE);
      expect(
        new HistoryQueue('one').batch(start + 3).some((r) => r.shutdown)
      ).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      history.stop();
    }
  });

  it.each([-60, 60])(
    'corrects an offline session against the first trusted clock (%i min)',
    async (shift) => {
      const { socket, requests } = channel();
      const history = new DeviceHistory(
        'one',
        new PlatformRead(async () => ({
          uptimeSeconds: 120,
          cpuUsagePercent: 42,
        })),
        () => 'c'
      );
      await vi.advanceTimersByTimeAsync(6 * MINUTE);
      joinWithHeartbeat(history, socket, {
        history_v1: true,
        server_ms: Date.now() + shift * MINUTE,
      });
      await vi.advanceTimersByTimeAsync(10);
      const first = epoch + shift * MINUTE;
      expect(requests[0].records[0]).toMatchObject({
        start: true,
        at: first,
        boot: first - 120_000,
      });
      expect(requests[0].records).toContainEqual({
        at: first,
        minutes: 5,
        metrics: { cpu: [42, 1, 42, 42] },
      });
      expect(requests[0].records.map((r) => r.activity).join('')).toBe(
        'cccccc'
      );
      history.stop();
    }
  );

  it('waits for a fresh heartbeat before dating and uploading a delayed join', async () => {
    const { socket, requests } = channel();
    const history = new DeviceHistory(
      'one',
      new PlatformRead(async () => ({ cpuUsagePercent: 42 })),
      () => 'p'
    );
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    history.join(socket, {
      history_v1: true,
      server_ms: epoch + 103 * MINUTE,
    });
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    expect(requests).toHaveLength(0);

    history.checkClock(Date.now() + 120 * MINUTE);
    await vi.advanceTimersByTimeAsync(1);
    expect(requests[0].records).toContainEqual(
      expect.objectContaining({ at: epoch + 120 * MINUTE, start: true })
    );
    expect(requests[0].records).toContainEqual({
      at: epoch + 120 * MINUTE,
      minutes: 5,
      metrics: { cpu: [42, 1, 42, 42] },
    });
    history.stop();
  });

  it('ignores a stale rejoin timestamp after a clock was trusted', async () => {
    const { socket, requests } = channel();
    const history = new DeviceHistory('one', undefined, () => 'p');
    joinWithHeartbeat(history, socket, {
      history_v1: true,
      server_ms: epoch,
    });
    await vi.advanceTimersByTimeAsync(1);
    requests[0].reply('ok');
    history.disconnect();
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    history.join(socket, {
      history_v1: true,
      server_ms: epoch - 17 * MINUTE,
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(requests[1].records.length).toBeGreaterThan(0);
    expect(requests[1].records.every((record) => record.at >= epoch)).toBe(
      true
    );
    history.stop();
  });

  it('corrects a trusted clock on heartbeat without reconnecting or filling the gap', async () => {
    const { socket, requests } = channel();
    const history = new DeviceHistory(
      'one',
      new PlatformRead(async () => ({ cpuUsagePercent: 42 })),
      () => 'p'
    );
    joinWithHeartbeat(history, socket, {
      history_v1: true,
      server_ms: epoch - 17 * MINUTE,
    });
    await vi.advanceTimersByTimeAsync(10);
    requests[0].reply('ok');
    history.checkClock(Date.now());
    await vi.advanceTimersByTimeAsync(10);
    expect(requests[1].records.map((r) => r.at)).toEqual([
      epoch - 20 * MINUTE,
      epoch - 17 * MINUTE,
    ]);
    requests[1].reply('ok');
    await vi.advanceTimersByTimeAsync(1100);
    expect(requests[2].through).toBe(epoch);
    requests[2].reply('ok');
    history.checkClock(Date.now() + 1000);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(requests[3].records[0]).toMatchObject({
      at: epoch,
      incomplete: true,
    });
    requests[3].reply('ok');
    await vi.advanceTimersByTimeAsync(1100);
    requests[4].reply('ok');
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(requests[5].records).toContainEqual({
      at: epoch + 5 * MINUTE,
      minutes: 5,
      metrics: { cpu: [42, 1, 42, 42] },
    });
    history.stop();
  });

  it('shares concurrent platform reads and does not overlap a timed-out native operation', async () => {
    const read = vi.fn(() => new Promise<never>(() => {}));
    const platform = new PlatformRead(read);
    const history = new DeviceHistory('one', platform, () => 'i');
    const live = expect(platform.get()).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    await live;
    expect(read).toHaveBeenCalledOnce();
    anchorOffline(history);
    expect(
      new HistoryQueue('one')
        .batch(start + 12)
        .some((record) => record.activity)
    ).toBe(true);
    history.stop();
  });
});

describe('history evidence', () => {
  it('requires visible nonempty text progress when media is absent or hidden', () => {
    const playback = new PlaybackEvidence();
    playback.transition('starting');
    const item = document.createElement('div');
    item.innerHTML =
      '<video style="display:none"></video><div data-component="text">   </div>';
    const text = item.lastElementChild as HTMLElement;
    document.body.appendChild(item);
    try {
      const sample = () => {
        playback.tick(1);
        playback.tick(2);
        playback.itemProgress(item);
        return playback.observe(item);
      };
      expect(sample()).toBe('u');
      text.style.opacity = '0';
      text.textContent = 'Message';
      expect(sample()).toBe('u');
      text.style.opacity = '1';
      expect(sample()).toBe('p');
      expect(playback.observe(item)).toBe('u');
    } finally {
      item.remove();
    }
  });

  it('does not compare video time, playlist positions or visible items across discontinuities', () => {
    const playback = new PlaybackEvidence();
    playback.transition('starting');
    const layer = document.createElement('div');
    layer.innerHTML = '<div data-layer><video src="blob:clip"></video></div>';
    const video = layer.querySelector('video')!;
    Object.defineProperties(video, {
      paused: { value: false },
      readyState: { value: 4 },
      played: { value: { length: 1 } },
    });
    playback.tick(1);
    playback.observe(layer);
    playback.tick(2);
    playback.resetEvidence();
    layer.innerHTML = '<div data-layer></div>';
    layer.firstElementChild!.appendChild(video);
    video.currentTime = 3;
    playback.tick(3);
    expect(playback.observe(layer)).toBe('s');
    video.currentTime = 4;
    expect(playback.observe(layer)).toBe('c');
    playback.transition('standby');
    playback.resetEvidence();
    expect(playback.observe(layer)).toBe('t');
  });

  it('preserves rendered Messages between checks without counting hidden preloads or frozen video alone', () => {
    const playback = new PlaybackEvidence();
    playback.transition('starting');
    const item = document.createElement('div');
    item.innerHTML =
      '<video></video><div data-component="text">Next message</div>';
    document.body.appendChild(item);
    try {
      item.style.visibility = 'hidden';
      playback.itemProgress(item);
      expect(playback.observe(item)).toBe('s');
      item.style.visibility = 'visible';
      playback.itemProgress(item);
      item.remove();
      expect(playback.observe()).toBe('p');
      expect(playback.observe()).toBe('s');
      document.body.appendChild(item);
      item.lastElementChild!.remove();
      playback.itemProgress(item);
      expect(playback.observe(item)).toBe('s');
      item.innerHTML =
        '<div data-component="image" style="background-image:url(blob:photo)"></div>';
      playback.itemProgress(item);
      expect(playback.observe(item)).toBe('s');
      item.firstElementChild!.setAttribute('data-image-ready', 'true');
      playback.itemProgress(item);
      expect(playback.observe()).toBe('c');
      playback.itemProgress(item);
      playback.transition('standby');
      expect(playback.observe()).toBe('t');
    } finally {
      item.remove();
    }
  });

  it('syncs playback from nested Messages items despite a stationary queue clock and a stalled last check', async () => {
    const layer = document.createElement('div');
    layer.innerHTML = `
      <div data-layer="messages"><div data-component="image" data-image-ready="true" style="background-image:url(blob:photo)"></div></div>
      <div data-layer="messages" style="visibility:hidden"><video src="blob:video"></video></div>`;
    const image = layer.children[0] as HTMLElement;
    const video = layer.querySelector('video')!;
    Object.defineProperties(video, {
      paused: { value: false },
      readyState: { value: 4 },
      played: { value: { length: 1 } },
    });
    const history = new DeviceHistory('messages', undefined, (player) =>
      player.observe(layer)
    );
    history.transition('starting');
    await vi.advanceTimersByTimeAsync(10_000);
    image.style.visibility = 'hidden';
    video.parentElement!.style.visibility = 'visible';
    await vi.advanceTimersByTimeAsync(50_000);
    video.currentTime = 2;
    await vi.advanceTimersByTimeAsync(MINUTE);
    image.style.visibility = 'visible';
    video.parentElement!.style.visibility = 'hidden';
    await vi.advanceTimersByTimeAsync(MINUTE);
    video.currentTime = 3;
    await vi.advanceTimersByTimeAsync(MINUTE);
    const { socket, requests } = channel();
    joinWithHeartbeat(history, socket, {
      history_v1: true,
      server_ms: Date.now(),
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(requests[0].records.map((r) => r.activity).join('')).toBe('cccs');
    history.stop();
  });

  it('syncs offline playback across short clips, exact loops and motion images without masking a freeze', async () => {
    const layer = document.createElement('div');
    const history = new DeviceHistory('clips', undefined, (player) =>
      player.observe(layer)
    );
    history.transition('starting');
    const video = document.createElement('video');
    video.src = 'blob:clip';
    let frames = 100;
    Object.defineProperties(video, {
      paused: { value: false },
      readyState: { value: 4 },
      played: { value: { length: 1 } },
      getVideoPlaybackQuality: {
        value: () => ({ totalVideoFrames: frames, droppedVideoFrames: 0 }),
      },
    });
    layer.appendChild(video);
    let position = 0;
    const timer = setInterval(() => history.playback.tick(++position), 500);
    const playing = setInterval(() => frames++, 100);
    // Stop before the last check of minute two, so minute three has no frames.
    await vi.advanceTimersByTimeAsync(2 * MINUTE - 6000);
    clearInterval(playing);
    await vi.advanceTimersByTimeAsync(MINUTE + 1000);
    layer.innerHTML =
      '<div data-component="image"><div data-motion="zoom" data-image-ready="true" style="background-image:url(blob:photo)"></div></div>';
    await vi.advanceTimersByTimeAsync(MINUTE + 5000);
    clearInterval(timer);
    const { socket, requests } = channel();
    joinWithHeartbeat(history, socket, {
      history_v1: true,
      server_ms: Date.now(),
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(requests[0].records.map((r) => r.activity).join('')).toBe('ccsc');
    history.stop();
  });

  it('tracks advancing static content, hidden preloads, loops, video stalls and stops', () => {
    const playback = new PlaybackEvidence();
    const layer = document.createElement('div');
    const image = document.createElement('div');
    image.dataset.component = 'image';
    layer.appendChild(image);
    const video = document.createElement('video');
    video.style.visibility = 'hidden';
    layer.appendChild(video);
    const observe = () => {
      playback.tick(700);
      playback.tick(0);
      return playback.observe(layer);
    };
    expect(playback.observe()).toBe('i');
    playback.transition('starting');
    expect(observe()).toBe('s');
    image.style.backgroundImage = 'url("blob:cached")';
    expect(observe()).toBe('s');
    image.dataset.imageReady = 'true';
    expect(observe()).toBe('c');
    expect(playback.observe(layer)).toBe('s');
    image.style.backgroundImage = 'url("https://example.com/remote")';
    delete image.dataset.imageReady;
    expect(observe()).toBe('s');
    image.dataset.imageReady = 'true';
    expect(observe()).toBe('p');
    playback.tick(2);
    expect(playback.observe(layer, true)).toBe('s');
    image.remove();
    expect(observe()).toBe('u');
    image.style.display = 'none';
    video.style.visibility = 'visible';
    video.src = 'file:///media.mp4';
    Object.defineProperties(video, {
      paused: { value: false },
      readyState: { value: 4 },
    });
    expect(observe()).toBe('u');
    video.currentTime = 1;
    expect(observe()).toBe('c');
    expect(observe()).toBe('s');
    expect(playback.transition('failed')).toBe('s');
    playback.transition('stopped');
    expect(observe()).toBe('i');
  });

  it('retains valid trends and storage on every sample and keeps sensor slots stable', () => {
    const trends = new HistoryMetrics();
    const data = {
      battery: { levelPercent: 0, isCharging: false },
      network: {
        wifiSignalStrengthPercent: 0,
        ssid: 'private',
        ipAddress: 'private',
      },
      cpuUsagePercent: 101,
      cpuLoadAvg: { one: 5, five: 0.75, fifteen: 10 },
      storage: { usedBytes: 0, totalBytes: 10 },
      memory: { usedBytes: 1, totalBytes: 4 },
      temperatures: [1, 2, 3, 4, 5].map((celsius) => ({
        label: `sensor${celsius}`,
        celsius,
      })),
      fanSpeeds: [0, 200, 400].map((rpm) => ({ label: String(rpm), rpm })),
    };
    const first = trends.sample(data);
    expect(first).toMatchObject({
      battery: [0, 1, 0, 0],
      wifi: [0, 1, 0, 0],
      load: [0.75, 1, 0.75, 0.75],
      memory: [25, 1, 25, 25],
      storage: [0, 1, 0, 0],
      fan0: [0, 1, 0, 0],
    });
    expect(first.cpu).toBeUndefined();
    expect(Object.keys(first)).toHaveLength(11);
    expect(JSON.stringify(first)).not.toContain('private');
    data.temperatures.reverse();
    data.storage = { usedBytes: 344, totalBytes: 10000 };
    const second = trends.sample(data);
    expect(second.temp1).toEqual([2, 1, 2, 2]);
    expect(second.storage).toEqual([3.44, 1, 3.44, 3.44]);
    expect(
      trends.sample({ storage: { usedBytes: 0, totalBytes: 0 } }).storage
    ).toBeUndefined();
  });
});

describe('history queue', () => {
  it.each([63, -2])(
    'moves a partial first bucket and its neighbour by %i minutes without merging them',
    (shift) => {
      const queue = new HistoryQueue('one', () => false);
      queue.record(start + 2, 'p', {}, { cpu: [10, 1, 10, 10] });
      queue.record(start + 7, 'c', {}, { cpu: [90, 1, 90, 90] });
      queue.reanchor(shift);
      const records = new HistoryQueue('one').batch(start + 15 + shift);
      const first = epoch + Math.floor(shift / 5) * 5 * MINUTE;
      expect(records.filter((record) => record.metrics)).toEqual([
        { at: first, minutes: 5, metrics: { cpu: [10, 1, 10, 10] } },
        {
          at: first + 5 * MINUTE,
          minutes: 5,
          metrics: { cpu: [90, 1, 90, 90] },
        },
      ]);
    }
  );

  it('keeps untrusted metric slots separate until a non-hour clock shift', () => {
    const queue = new HistoryQueue('one', () => false);
    queue.record(start + 27, 'p', {}, { cpu: [10, 1, 10, 10] });
    queue.record(start + 37, 'c', {}, { cpu: [90, 1, 90, 90] });
    queue.record(start + 54 * 60, 'i');
    queue.reanchor(30);
    const records = new HistoryQueue('one').batch(start + 56 * 60);
    expect(records.filter((record) => record.metrics)).toEqual([
      {
        at: epoch + 55 * MINUTE,
        minutes: 5,
        metrics: { cpu: [10, 1, 10, 10] },
      },
      {
        at: epoch + 65 * MINUTE,
        minutes: 5,
        metrics: { cpu: [90, 1, 90, 90] },
      },
    ]);
  });

  it('retains bounded sensor slots across boots only for the same identity', () => {
    const first = new HistoryQueue('one');
    const data = {
      temperatures: [
        { label: 'a'.repeat(128), celsius: 25 },
        { label: 'cpu', celsius: 30 },
      ],
      fanSpeeds: [
        { label: 'case', rpm: 500 },
        { label: 'board', rpm: 400 },
      ],
    };
    first.record(
      start,
      'p',
      {},
      new HistoryMetrics(first.sensors).sample(data)
    );
    const restored = new HistoryQueue('one');
    expect(restored.sensors.temps[0]).toHaveLength(64);
    data.temperatures.reverse();
    data.fanSpeeds.reverse();
    expect(new HistoryMetrics(restored.sensors).sample(data)).toMatchObject({
      temp1: [30, 1, 30, 30],
      fan0: [500, 1, 500, 500],
    });
    expect(new HistoryQueue('two').sensors).toEqual({ temps: [], fans: [] });
    expect(JSON.stringify(localStorage)).not.toContain('board');
  });

  it('ignores corrupted sensor metadata without losing activity or uploading label strings', () => {
    const queue = new HistoryQueue('one');
    queue.record(start, 'p');
    const key = 'castmill.history.v1:sensors';
    for (const text of ['{', '{"temps":["stale"],"fans":[1,2,3]}']) {
      localStorage.setItem(key, text);
      const restored = new HistoryQueue('one');
      expect(restored.sensors).toEqual({ temps: [], fans: [] });
      restored.record(start + 1, 'c');
      expect(restored.batch(start + 2)).toMatchObject([
        { activity: 'p' },
        { activity: 'c', incomplete: true },
      ]);
    }
  });

  it('expires the exact rolling cutoff and keeps the unexpired part of the oldest chunk', () => {
    const queue = new HistoryQueue('one');
    queue.record(start - 360, 's');
    queue.record(start, 'i');
    queue.record(start + 1, 'c');
    expect(queue.batch(start + 30 * 24 * 60)).toEqual([
      { activity: 'c', at: epoch + MINUTE, minutes: 1 },
    ]);
  });
  it('separates identities, retains good chunks through corruption and handles quota failures', () => {
    const first = new HistoryQueue('one');
    first.record(start, 'p');
    first.record(start + 360, 'c');
    localStorage.setItem('castmill.history.v1:' + start, 'broken');
    const second = new HistoryQueue('one');
    second.record(start + 361, 'i');
    expect(second.batch(start + 362)).toMatchObject([
      { activity: 'c' },
      { activity: 'i', incomplete: true },
    ]);
    const next = new HistoryQueue('two');
    expect(next.batch(start + 362)).toEqual([]);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw Error('quota');
    });
    next.record(start + 362, 's');
    next.record(start + 363, 'p');
    expect(next.batch(start + 364)[1]).toMatchObject({
      activity: 'p',
      incomplete: true,
    });
    const memory = new HistoryQueue('two');
    memory.record(start + 365, 'i');
    expect(memory.batch(start + 366)[0].incomplete).toBe(true);
  });

  it('keeps 30 days of unanchored minute evidence under 1 MiB and marks discarded metrics', () => {
    const queue = new HistoryQueue('one', () => false);
    const duration = 30 * 24 * 60;
    for (let n = 0; n < duration; n++) {
      const values: Metrics = {};
      if (n % 5 === 0) {
        for (const name of SERIES) {
          const value =
            name.indexOf('fan') === 0 ? 999999.99 : (n % 100) + 0.01;
          values[name] = [value, 1, value, value];
        }
      }
      queue.record(start + n, n % 2 ? 'p' : 'i', {}, values);
    }
    const size = Object.keys(localStorage).reduce(
      (sum, key) => sum + 2 * (key.length + localStorage.getItem(key)!.length),
      0
    );
    expect(size).toBeLessThan(1024 * 1024);
    queue.reanchor(0);
    const restored = new HistoryQueue('one');
    const records: HistoryRecord[] = [];
    for (;;) {
      const batch = restored.batch(start + duration - 1);
      if (!batch.length) break;
      expect(batch.length).toBeLessThanOrEqual(512);
      expect(
        JSON.stringify({ v: 1, records: batch }).length
      ).toBeLessThanOrEqual(32 * 1024);
      records.push(...batch);
      restored.acknowledge(batch);
    }
    expect(records.map((record) => record.activity ?? '').join('')).toEqual(
      'ip'.repeat(duration / 2).slice(0, -1)
    );
    const samples = records.filter((record) => record.metrics);
    expect(samples.every((record) => record.minutes === 5)).toBe(true);
    expect(samples.some((record) => record.minutes === 5)).toBe(true);
    expect(
      samples.every((record) => record.at % (record.minutes * MINUTE) === 0)
    ).toBe(true);
    const metricChunks = new Set(
      samples.map((record) => Math.floor((record.at / MINUTE - start) / 360))
    );
    const incompleteRecords = records.filter((record) => record.incomplete);
    const incompleteChunks = new Set(
      incompleteRecords.map((record) =>
        Math.floor((record.at / MINUTE - start) / 360)
      )
    );
    expect(incompleteRecords.length).toBeGreaterThan(0);
    expect(
      incompleteRecords.every(
        (record) => (record.at / MINUTE - start) % 360 === 0
      )
    ).toBe(true);
    for (let chunk = 0; chunk < duration / 360; chunk++) {
      expect(metricChunks.has(chunk)).not.toBe(incompleteChunks.has(chunk));
    }
  }, 30_000);

  it('drops quota-exhausted untrusted metrics without compacting them or losing minute evidence', () => {
    let trusted = true;
    const queue = new HistoryQueue('one', () => trusted);
    const sentMinute = start + 100_000;
    queue.record(sentMinute, 'p', {}, { cpu: [1, 1, 1, 1] });
    const sent = queue.batch(sentMinute + 5);
    queue.acknowledge(sent);
    trusted = false;

    const duration = 10 * 360;
    for (let n = 0; n < duration; n++) {
      const metrics: Metrics = {};
      if (n % 5 === 0) {
        for (const name of SERIES) {
          const value = 12_345_678_901;
          metrics[name] = [value, 1, value, value];
        }
      }
      queue.record(start + n, n % 2 ? 'p' : 'i', {}, metrics);
    }

    const size = Object.keys(localStorage).reduce(
      (sum, key) => sum + 2 * (key.length + localStorage.getItem(key)!.length),
      0
    );
    expect(size).toBeLessThan(1024 * 1024);

    queue.reanchor(0);
    const restored = new HistoryQueue('one');
    const records: HistoryRecord[] = [];
    for (;;) {
      const batch = restored.batch(start + duration);
      if (!batch.length) break;
      expect(batch.length).toBeLessThanOrEqual(512);
      expect(
        JSON.stringify({ v: 1, records: batch }).length
      ).toBeLessThanOrEqual(32 * 1024);
      records.push(...batch);
      restored.acknowledge(batch);
    }

    expect(records.map((record) => record.activity ?? '').join('')).toBe(
      'ip'.repeat(duration / 2)
    );
    const samples = records.filter((record) => record.metrics);
    expect(samples.length).toBeGreaterThan(0);
    expect(samples.every((record) => record.minutes === 5)).toBe(true);
    const metricChunks = new Set(
      samples.map((record) => Math.floor((record.at / MINUTE - start) / 360))
    );
    const incompleteRecords = records.filter((record) => record.incomplete);
    const incompleteChunks = new Set(
      incompleteRecords.map((record) =>
        Math.floor((record.at / MINUTE - start) / 360)
      )
    );
    expect(incompleteRecords.length).toBeGreaterThan(0);
    for (let chunk = 0; chunk < duration / 360; chunk++) {
      expect(metricChunks.has(chunk)).not.toBe(incompleteChunks.has(chunk));
    }
  });
});

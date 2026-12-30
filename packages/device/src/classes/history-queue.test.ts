import { afterEach, expect, it } from 'vitest';
import { HistoryQueue, MINUTE } from './history-queue';

afterEach(() => localStorage.clear());

it.each([true, false])(
  'keeps new slots separate from a transmitted slot across restart (ACK: %s)',
  (acknowledged) => {
    const start = Date.UTC(2026, 0, 1) / MINUTE;
    const queue = new HistoryQueue('device');
    queue.record(start, 'p', {}, { cpu: [10, 1, 10, 10] });
    const sent = queue.batch(start + 5);
    if (acknowledged) queue.acknowledge(sent);
    queue.record(start + 5, 'p', {}, { cpu: [20, 1, 20, 20] });
    queue.record(start + 60, 'p', {}, { cpu: [30, 1, 30, 30] });
    queue.record(start + 65, 'p', {}, { cpu: [40, 1, 40, 40] });

    const restored = new HistoryQueue('device');
    const now = start + 72 * 60;
    restored.record(now, 'p');
    const samples = restored.batch(now).filter((r) => r.metrics);
    if (!acknowledged)
      expect(samples.shift()).toEqual(sent.find((r) => r.metrics));
    expect(samples).toEqual([
      {
        at: (start + 5) * MINUTE,
        minutes: 5,
        metrics: { cpu: [20, 1, 20, 20] },
      },
      {
        at: (start + 60) * MINUTE,
        minutes: 60,
        metrics: { cpu: [70, 2, 30, 40] },
      },
    ]);
  }
);

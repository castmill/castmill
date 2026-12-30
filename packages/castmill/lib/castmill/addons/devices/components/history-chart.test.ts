import { describe, expect, it } from 'vitest';
import {
  connectionState,
  playbackState,
  minute,
  scheduledTotals,
  timeline,
  track,
  trendPaths,
} from './history-chart';
import type { TelemetryHistory } from '../interfaces/telemetry-history';

describe('timeline', () => {
  it('starts grace at a revision even when the device remains scheduled on', () => {
    const rows = timeline({
      from: 0,
      to: 10 * minute,
      activity: [
        { from: 0, to: 6 * minute, state: 'idle' },
        { from: 6 * minute, to: 10 * minute, state: 'stalled' },
      ],
      schedule: [
        { from: 0, to: 5 * minute, on: true, always: true },
        { from: 5 * minute, to: 10 * minute, on: true },
      ],
    } as TelemetryHistory);
    expect(rows.map(playbackState)).toEqual([
      'issue',
      'noData',
      'noData',
      'issue',
    ]);
    expect(scheduledTotals(rows).interruptions).toBe(8 * minute);
  });

  it('distinguishes offline playback without reducing availability or hiding schedule issues', () => {
    const rows = timeline({
      from: 0,
      to: 40 * minute,
      activity: [
        { from: 0, to: 10 * minute, state: 'playing', connected: true },
        { from: 10 * minute, to: 20 * minute, state: 'offline_playing' },
        {
          from: 20 * minute,
          to: 40 * minute,
          state: 'offline_cached',
          connected: false,
        },
      ],
      schedule: [
        { from: 0, to: 30 * minute, on: true },
        { from: 30 * minute, to: 40 * minute, on: false },
      ],
    } as TelemetryHistory);
    const graph = track(rows, { from: 0, to: 40 * minute }, 1);
    expect(graph.paths).toEqual([['offline_playing', 'M0 0h1v1000h-1Z']]);
    expect(scheduledTotals(rows)).toMatchObject({
      playing: 30 * minute,
      interruptions: 0,
    });
  });
  it('keeps confirmed standby, connection and scheduled hardware shutdown distinct', () => {
    const row = {
      from: 0,
      to: 10,
      expected: false,
      connected: true,
      state: 'off' as const,
    };
    expect(playbackState(row)).toBe('scheduledOff');
    expect(connectionState(row)).toBe('online');
    const gap = { ...row, state: 'disconnected' as const, connected: false };
    expect(playbackState(gap)).toBe('noData');
    expect(playbackState({ ...gap, mode: 'hardware' })).toBe('scheduledOff');
    expect(playbackState({ ...gap, mode: 'software' })).toBe('noData');
    expect(playbackState({ ...gap, state: 'offline_cached' })).toBe('issue');
    expect(playbackState({ ...row, state: 'stalled' })).toBe('noData');
    expect(playbackState({ ...row, state: 'stalled', expected: true })).toBe(
      'issue'
    );
    expect(playbackState({ ...row, state: 'online', expected: true })).toBe(
      'noData'
    );
  });
  it('intersects evidence with schedule revisions and preserves gaps as unknown', () => {
    const rows = timeline({
      from: 0,
      to: 100,
      activity: [
        { from: 5, to: 20, state: 'offline_playing' },
        { from: 70, to: 120, state: 'off' },
      ],
      schedule: [
        { from: -10, to: 10, on: false },
        { from: 10, to: 45, on: true },
        { from: 55, to: 90, on: true },
      ],
    } as TelemetryHistory);
    expect(scheduledTotals(rows)).toEqual({
      playing: 10,
      scheduledOff: 10,
      interruptions: 20,
      expected: 70,
    });
    expect(rows.find((row) => row.from === 45)).toMatchObject({
      state: 'unknown',
      expected: undefined,
      to: 55,
    });
    expect(rows.at(-1)).toMatchObject({ state: 'off', to: 100 });
  });
  it('allows two minutes after each boundary without hiding ongoing issues or counting gaps', () => {
    const rows = timeline({
      from: 0,
      to: 30 * minute,
      activity: [
        { from: 0, to: 10 * minute, state: 'offline_cached' },
        { from: 10 * minute, to: 16 * minute, state: 'off' },
        { from: 16 * minute, to: 20 * minute, state: 'offline_idle' },
        { from: 20 * minute, to: 28 * minute, state: 'offline_playing' },
        { from: 28 * minute, to: 30 * minute, state: 'likely_off' },
      ],
      schedule: [
        { from: 0, to: 5 * minute, on: true },
        { from: 5 * minute, to: 13 * minute, on: false },
        { from: 13 * minute, to: 30 * minute, on: true, always: true },
      ],
    } as TelemetryHistory);
    expect(rows.map(playbackState)).toEqual([
      'playing',
      'noData',
      'issue',
      'scheduledOff',
      'noData',
      'issue',
      'issue',
      'playing',
      'noData',
    ]);
    expect(scheduledTotals(rows)).toEqual({
      playing: 13 * minute,
      interruptions: 5 * minute,
      scheduledOff: 8 * minute,
      expected: 22 * minute,
    });
  });
  it('paints the majority state in adjacent columns with a month of minute transitions', () => {
    const rows = Array.from({ length: 43200 }, (_, i) => ({
      from: i,
      to: i + 1,
      expected: true,
      state: i % 2 ? ('online' as const) : ('offline_idle' as const),
    }));
    const graph = track(rows, { from: 0, to: 43200 }, 320);
    expect(graph.paths).toHaveLength(2);
    expect(new Map(graph.paths).get('issue')).toMatch(/^M0 0h1v1000h-1Z/);
    expect(new Map(graph.paths).get('noData')).toMatch(/^M1 0h1v1000h-1Z/);
  });
  it('draws isolated zero readings, joins adjacent buckets and keeps missing samples blank', () => {
    const point = { at: 0, minutes: 5, count: 1, avg: 0, min: 0, max: 0 };
    const { line, band, isolated } = trendPaths(
      [
        point,
        { ...point, at: 5 * minute },
        { ...point, at: 15 * minute, max: 90 },
      ],
      { from: 0, to: 20 * minute },
      true
    );
    expect(line.match(/M/g)).toHaveLength(2);
    expect(line).toContain('M750 98H1000');
    expect(isolated).toBe('M875 98h0');
    expect(band).toContain('V11.');
  });
  it('keeps flat and negative temperature readings inside a rounded scale', () => {
    for (const avg of [2.6, -12.7, 0.01, 0]) {
      const { ticks, y } = trendPaths(
        [{ at: 0, minutes: 5, count: 1, avg, min: avg, max: avg }],
        { from: 0, to: 5 * minute },
        false
      );
      expect(ticks.length).toBeGreaterThanOrEqual(3);
      expect(y(ticks[0])).toBe(98);
      expect(y(ticks[ticks.length - 1])).toBeCloseTo(2);
      expect(y(avg)).toBeGreaterThan(2);
      if (avg !== 0) expect(y(avg)).toBeLessThan(98);
    }
  });
});

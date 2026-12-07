import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MOVE_INTERVAL_MS,
  MoveCoalescer,
  PointerSlots,
  WheelAccumulator,
  fitContain,
  normalizePoint,
} from './geometry';

describe('fitContain', () => {
  it('letterboxes a portrait video in a landscape container', () => {
    expect(fitContain(1000, 500, 720, 1280)).toEqual({
      left: (1000 - 281.25) / 2,
      top: 0,
      width: 281.25,
      height: 500,
    });
  });

  it('pillarboxes a landscape video in a tall container', () => {
    expect(fitContain(400, 800, 1920, 1080)).toEqual({
      left: 0,
      top: (800 - 225) / 2,
      width: 400,
      height: 225,
    });
  });

  it('returns an empty rect for unknown sizes', () => {
    expect(fitContain(0, 100, 10, 10)).toEqual({
      left: 0,
      top: 0,
      width: 0,
      height: 0,
    });
    expect(fitContain(100, 100, 0, 10).width).toBe(0);
  });
});

describe('normalizePoint', () => {
  const rect = { left: 100, top: 50, width: 200, height: 400 };

  it('normalizes points inside the picture', () => {
    expect(normalizePoint(150, 150, rect)).toEqual({
      x: 0.25,
      y: 0.25,
      inside: true,
    });
    expect(normalizePoint(300, 450, rect)).toEqual({
      x: 1,
      y: 1,
      inside: true,
    });
  });

  it('clamps points in the letterbox bars', () => {
    expect(normalizePoint(50, 500, rect)).toEqual({
      x: 0,
      y: 1,
      inside: false,
    });
  });

  it('rounds to five decimals', () => {
    expect(normalizePoint(100 + 200 / 3, 50, rect).x).toBe(0.33333);
  });

  it('handles an empty rect', () => {
    expect(
      normalizePoint(1, 1, { left: 0, top: 0, width: 0, height: 0 })
    ).toEqual({ x: 0, y: 0, inside: false });
  });
});

describe('PointerSlots', () => {
  it('assigns the lowest free id and reuses released ids', () => {
    const slots = new PointerSlots(3);
    expect(slots.acquire(11)).toBe(0);
    expect(slots.acquire(11)).toBe(0);
    expect(slots.acquire(12)).toBe(1);
    expect(slots.acquire(13)).toBe(2);
    expect(slots.acquire(14)).toBeUndefined();
    expect(slots.get(12)).toBe(1);
    expect(slots.release(12)).toBe(1);
    expect(slots.release(99)).toBeUndefined();
    expect(slots.acquire(15)).toBe(1);
    expect(slots.size).toBe(3);
    expect(slots.releaseAll().sort()).toEqual([0, 1, 2]);
    expect(slots.size).toBe(0);
  });
});

describe('WheelAccumulator', () => {
  it('accumulates pixel deltas into steps', () => {
    const wheel = new WheelAccumulator(100);
    expect(wheel.add(0, 60)).toEqual({ dx: 0, dy: 0 });
    expect(wheel.add(0, 60)).toEqual({ dx: 0, dy: 1 });
    expect(wheel.add(-250, 0)).toEqual({ dx: -2, dy: 0 });
  });

  it('scales line and page deltas', () => {
    const wheel = new WheelAccumulator();
    expect(wheel.add(0, 3, 1)).toEqual({ dx: 0, dy: 1 });
    expect(wheel.add(0, 2, 2)).toEqual({ dx: 0, dy: 2 });
  });
});

describe('MoveCoalescer', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends the first move at once and only the latest per interval', () => {
    vi.useFakeTimers();
    const sent: [number, number][] = [];
    const moves = new MoveCoalescer<number>((id, v) => sent.push([id, v]));
    moves.move(0, 1);
    moves.move(0, 2);
    moves.move(0, 3);
    moves.move(1, 9);
    expect(sent).toEqual([[0, 1]]);
    vi.advanceTimersByTime(MOVE_INTERVAL_MS);
    expect(sent).toEqual([
      [0, 1],
      [0, 3],
      [1, 9],
    ]);
    vi.advanceTimersByTime(MOVE_INTERVAL_MS * 2);
    moves.move(0, 4);
    expect(sent.at(-1)).toEqual([0, 4]);
    moves.dispose();
  });

  it('flushes a pending move before the pointer is released', () => {
    vi.useFakeTimers();
    const sent: number[] = [];
    const moves = new MoveCoalescer<number>((_, v) => sent.push(v));
    moves.move(0, 1);
    moves.move(0, 2);
    moves.flush(0);
    moves.flush(0);
    expect(sent).toEqual([1, 2]);
    moves.dispose();
    vi.advanceTimersByTime(MOVE_INTERVAL_MS);
    expect(sent).toEqual([1, 2]);
  });
});

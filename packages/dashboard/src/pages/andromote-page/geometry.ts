/** Screen geometry helpers for the remote view. */

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Largest rectangle with the video's aspect ratio that fits the container,
 * centered (object-fit: contain). Offsets are relative to the container.
 */
export const fitContain = (
  containerWidth: number,
  containerHeight: number,
  videoWidth: number,
  videoHeight: number
): Rect => {
  if (
    containerWidth <= 0 ||
    containerHeight <= 0 ||
    videoWidth <= 0 ||
    videoHeight <= 0
  ) {
    return { left: 0, top: 0, width: 0, height: 0 };
  }
  const scale = Math.min(
    containerWidth / videoWidth,
    containerHeight / videoHeight
  );
  const width = videoWidth * scale;
  const height = videoHeight * scale;
  return {
    left: (containerWidth - width) / 2,
    top: (containerHeight - height) / 2,
    width,
    height,
  };
};

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

/**
 * Normalizes a client point to 0..1 coordinates within the displayed video
 * rectangle. Points in the letterbox bars are clamped to the nearest edge;
 * `inside` tells whether the point hit the picture.
 */
export const normalizePoint = (
  clientX: number,
  clientY: number,
  rect: Rect
): { x: number; y: number; inside: boolean } => {
  if (rect.width <= 0 || rect.height <= 0) {
    return { x: 0, y: 0, inside: false };
  }
  const rx = (clientX - rect.left) / rect.width;
  const ry = (clientY - rect.top) / rect.height;
  return {
    x: Number(clamp01(rx).toFixed(5)),
    y: Number(clamp01(ry).toFixed(5)),
    inside: rx >= 0 && rx <= 1 && ry >= 0 && ry <= 1,
  };
};

/** Maps browser pointer ids to Android pointer ids 0..9. */
export class PointerSlots {
  private slots = new Map<number, number>();

  constructor(private readonly max = 10) {}

  acquire(pointerId: number): number | undefined {
    const existing = this.slots.get(pointerId);
    if (existing !== undefined) return existing;
    const used = new Set(this.slots.values());
    for (let id = 0; id < this.max; id++) {
      if (!used.has(id)) {
        this.slots.set(pointerId, id);
        return id;
      }
    }
    return undefined;
  }

  get(pointerId: number): number | undefined {
    return this.slots.get(pointerId);
  }

  release(pointerId: number): number | undefined {
    const id = this.slots.get(pointerId);
    this.slots.delete(pointerId);
    return id;
  }

  /** Releases every pointer and returns their Android ids. */
  releaseAll(): number[] {
    const ids = [...this.slots.values()];
    this.slots.clear();
    return ids;
  }

  get size() {
    return this.slots.size;
  }
}

/**
 * Converts wheel deltas into whole scroll steps, carrying fractions so
 * trackpads scroll smoothly. Positive dy scrolls down.
 */
export class WheelAccumulator {
  private x = 0;
  private y = 0;

  constructor(private readonly stepPixels = 100) {}

  add(
    deltaX: number,
    deltaY: number,
    deltaMode = 0
  ): { dx: number; dy: number } {
    // DOM_DELTA_LINE (1) and DOM_DELTA_PAGE (2) are already coarse steps.
    const factor =
      deltaMode === 0 ? 1 / this.stepPixels : deltaMode === 1 ? 1 / 3 : 1;
    this.x += deltaX * factor;
    this.y += deltaY * factor;
    const dx = Math.trunc(this.x);
    const dy = Math.trunc(this.y);
    this.x -= dx;
    this.y -= dy;
    return { dx, dy };
  }
}

export const MOVE_INTERVAL_MS = 40;

/**
 * Rate-limits pointer moves to one per pointer every `intervalMs` (latest
 * position wins), so fast mouse movement does not flood a slow link.
 * Pending moves are flushed before a pointer's up/cancel.
 */
export class MoveCoalescer<T> {
  private pending = new Map<number, T>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly send: (id: number, value: T) => void,
    private readonly intervalMs = MOVE_INTERVAL_MS
  ) {}

  move(id: number, value: T) {
    if (this.timer === undefined) {
      this.send(id, value);
      this.arm();
    } else {
      this.pending.set(id, value);
    }
  }

  /** Sends the pending move of `id` (call before its up/cancel). */
  flush(id: number) {
    const value = this.pending.get(id);
    if (value === undefined) return;
    this.pending.delete(id);
    this.send(id, value);
  }

  dispose() {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.pending.clear();
  }

  private arm() {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.pending.size === 0) return;
      const pending = this.pending;
      this.pending = new Map();
      pending.forEach((value, id) => this.send(id, value));
      this.arm();
    }, this.intervalMs);
  }
}

/**
 * Canvas geometry: rendered boxes (screen px) to template styles. Positions
 * are written in % of the parent box and sizes in em of the element's font
 * size, so they follow the widget's `fontScale` at any screen size.
 */

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Resize handles: which edges a handle moves. */
export const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'] as const;
export type Handle = (typeof HANDLES)[number];

const MIN_SIZE = 4;

/** The box after dragging by (dx, dy) screen px, moving it or one handle. */
export function dragBox(
  start: Box,
  handle: Handle | 'move',
  dx: number,
  dy: number
): Box {
  if (handle === 'move') {
    return { ...start, left: start.left + dx, top: start.top + dy };
  }
  let { left, top, width, height } = start;
  if (handle.indexOf('w') >= 0) {
    const w = Math.max(MIN_SIZE, width - dx);
    left += width - w;
    width = w;
  }
  if (handle.indexOf('e') >= 0) width = Math.max(MIN_SIZE, width + dx);
  if (handle.indexOf('n') >= 0) {
    const h = Math.max(MIN_SIZE, height - dy);
    top += height - h;
    height = h;
  }
  if (handle.indexOf('s') >= 0) height = Math.max(MIN_SIZE, height + dy);
  return { left, top, width, height };
}

const round = (value: number, digits = 2) => {
  const factor = Math.pow(10, digits);
  return Math.round(value * factor) / factor;
};

const pct = (value: number) => `${round(value)}%`;
const em = (value: number) => `${round(value)}em`;

/**
 * Style values for a box inside its parent box (both in screen px). `emPx` is
 * one em of the element on screen (its font size times the canvas scale).
 * Moves write only the position; resizes write position and size. Other
 * anchors (right, bottom, auto margins) are cleared.
 */
export function boxStyle(
  box: Box,
  parent: Box,
  emPx: number,
  handle: Handle | 'move'
): Record<string, string | undefined> {
  const style: Record<string, string | undefined> = {
    position: 'absolute',
    left: pct(((box.left - parent.left) / (parent.width || 1)) * 100),
    top: pct(((box.top - parent.top) / (parent.height || 1)) * 100),
    right: undefined,
    bottom: undefined,
    'margin-left': undefined,
    'margin-right': undefined,
    'margin-top': undefined,
    'margin-bottom': undefined,
  };
  if (handle !== 'move' && emPx > 0) {
    style.width = em(box.width / emPx);
    style.height = em(box.height / emPx);
  }
  return style;
}

/** A DOM rect relative to a container rect. */
export const relativeBox = (rect: Box, container: Box): Box => ({
  left: rect.left - container.left,
  top: rect.top - container.top,
  width: rect.width,
  height: rect.height,
});

/** One em of an element on screen: its font size scaled like the canvas. */
export function emOnScreen(element: HTMLElement): number {
  const rect = element.getBoundingClientRect();
  const fontSize = parseFloat(getComputedStyle(element).fontSize) || 16;
  const scale = element.offsetWidth ? rect.width / element.offsetWidth : 1;
  return fontSize * (scale || 1);
}

const LENGTH = /^(-?\d*\.?\d+)(%|em|rem|px|vw|vh)$/;
/** One arrow-key step per unit (Shift moves ten). */
const NUDGE_STEP: Record<string, number> = {
  '%': 0.5,
  em: 0.1,
  rem: 0.1,
  px: 1,
  vw: 0.5,
  vh: 0.5,
};

/**
 * Style values that move a node by (dx, dy) arrow-key steps, in the units
 * its offsets already use: `left`/`top`, or `right`/`bottom` (inverted) when
 * those anchor it. Null when the node has no offset to move along either axis.
 */
export function nudgeStyle(
  style: Record<string, unknown> | undefined,
  dx: number,
  dy: number,
  large = false
): Record<string, string> | null {
  const out: Record<string, string> = {};
  const shift = (keys: [string, string], delta: number) => {
    if (!delta) return;
    for (const [index, key] of keys.entries()) {
      const match = String(style?.[key] ?? '').match(LENGTH);
      if (!match) continue;
      const step = NUDGE_STEP[match[2]] * (large ? 10 : 1);
      const value = parseFloat(match[1]) + (index ? -delta : delta) * step;
      out[key] = `${round(value)}${match[2]}`;
      return;
    }
  };
  shift(['left', 'right'], dx);
  shift(['top', 'bottom'], dy);
  return Object.keys(out).length ? out : null;
}

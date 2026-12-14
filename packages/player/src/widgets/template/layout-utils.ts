/**
 * Utility functions for layout zone handling.
 * Separated from layout.tsx to allow testing without JSX dependencies.
 */

import type { LayoutZone } from '../../interfaces';

/**
 * CSS style properties interface - simplified version for utility functions.
 * Matches the subset needed for layout positioning.
 */
export interface LayoutStyle {
  position: 'absolute';
  width: string;
  height: string;
  top: string;
  left: string;
  'z-index': number;
}

/**
 * Rect defines the positioning of a container within the layout.
 * Values are typically percentages (e.g., "33.33%", "100%").
 */
export interface LayoutRect {
  width: string;
  height: string;
  top: string;
  left: string;
}

/**
 * CSS style properties interface for rect-to-style conversion.
 */
export interface RectStyle {
  position: 'absolute';
  width: string;
  height: string;
  top: string;
  left: string;
}

/** The rect keys a container renders, as CSS properties of the same name. */
const RECT_KEYS = ['width', 'height', 'top', 'left'] as const;

/**
 * Converts a rect object (with string percentages) to CSS style properties for
 * absolute positioning. Only the sides the rect sets override the container's
 * style.
 */
export function rectToStyle(rect: Partial<LayoutRect>): Partial<RectStyle> {
  const style: Partial<RectStyle> = { position: 'absolute' };
  for (const key of RECT_KEYS) {
    if (rect[key] != null) style[key] = rect[key];
  }
  return style;
}

/**
 * Converts a LayoutZone (from the visual editor) to CSS style properties.
 * Zone rect values are numeric percentages (0-100), converted to CSS percentage strings.
 * Also handles z-index for overlapping zones.
 */
export function zoneToStyle(zone: LayoutZone): LayoutStyle {
  return {
    position: 'absolute',
    width: `${zone.rect.width}%`,
    height: `${zone.rect.height}%`,
    top: `${zone.rect.y}%`,
    left: `${zone.rect.x}%`,
    'z-index': zone.zIndex,
  };
}

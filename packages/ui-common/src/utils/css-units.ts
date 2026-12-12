/**
 * CSS lengths and durations as `{ value, unit }`, and conversions between
 * units (used by `UnitInput`). Lengths convert through px, which needs the
 * element's font size for `em` and the reference box for `%`.
 */

export interface CssQuantity {
  value: number;
  unit: string;
}

/** What `em` and `%` are relative to, in px. */
export interface UnitContext {
  /** px per `em` (the element's font size). */
  fontSize?: number;
  /** px per 100% (the size of the box percentages refer to). */
  percentBase?: number;
}

const QUANTITY = /^\s*(-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)\s*([a-z%]*)\s*$/i;

/** `"1.5em"` → `{ value: 1.5, unit: 'em' }`; a number has `defaultUnit`. */
export function parseCssQuantity(
  input: string | number | null | undefined,
  defaultUnit = ''
): CssQuantity | null {
  if (typeof input === 'number') {
    return isFinite(input) ? { value: input, unit: defaultUnit } : null;
  }
  if (typeof input !== 'string') return null;
  const match = QUANTITY.exec(input);
  if (!match) return null;
  const value = parseFloat(match[1]);
  if (!isFinite(value)) return null;
  return { value, unit: match[2].toLowerCase() || defaultUnit };
}

/** Rounds away float noise (`0.1 + 0.2`) to at most `precision` decimals. */
export function roundQuantity(value: number, precision = 4): number {
  const factor = Math.pow(10, precision);
  const rounded = Math.round(value * factor) / factor;
  // Avoid "-0".
  return rounded === 0 ? 0 : rounded;
}

/** `{ value: 1.5, unit: 'em' }` → `"1.5em"`. */
export function formatCssQuantity(
  value: number,
  unit: string,
  precision = 4
): string {
  return `${roundQuantity(value, precision)}${unit}`;
}

const TIME_MS: Record<string, number> = { ms: 1, s: 1000 };

/** px per unit, or undefined when the context lacks what the unit needs. */
function pxPer(unit: string, context: UnitContext): number | undefined {
  switch (unit) {
    case 'px':
      return 1;
    case 'em':
      return context.fontSize;
    case '%':
      return context.percentBase === undefined
        ? undefined
        : context.percentBase / 100;
    default:
      return undefined;
  }
}

/**
 * `value` in `from` units expressed in `to` units, or null when they don't
 * convert (a length to a time, or a context value is missing or zero).
 */
export function convertCssQuantity(
  value: number,
  from: string,
  to: string,
  context: UnitContext = {}
): number | null {
  if (from === to) return value;
  if (from in TIME_MS && to in TIME_MS) {
    return (value * TIME_MS[from]) / TIME_MS[to];
  }
  const fromPx = pxPer(from, context);
  const toPx = pxPer(to, context);
  if (!fromPx || !toPx) return null;
  return (value * fromPx) / toPx;
}

/** A duration in seconds (`"300ms"` → 0.3, `2` with `defaultUnit` 's' → 2). */
export function toSeconds(
  input: string | number | null | undefined,
  defaultUnit: 'ms' | 's' = 's'
): number | null {
  const quantity = parseCssQuantity(input, defaultUnit);
  if (!quantity) return null;
  return convertCssQuantity(quantity.value, quantity.unit, 's');
}

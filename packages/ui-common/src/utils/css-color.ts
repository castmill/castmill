/**
 * CSS colours as RGBA (used by `ColorField`). Output is limited to what
 * Chrome 38 (legacy players) parses: `#rrggbb` for opaque colours and
 * `rgba(r, g, b, a)` otherwise, never `#rrggbbaa` or space-separated `rgb()`.
 */

export interface Rgba {
  /** 0-255 */
  r: number;
  g: number;
  b: number;
  /** 0-1 */
  a: number;
}

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));

const NAMED: Record<string, Rgba> = {
  transparent: { r: 0, g: 0, b: 0, a: 0 },
  black: { r: 0, g: 0, b: 0, a: 1 },
  white: { r: 255, g: 255, b: 255, a: 1 },
};

const hexPair = (hex: string) => parseInt(hex, 16);

function parseHex(hex: string): Rgba | null {
  if (!/^[0-9a-f]+$/i.test(hex)) return null;
  if (hex.length === 3 || hex.length === 4) {
    hex = hex
      .split('')
      .map((c) => c + c)
      .join('');
  }
  if (hex.length !== 6 && hex.length !== 8) return null;
  return {
    r: hexPair(hex.slice(0, 2)),
    g: hexPair(hex.slice(2, 4)),
    b: hexPair(hex.slice(4, 6)),
    a: hex.length === 8 ? hexPair(hex.slice(6, 8)) / 255 : 1,
  };
}

function channel(part: string, max: number): number | null {
  const percent = part.endsWith('%');
  const value = parseFloat(part);
  if (!isFinite(value)) return null;
  return clamp(percent ? (value / 100) * max : value, 0, max);
}

/**
 * Parses `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`, `rgb()`/`rgba()` (comma or
 * space separated, `/` alpha, percentages), `transparent`, `black` and
 * `white`. Returns null for anything else (other names, bindings).
 */
export function parseCssColor(input: unknown): Rgba | null {
  if (typeof input !== 'string') return null;
  const text = input.trim().toLowerCase();
  if (NAMED[text]) return { ...NAMED[text] };
  if (text[0] === '#') return parseHex(text.slice(1));

  const match = /^rgba?\(([^)]*)\)$/.exec(text);
  if (!match) return null;
  const parts = match[1]
    .replace(/\//g, ' ')
    .split(/[\s,]+/)
    .filter(Boolean);
  if (parts.length !== 3 && parts.length !== 4) return null;
  const [r, g, b] = parts.slice(0, 3).map((part) => channel(part, 255));
  const a = parts.length === 4 ? channel(parts[3], 1) : 1;
  if (r === null || g === null || b === null || a === null) return null;
  return { r: Math.round(r), g: Math.round(g), b: Math.round(b), a };
}

const hex2 = (value: number) => {
  const hex = Math.round(clamp(value, 0, 255)).toString(16);
  return hex.length === 1 ? '0' + hex : hex;
};

/** `#rrggbb` of the colour, ignoring alpha (what `<input type=color>` takes). */
export const rgbToHex = ({ r, g, b }: Pick<Rgba, 'r' | 'g' | 'b'>): string =>
  `#${hex2(r)}${hex2(g)}${hex2(b)}`;

/** The colour as Chrome 38-safe CSS: `#rrggbb`, or `rgba()` when translucent. */
export function formatCssColor(color: Rgba): string {
  const a = Math.round(clamp(color.a, 0, 1) * 100) / 100;
  if (a >= 1) return rgbToHex(color);
  const [r, g, b] = [color.r, color.g, color.b].map((v) =>
    Math.round(clamp(v, 0, 255))
  );
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

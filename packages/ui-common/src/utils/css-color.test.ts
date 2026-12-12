import { describe, expect, it } from 'vitest';

import { formatCssColor, parseCssColor, rgbToHex } from './css-color';

describe('css colours', () => {
  it.each([
    ['#f00', { r: 255, g: 0, b: 0, a: 1 }],
    ['#F008', { r: 255, g: 0, b: 0, a: 0x88 / 255 }],
    ['#336699', { r: 51, g: 102, b: 153, a: 1 }],
    ['#33669980', { r: 51, g: 102, b: 153, a: 128 / 255 }],
    ['rgb(1, 2, 3)', { r: 1, g: 2, b: 3, a: 1 }],
    ['rgba(1,2,3,0.5)', { r: 1, g: 2, b: 3, a: 0.5 }],
    ['rgb(1 2 3 / 25%)', { r: 1, g: 2, b: 3, a: 0.25 }],
    ['rgb(100%, 0%, 50%)', { r: 255, g: 0, b: 128, a: 1 }],
    ['rgba(300, -5, 3, 2)', { r: 255, g: 0, b: 3, a: 1 }],
    ['transparent', { r: 0, g: 0, b: 0, a: 0 }],
    [' White ', { r: 255, g: 255, b: 255, a: 1 }],
  ])('parses %s', (input, expected) => {
    expect(parseCssColor(input)).toEqual(expected);
  });

  it.each(['red', '#12345', 'rgb(1, 2)', 'hsl(0, 0%, 0%)', '', undefined, 4])(
    'refuses %s',
    (input) => {
      expect(parseCssColor(input)).toBeNull();
    }
  );

  it('formats opaque colours as hex and translucent ones as rgba()', () => {
    expect(formatCssColor({ r: 51, g: 102, b: 153, a: 1 })).toBe('#336699');
    expect(formatCssColor({ r: 51, g: 102, b: 153, a: 0.5 })).toBe(
      'rgba(51, 102, 153, 0.5)'
    );
    expect(formatCssColor({ r: 0, g: 0, b: 0, a: 0.333 })).toBe(
      'rgba(0, 0, 0, 0.33)'
    );
    expect(rgbToHex({ r: 1, g: 2, b: 300 })).toBe('#0102ff');
  });

  it('never outputs #rrggbbaa, which Chrome 38 does not parse', () => {
    const css = formatCssColor(parseCssColor('#33669980')!);
    expect(css).toBe('rgba(51, 102, 153, 0.5)');
    expect(css).not.toMatch(/^#[0-9a-f]{8}$/i);
  });
});

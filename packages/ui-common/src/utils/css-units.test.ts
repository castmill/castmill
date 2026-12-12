import { describe, expect, it } from 'vitest';

import {
  convertCssQuantity,
  formatCssQuantity,
  parseCssQuantity,
  roundQuantity,
  toSeconds,
} from './css-units';

describe('css units', () => {
  it('parses lengths and durations', () => {
    expect(parseCssQuantity('1.5em')).toEqual({ value: 1.5, unit: 'em' });
    expect(parseCssQuantity(' -.5 % ')).toEqual({ value: -0.5, unit: '%' });
    expect(parseCssQuantity('300MS')).toEqual({ value: 300, unit: 'ms' });
    expect(parseCssQuantity('2', 's')).toEqual({ value: 2, unit: 's' });
    expect(parseCssQuantity(4, 'em')).toEqual({ value: 4, unit: 'em' });
    expect(parseCssQuantity('auto')).toBeNull();
    expect(parseCssQuantity({ key: 'options.size' } as any)).toBeNull();
    expect(parseCssQuantity(NaN)).toBeNull();
  });

  it('formats without float noise', () => {
    expect(roundQuantity(0.1 + 0.2)).toBe(0.3);
    expect(roundQuantity(-0.00001)).toBe(0);
    expect(formatCssQuantity(1 / 3, 'em', 2)).toBe('0.33em');
  });

  it('converts durations and lengths through px', () => {
    expect(convertCssQuantity(1.5, 's', 'ms')).toBe(1500);
    expect(convertCssQuantity(250, 'ms', 's')).toBe(0.25);
    expect(
      convertCssQuantity(2, 'em', '%', { fontSize: 10, percentBase: 200 })
    ).toBe(10);
    expect(
      convertCssQuantity(50, '%', 'em', { fontSize: 10, percentBase: 40 })
    ).toBe(2);
    expect(convertCssQuantity(16, 'px', 'em', { fontSize: 8 })).toBe(2);
    expect(convertCssQuantity(3, 'em', 'em')).toBe(3);
  });

  it('refuses conversions without a context or between kinds', () => {
    expect(convertCssQuantity(2, 'em', '%', { fontSize: 10 })).toBeNull();
    expect(convertCssQuantity(2, 'em', 's')).toBeNull();
    expect(convertCssQuantity(2, 'em', 'px', { fontSize: 0 })).toBeNull();
  });

  it('reads durations in seconds', () => {
    expect(toSeconds('300ms')).toBe(0.3);
    expect(toSeconds(2)).toBe(2);
    expect(toSeconds(1500, 'ms')).toBe(1.5);
    expect(toSeconds('1em')).toBeNull();
    expect(toSeconds(undefined)).toBeNull();
  });
});

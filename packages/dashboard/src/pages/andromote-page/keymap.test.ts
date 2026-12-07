import { describe, expect, it } from 'vitest';
import {
  AndroidMeta,
  androidKeyCode,
  isPasteShortcut,
  isReleaseShortcut,
  mapKeyEvent,
  metaState,
  type KeyLike,
} from './keymap';

const key = (
  code: string,
  k: string,
  mods: Partial<KeyLike> = {}
): KeyLike => ({
  code,
  key: k,
  shiftKey: false,
  ctrlKey: false,
  altKey: false,
  metaKey: false,
  ...mods,
});

describe('andromote keymap', () => {
  it.each([
    ['Enter', 66],
    ['Backspace', 67],
    ['Delete', 112],
    ['Tab', 61],
    ['Escape', 111],
    ['ArrowUp', 19],
    ['ArrowDown', 20],
    ['ArrowLeft', 21],
    ['ArrowRight', 22],
    ['Home', 122],
    ['End', 123],
    ['PageUp', 92],
    ['PageDown', 93],
    ['Space', 62],
    ['KeyA', 29],
    ['KeyZ', 54],
    ['Digit0', 7],
    ['Digit9', 16],
    ['Numpad3', 147],
    ['F1', 131],
    ['F12', 142],
  ])('maps %s to %i', (code, expected) => {
    expect(androidKeyCode(code)).toBe(expected);
  });

  it('returns undefined for unknown codes', () => {
    expect(androidKeyCode('F13')).toBeUndefined();
    expect(androidKeyCode('Unidentified')).toBeUndefined();
  });

  it('computes meta state', () => {
    expect(metaState(key('KeyA', 'a'))).toBe(0);
    expect(
      metaState(
        key('KeyA', 'a', {
          shiftKey: true,
          ctrlKey: true,
          altKey: true,
          metaKey: true,
        })
      )
    ).toBe(
      AndroidMeta.SHIFT | AndroidMeta.CTRL | AndroidMeta.ALT | AndroidMeta.META
    );
  });

  it('sends printable characters as text', () => {
    expect(mapKeyEvent(key('KeyA', 'A', { shiftKey: true }))).toEqual({
      kind: 'text',
      text: 'A',
    });
    expect(mapKeyEvent(key('Digit2', '@', { altKey: true }))).toEqual({
      kind: 'text',
      text: '@',
    });
    // AltGr (ctrl+alt) still produces text.
    expect(
      mapKeyEvent(key('KeyE', '€', { ctrlKey: true, altKey: true }))
    ).toEqual({ kind: 'text', text: '€' });
    // Characters from keys without an Android code.
    expect(mapKeyEvent(key('IntlBackslash', '<', { ctrlKey: true }))).toEqual({
      kind: 'text',
      text: '<',
    });
  });

  it('sends special keys and shortcuts as key events', () => {
    expect(mapKeyEvent(key('Enter', 'Enter'))).toEqual({
      kind: 'key',
      code: 66,
      meta: 0,
    });
    expect(mapKeyEvent(key('Space', ' '))).toEqual({
      kind: 'key',
      code: 62,
      meta: 0,
    });
    expect(mapKeyEvent(key('KeyC', 'c', { ctrlKey: true }))).toEqual({
      kind: 'key',
      code: 31,
      meta: AndroidMeta.CTRL,
    });
  });

  it('ignores modifiers and unmapped non-printable keys', () => {
    expect(mapKeyEvent(key('ShiftLeft', 'Shift'))).toBeNull();
    expect(mapKeyEvent(key('AudioVolumeUp', 'AudioVolumeUp'))).toBeNull();
  });

  it('detects the release and paste shortcuts', () => {
    expect(
      isReleaseShortcut(
        key('ShiftLeft', 'Shift', {
          ctrlKey: true,
          altKey: true,
          shiftKey: true,
        })
      )
    ).toBe(true);
    expect(isReleaseShortcut(key('KeyA', 'a', { ctrlKey: true }))).toBe(false);
    expect(isPasteShortcut(key('KeyV', 'v', { ctrlKey: true }))).toBe(true);
    expect(isPasteShortcut(key('KeyV', 'v', { metaKey: true }))).toBe(true);
    expect(
      isPasteShortcut(key('KeyV', 'v', { ctrlKey: true, altKey: true }))
    ).toBe(false);
    expect(isPasteShortcut(key('KeyV', 'v'))).toBe(false);
  });
});

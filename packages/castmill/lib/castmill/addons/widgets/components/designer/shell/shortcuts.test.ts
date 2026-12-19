import { describe, expect, it } from 'vitest';

import { nudgeStyle } from '../canvas/geometry';
import { shortcutFor } from './shortcuts';

const press = (
  key: string,
  init: KeyboardEventInit = {},
  target: Element = document.body
) => {
  const event = new KeyboardEvent('keydown', { key, ...init });
  Object.defineProperty(event, 'target', { value: target });
  return shortcutFor(event);
};

const inside = (html: string, selector: string) => {
  const host = document.createElement('div');
  host.innerHTML = html;
  return host.querySelector(selector)!;
};

describe('shortcutFor', () => {
  it('maps the designer shortcuts', () => {
    expect(press('z', { ctrlKey: true })).toEqual({ kind: 'undo' });
    expect(press('Z', { metaKey: true, shiftKey: true })).toEqual({
      kind: 'redo',
    });
    expect(press('y', { ctrlKey: true })).toEqual({ kind: 'redo' });
    expect(press('d', { metaKey: true })).toEqual({ kind: 'duplicate' });
    expect(press('Delete')).toEqual({ kind: 'delete' });
    expect(press('Backspace')).toEqual({ kind: 'delete' });
    expect(press('Escape')).toEqual({ kind: 'deselect' });
    expect(press('ArrowLeft')).toEqual({
      kind: 'nudge',
      dx: -1,
      dy: 0,
      large: false,
    });
    expect(press('ArrowDown', { shiftKey: true })).toEqual({
      kind: 'nudge',
      dx: 0,
      dy: 1,
      large: true,
    });
    expect(press('a')).toBeNull();
    expect(press('s', { ctrlKey: true })).toBeNull();
  });

  it('leaves text fields and Alt chords alone', () => {
    const input = inside('<input />', 'input');
    expect(press('z', { ctrlKey: true }, input)).toBeNull();
    expect(press('Backspace', {}, input)).toBeNull();
    expect(press('ArrowUp', { altKey: true })).toBeNull();
  });

  it('lets the layers tree and other widgets keep their arrow keys', () => {
    const row = inside('<ul role="tree"><li role="treeitem"></li></ul>', 'li');
    expect(press('ArrowDown', {}, row)).toBeNull();
    expect(press('Escape', {}, row)).toBeNull();
    // Delete and duplicate act on the tree's selected row.
    expect(press('Delete', {}, row)).toEqual({ kind: 'delete' });
    expect(press('d', { ctrlKey: true }, row)).toEqual({ kind: 'duplicate' });
    const tab = inside('<div role="tablist"><button></button></div>', 'button');
    expect(press('ArrowRight', {}, tab)).toBeNull();
    expect(press('Delete', {}, tab)).toBeNull();
    expect(press('z', { ctrlKey: true }, tab)).toEqual({ kind: 'undo' });
  });
});

describe('nudgeStyle', () => {
  it('moves offsets in the units they use', () => {
    expect(nudgeStyle({ left: '5%', top: '2em' }, 1, 1)).toEqual({
      left: '5.5%',
      top: '2.1em',
    });
    expect(nudgeStyle({ left: '10px' }, -1, 0, true)).toEqual({
      left: '0px',
    });
  });

  it('moves right/bottom anchors the other way', () => {
    expect(nudgeStyle({ right: '4%', bottom: '1em' }, 1, -1)).toEqual({
      right: '3.5%',
      bottom: '1.1em',
    });
  });

  it('does nothing without an offset on the axis', () => {
    expect(nudgeStyle({ left: 'auto' }, 1, 0)).toBeNull();
    expect(nudgeStyle({ left: '5%' }, 0, 1)).toBeNull();
    expect(nudgeStyle(undefined, 1, 1)).toBeNull();
  });
});

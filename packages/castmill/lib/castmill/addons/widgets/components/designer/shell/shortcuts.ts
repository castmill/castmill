/** What a designer keyboard shortcut does. */
export type ShortcutAction =
  | { kind: 'undo' | 'redo' | 'delete' | 'duplicate' | 'deselect' }
  | { kind: 'nudge'; dx: number; dy: number; large: boolean };

/** Widgets whose own keyboard handling uses arrows (or that take typing). */
const OWN_KEYS =
  'input, textarea, select, [contenteditable="true"], [role="tree"], [role="tablist"], [role="menu"], [role="listbox"], [role="radiogroup"], [role="slider"], [role="toolbar"], [role="dialog"]';

const ARROWS: Record<string, [number, number]> = {
  arrowleft: [-1, 0],
  arrowright: [1, 0],
  arrowup: [0, -1],
  arrowdown: [0, 1],
};

/**
 * The designer shortcut for a key press, or null:
 * - Ctrl/Cmd+Z undo, Ctrl/Cmd+Shift+Z or Ctrl/Cmd+Y redo,
 * - Ctrl/Cmd+D duplicate, Delete/Backspace delete, Escape deselect,
 * - arrows nudge the selection (Shift: ten steps).
 *
 * Undo/redo work everywhere but text fields (they keep their own undo).
 * Editing keys are ignored inside widgets that handle keys themselves (the
 * layers tree, tabs, menus, dialogs...), except Delete and Ctrl/Cmd+D in the
 * tree, which act on its selected row. The canvas is always left-to-right,
 * so arrows are not mirrored in RTL.
 */
export function shortcutFor(event: KeyboardEvent): ShortcutAction | null {
  const target = event.target instanceof Element ? event.target : null;
  const typing = !!target?.closest(
    'input, textarea, select, [contenteditable="true"]'
  );
  if (typing || event.altKey) return null;
  const owned = !!target?.closest(OWN_KEYS);
  const inTree = !!target?.closest('[role="tree"]');
  const mod = event.metaKey || event.ctrlKey;
  const key = event.key.toLowerCase();

  if (mod && key === 'z') return { kind: event.shiftKey ? 'redo' : 'undo' };
  if (mod && key === 'y') return { kind: 'redo' };
  if (owned && !inTree) return null;
  if (mod && key === 'd') return { kind: 'duplicate' };
  if (mod) return null;
  if (key === 'delete' || key === 'backspace') return { kind: 'delete' };
  if (owned) return null;
  if (key === 'escape') return { kind: 'deselect' };
  const arrow = ARROWS[key];
  return arrow
    ? { kind: 'nudge', dx: arrow[0], dy: arrow[1], large: event.shiftKey }
    : null;
}

/**
 * Maps browser keyboard events to Android `KeyEvent` key codes and meta state.
 */

export const AndroidMeta = {
  SHIFT: 0x01 | 0x40, // META_SHIFT_ON | META_SHIFT_LEFT_ON
  ALT: 0x02 | 0x10, // META_ALT_ON | META_ALT_LEFT_ON
  CTRL: 0x1000 | 0x2000, // META_CTRL_ON | META_CTRL_LEFT_ON
  META: 0x10000 | 0x20000, // META_META_ON | META_META_LEFT_ON
} as const;

export const AndroidKeyCode = {
  ENTER: 66,
  DEL: 67,
  FORWARD_DEL: 112,
} as const;

const SPECIAL_CODES: Record<string, number> = {
  Enter: 66,
  NumpadEnter: 160,
  Backspace: 67,
  Delete: 112,
  Tab: 61,
  Escape: 111,
  ArrowUp: 19,
  ArrowDown: 20,
  ArrowLeft: 21,
  ArrowRight: 22,
  Home: 122,
  End: 123,
  PageUp: 92,
  PageDown: 93,
  Insert: 124,
  Space: 62,
  CapsLock: 115,
  ContextMenu: 82,
  Minus: 69,
  Equal: 70,
  BracketLeft: 71,
  BracketRight: 72,
  Backslash: 73,
  Semicolon: 74,
  Quote: 75,
  Slash: 76,
  Comma: 55,
  Period: 56,
  Backquote: 68,
};

/** Keys sent as key events even without modifiers. */
const ALWAYS_KEY = new Set([
  'Enter',
  'NumpadEnter',
  'Backspace',
  'Delete',
  'Tab',
  'Escape',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Insert',
  'Space',
  'ContextMenu',
]);

const MODIFIER_CODES = new Set([
  'ShiftLeft',
  'ShiftRight',
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'MetaLeft',
  'MetaRight',
  'OSLeft',
  'OSRight',
]);

/** Android key code for a `KeyboardEvent.code`, or undefined. */
export const androidKeyCode = (code: string): number | undefined => {
  if (code in SPECIAL_CODES) return SPECIAL_CODES[code];
  let match = /^Key([A-Z])$/.exec(code);
  if (match) return 29 + match[1].charCodeAt(0) - 65; // KEYCODE_A = 29
  match = /^Digit([0-9])$/.exec(code);
  if (match) return 7 + Number(match[1]); // KEYCODE_0 = 7
  match = /^Numpad([0-9])$/.exec(code);
  if (match) return 144 + Number(match[1]); // KEYCODE_NUMPAD_0 = 144
  match = /^F([1-9]|1[0-2])$/.exec(code);
  if (match) return 130 + Number(match[1]); // KEYCODE_F1 = 131
  return undefined;
};

export interface KeyLike {
  code: string;
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

export const metaState = (event: KeyLike): number =>
  (event.shiftKey ? AndroidMeta.SHIFT : 0) |
  (event.altKey ? AndroidMeta.ALT : 0) |
  (event.ctrlKey ? AndroidMeta.CTRL : 0) |
  (event.metaKey ? AndroidMeta.META : 0);

export type KeyAction =
  | { kind: 'text'; text: string }
  | { kind: 'key'; code: number; meta: number }
  | null;

/**
 * Printable characters are typed as text (layout-independent, handles
 * accents); special keys and shortcuts are sent as Android key events.
 */
export const mapKeyEvent = (event: KeyLike): KeyAction => {
  if (MODIFIER_CODES.has(event.code)) return null;
  const shortcut = event.ctrlKey || event.metaKey;
  // AltGr on Windows reports ctrl+alt; treat produced characters as text.
  const altGr = event.ctrlKey && event.altKey && !event.metaKey;

  if (!ALWAYS_KEY.has(event.code) && event.key.length === 1) {
    if (!shortcut || altGr) {
      return { kind: 'text', text: event.key };
    }
  }

  const code = androidKeyCode(event.code);
  if (code === undefined) {
    return event.key.length === 1 ? { kind: 'text', text: event.key } : null;
  }
  return { kind: 'key', code, meta: metaState(event) };
};

/** Ctrl+Alt+Shift releases the keyboard capture. */
export const isReleaseShortcut = (event: KeyLike) =>
  event.ctrlKey && event.altKey && event.shiftKey;

/** Browser paste shortcut: the paste event delivers the text instead. */
export const isPasteShortcut = (event: KeyLike) =>
  (event.ctrlKey || event.metaKey) && !event.altKey && event.code === 'KeyV';

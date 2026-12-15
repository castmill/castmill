import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@solidjs/testing-library';
import { createSignal } from 'solid-js';
import { RemoteScreen, type RemoteScreenHandle } from './remote-screen';

const pointer = (
  target: Element,
  type: string,
  init: {
    id?: number;
    x?: number;
    y?: number;
    button?: number;
    pointerType?: string;
  } = {}
) => {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: init.x ?? 50,
    clientY: init.y ?? 100,
    button: init.button ?? 0,
  });
  Object.defineProperties(event, {
    pointerId: { value: init.id ?? 1 },
    pointerType: { value: init.pointerType ?? 'touch' },
  });
  target.dispatchEvent(event);
  return event;
};

const key = (
  target: Element,
  type: 'keydown' | 'keyup',
  init: KeyboardEventInit & { keyCode?: number }
) => {
  const event = new KeyboardEvent(type, {
    bubbles: true,
    cancelable: true,
    ...init,
  });
  if (init.keyCode !== undefined) {
    Object.defineProperty(event, 'keyCode', { value: init.keyCode });
  }
  target.dispatchEvent(event);
  return event;
};

describe('RemoteScreen', () => {
  let send: ReturnType<typeof vi.fn>;
  let onNav: ReturnType<typeof vi.fn>;
  let onCapture: ReturnType<typeof vi.fn>;
  let handle: RemoteScreenHandle;
  let setEnabled: (value: boolean) => void;
  let setSize: (value: { width: number; height: number } | null) => void;

  const setup = () => {
    const [enabled, _setEnabled] = createSignal(true);
    const [size, _setSize] = createSignal<{
      width: number;
      height: number;
    } | null>({ width: 100, height: 200 });
    setEnabled = _setEnabled;
    setSize = _setSize;
    const result = render(() => (
      <RemoteScreen
        videoSize={size}
        enabled={enabled}
        send={send}
        onNav={onNav}
        onCanvas={(canvas) => {
          vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
            left: 0,
            top: 0,
            width: 100,
            height: 200,
            right: 100,
            bottom: 200,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          });
        }}
        onKeyboardCapture={onCapture}
        ref={(h) => (handle = h)}
        label="Screen"
        keyboardLabel="Keyboard"
      >
        <p>overlay</p>
      </RemoteScreen>
    ));
    const container = result.container.querySelector(
      '.andromote-screen'
    ) as HTMLDivElement;
    const canvas = result.getByRole('img', { name: 'Screen' });
    const textarea = result.getByLabelText('Keyboard') as HTMLTextAreaElement;
    return { ...result, container, canvas, textarea };
  };

  beforeEach(() => {
    send = vi.fn();
    onNav = vi.fn();
    onCapture = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('lays out the canvas letterboxed and renders the overlay', () => {
    const { container, canvas, getByText } = setup();
    Object.defineProperty(container, 'clientWidth', { value: 400 });
    Object.defineProperty(container, 'clientHeight', { value: 200 });
    window.dispatchEvent(new Event('resize'));
    expect(canvas.style.width).toBe('100px');
    expect(canvas.style.left).toBe('150px');
    expect(getByText('overlay')).toBeInTheDocument();

    setSize(null);
    expect(canvas.classList.contains('hidden')).toBe(true);
  });

  it('sends normalized multi-touch events', () => {
    const { container } = setup();
    pointer(container, 'pointerdown', { id: 7, x: 25, y: 50 });
    pointer(container, 'pointerdown', { id: 8, x: 50, y: 100 });
    pointer(container, 'pointermove', { id: 7, x: 75, y: 150 });
    pointer(container, 'pointermove', { id: 99 });
    pointer(container, 'pointerup', { id: 7, x: 75, y: 150 });
    pointer(container, 'pointercancel', { id: 8 });
    pointer(container, 'pointerup', { id: 8 });

    expect(send.mock.calls.map((c) => c[0])).toEqual([
      { t: 'touch', action: 'down', id: 0, x: 0.25, y: 0.25 },
      { t: 'touch', action: 'down', id: 1, x: 0.5, y: 0.5 },
      { t: 'touch', action: 'move', id: 0, x: 0.75, y: 0.75 },
      { t: 'touch', action: 'up', id: 0, x: 0.75, y: 0.75 },
      { t: 'touch', action: 'cancel', id: 1, x: 0.5, y: 0.5 },
    ]);
  });

  it('ignores presses outside the picture, disabled input and extra buttons', () => {
    const { container } = setup();
    pointer(container, 'pointerdown', { x: 150 });
    pointer(container, 'pointerdown', { pointerType: 'mouse', button: 1 });
    setEnabled(false);
    pointer(container, 'pointerdown', {});
    expect(send).not.toHaveBeenCalled();
  });

  it('maps right click to back and focuses the keyboard on mouse down', () => {
    const { container, textarea } = setup();
    const right = pointer(container, 'pointerdown', {
      pointerType: 'mouse',
      button: 2,
    });
    expect(onNav).toHaveBeenCalledWith('back');
    expect(right.defaultPrevented).toBe(true);

    pointer(container, 'pointerdown', { pointerType: 'mouse' });
    expect(document.activeElement).toBe(textarea);
    expect(onCapture).toHaveBeenCalledWith(true);
  });

  it('cancels active pointers when the window loses focus', () => {
    const { container } = setup();
    pointer(container, 'pointerdown', { id: 3 });
    window.dispatchEvent(new Event('blur'));
    expect(send).toHaveBeenLastCalledWith({
      t: 'touch',
      action: 'cancel',
      id: 0,
      x: 0,
      y: 0,
    });
  });

  it('sends wheel scrolls', () => {
    const { container } = setup();
    container.dispatchEvent(
      new WheelEvent('wheel', {
        deltaY: 250,
        clientX: 50,
        clientY: 100,
        cancelable: true,
      })
    );
    container.dispatchEvent(new WheelEvent('wheel', { deltaY: 10 }));
    expect(send.mock.calls.map((c) => c[0])).toEqual([
      { t: 'scroll', x: 0.5, y: 0.5, dx: 0, dy: 2 },
    ]);
    setEnabled(false);
    container.dispatchEvent(new WheelEvent('wheel', { deltaY: 500 }));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('sends printable keys as text and special keys as key events', () => {
    const { textarea } = setup();
    handle.focusKeyboard();
    const typed = key(textarea, 'keydown', { code: 'KeyA', key: 'a' });
    expect(typed.defaultPrevented).toBe(true);
    key(textarea, 'keydown', { code: 'Enter', key: 'Enter' });
    key(textarea, 'keyup', { code: 'Enter', key: 'Enter' });
    key(textarea, 'keyup', { code: 'KeyQ', key: 'q' });
    key(textarea, 'keydown', { code: 'ShiftLeft', key: 'Shift' });
    expect(send.mock.calls.map((c) => c[0])).toEqual([
      { t: 'text', text: 'a' },
      { t: 'key', action: 'down', code: 66, meta: 0 },
      { t: 'key', action: 'up', code: 66, meta: 0 },
    ]);
  });

  it('lets paste shortcuts and IME keys through', () => {
    const { textarea } = setup();
    const paste = key(textarea, 'keydown', {
      code: 'KeyV',
      key: 'v',
      ctrlKey: true,
    });
    expect(paste.defaultPrevented).toBe(false);
    key(textarea, 'keydown', { code: 'KeyA', key: 'Process', keyCode: 229 });
    expect(send).not.toHaveBeenCalled();
  });

  it('prevents defaults but sends nothing while disabled', () => {
    const { textarea } = setup();
    setEnabled(false);
    const event = key(textarea, 'keydown', { code: 'Tab', key: 'Tab' });
    expect(event.defaultPrevented).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });

  it('releases the keyboard with Ctrl+Alt+Shift and lifts held keys', () => {
    const { textarea } = setup();
    handle.focusKeyboard();
    key(textarea, 'keydown', { code: 'ArrowUp', key: 'ArrowUp' });
    key(textarea, 'keydown', {
      code: 'ShiftLeft',
      key: 'Shift',
      ctrlKey: true,
      altKey: true,
      shiftKey: true,
    });
    expect(document.activeElement).not.toBe(textarea);
    expect(onCapture).toHaveBeenLastCalledWith(false);
    expect(send).toHaveBeenLastCalledWith({
      t: 'key',
      action: 'up',
      code: 19,
      meta: 0,
    });

    handle.focusKeyboard();
    handle.releaseKeyboard();
    expect(document.activeElement).not.toBe(textarea);
  });

  it('handles soft keyboard input events', () => {
    const { textarea } = setup();
    const input = (inputType: string, data: string | null = null) =>
      textarea.dispatchEvent(
        new InputEvent('beforeinput', {
          bubbles: true,
          cancelable: true,
          inputType,
          data,
        })
      );
    input('insertText', 'é');
    input('insertText');
    input('insertLineBreak');
    input('deleteContentBackward');
    input('deleteContentForward');
    input('formatBold');

    textarea.value = 'xy';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    expect(textarea.value).toBe('');

    expect(send.mock.calls.map((c) => c[0])).toEqual([
      { t: 'text', text: 'é' },
      { t: 'key', action: 'down', code: 66, meta: 0 },
      { t: 'key', action: 'up', code: 66, meta: 0 },
      { t: 'key', action: 'down', code: 67, meta: 0 },
      { t: 'key', action: 'up', code: 67, meta: 0 },
      { t: 'key', action: 'down', code: 112, meta: 0 },
      { t: 'key', action: 'up', code: 112, meta: 0 },
      { t: 'text', text: 'xy' },
    ]);
  });

  it('sends composed IME text once composition ends', () => {
    const { textarea } = setup();
    textarea.dispatchEvent(
      new CompositionEvent('compositionstart', { bubbles: true })
    );
    textarea.value = 'ni';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    textarea.dispatchEvent(
      new InputEvent('beforeinput', {
        bubbles: true,
        inputType: 'insertText',
        data: 'n',
      })
    );
    key(textarea, 'keydown', { code: 'KeyN', key: 'n' });
    expect(send).not.toHaveBeenCalled();
    textarea.dispatchEvent(
      new CompositionEvent('compositionend', { bubbles: true, data: '你' })
    );
    expect(send).toHaveBeenCalledWith({ t: 'text', text: '你' });
    expect(textarea.value).toBe('');
  });

  it('sends pasted text', () => {
    const { textarea } = setup();
    const paste = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', {
      value: { getData: () => 'pasted' },
    });
    textarea.dispatchEvent(paste);
    expect(paste.defaultPrevented).toBe(true);
    expect(send).toHaveBeenCalledWith({ t: 'text', text: 'pasted' });

    const empty = new Event('paste', { bubbles: true, cancelable: true });
    textarea.dispatchEvent(empty);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

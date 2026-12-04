import {
  Component,
  createEffect,
  createSignal,
  JSX,
  on,
  onCleanup,
  onMount,
  Show,
} from 'solid-js';
import type { ControlMessage, NavAction } from './protocol';
import {
  fitContain,
  MoveCoalescer,
  normalizePoint,
  PointerSlots,
  Rect,
  WheelAccumulator,
} from './geometry';
import {
  AndroidKeyCode,
  androidKeyCode,
  isPasteShortcut,
  isReleaseShortcut,
  mapKeyEvent,
  metaState,
} from './keymap';

export interface RemoteScreenHandle {
  /** Focuses the keyboard capture (opens the on-screen keyboard on touch devices). */
  focusKeyboard: () => void;
  releaseKeyboard: () => void;
}

export interface RemoteScreenProps {
  /** Video dimensions, or null before the first VIDEO_CONFIG. */
  videoSize: () => { width: number; height: number } | null;
  /** Input is only sent while the device is connected. */
  enabled: () => boolean;
  send: (message: ControlMessage) => void;
  onNav: (action: NavAction) => void;
  onCanvas: (canvas: HTMLCanvasElement) => void;
  onKeyboardCapture?: (captured: boolean) => void;
  ref?: (handle: RemoteScreenHandle) => void;
  label: string;
  keyboardLabel: string;
  children?: JSX.Element;
}

/**
 * Letterboxed remote screen: renders the video canvas and turns pointer,
 * wheel and keyboard input into Andromote CONTROL messages.
 */
export const RemoteScreen: Component<RemoteScreenProps> = (props) => {
  let container!: HTMLDivElement;
  let canvas!: HTMLCanvasElement;
  let capture!: HTMLTextAreaElement;
  const [box, setBox] = createSignal<Rect>({
    left: 0,
    top: 0,
    width: 0,
    height: 0,
  });
  const slots = new PointerSlots();
  const wheel = new WheelAccumulator();
  const pressedKeys = new Map<number, number>();
  let composing = false;

  const layout = () => {
    const size = props.videoSize();
    if (!container || !size) return;
    setBox(
      fitContain(
        container.clientWidth,
        container.clientHeight,
        size.width,
        size.height
      )
    );
  };

  const point = (clientX: number, clientY: number) => {
    const r = canvas.getBoundingClientRect();
    return normalizePoint(clientX, clientY, {
      left: r.left,
      top: r.top,
      width: r.width,
      height: r.height,
    });
  };

  const sendTouch = (
    action: 'down' | 'move' | 'up' | 'cancel',
    id: number,
    event: { clientX: number; clientY: number }
  ) => {
    const { x, y } = point(event.clientX, event.clientY);
    props.send({ t: 'touch', action, id, x, y });
  };

  const moves = new MoveCoalescer<{ x: number; y: number }>((id, { x, y }) =>
    props.send({ t: 'touch', action: 'move', id, x, y })
  );

  const cancelPointers = () => {
    slots.releaseAll().forEach((id) => {
      moves.flush(id);
      props.send({ t: 'touch', action: 'cancel', id, x: 0, y: 0 });
    });
  };

  const onPointerDown = (event: PointerEvent) => {
    if (!props.enabled()) return;
    if (event.pointerType === 'mouse') {
      if (event.button === 2) {
        event.preventDefault();
        props.onNav('back');
        return;
      }
      if (event.button !== 0) return;
    }
    const target = point(event.clientX, event.clientY);
    if (!target.inside) return;
    const id = slots.acquire(event.pointerId);
    if (id === undefined) return;
    event.preventDefault();
    try {
      container.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic events have no active pointer.
    }
    if (event.pointerType === 'mouse') capture.focus({ preventScroll: true });
    props.send({ t: 'touch', action: 'down', id, x: target.x, y: target.y });
  };

  const onPointerMove = (event: PointerEvent) => {
    const id = slots.get(event.pointerId);
    if (id === undefined) return;
    event.preventDefault();
    moves.move(id, point(event.clientX, event.clientY));
  };

  const onPointerEnd = (event: PointerEvent) => {
    const id = slots.release(event.pointerId);
    if (id === undefined) return;
    moves.flush(id);
    sendTouch(event.type === 'pointercancel' ? 'cancel' : 'up', id, event);
  };

  const onWheel = (event: WheelEvent) => {
    if (!props.enabled()) return;
    event.preventDefault();
    const target = point(event.clientX, event.clientY);
    const { dx, dy } = wheel.add(event.deltaX, event.deltaY, event.deltaMode);
    if (dx || dy) {
      props.send({ t: 'scroll', x: target.x, y: target.y, dx, dy });
    }
  };

  const sendText = (text: string) => {
    if (text && props.enabled()) props.send({ t: 'text', text });
  };

  const sendKey = (code: number, meta = 0) => {
    if (!props.enabled()) return;
    props.send({ t: 'key', action: 'down', code, meta });
    props.send({ t: 'key', action: 'up', code, meta });
  };

  const releaseKeys = () => {
    pressedKeys.forEach((meta, code) =>
      props.send({ t: 'key', action: 'up', code, meta })
    );
    pressedKeys.clear();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (isReleaseShortcut(event)) {
      event.preventDefault();
      capture.blur();
      return;
    }
    if (composing || event.isComposing || event.keyCode === 229) return;
    if (isPasteShortcut(event)) return;
    const action = mapKeyEvent(event);
    if (!action) return;
    event.preventDefault();
    if (!props.enabled()) return;
    if (action.kind === 'text') {
      sendText(action.text);
    } else {
      pressedKeys.set(action.code, action.meta);
      props.send({
        t: 'key',
        action: 'down',
        code: action.code,
        meta: action.meta,
      });
    }
  };

  const onKeyUp = (event: KeyboardEvent) => {
    const code = androidKeyCode(event.code);
    if (code === undefined || !pressedKeys.has(code)) return;
    event.preventDefault();
    pressedKeys.delete(code);
    props.send({ t: 'key', action: 'up', code, meta: metaState(event) });
  };

  // Soft keyboards report most input through beforeinput/input.
  const onBeforeInput = (event: InputEvent) => {
    if (composing || event.isComposing) return;
    switch (event.inputType) {
      case 'insertText':
        if (event.data) {
          event.preventDefault();
          sendText(event.data);
        }
        break;
      case 'insertLineBreak':
      case 'insertParagraph':
        event.preventDefault();
        sendKey(AndroidKeyCode.ENTER);
        break;
      case 'deleteContentBackward':
        event.preventDefault();
        sendKey(AndroidKeyCode.DEL);
        break;
      case 'deleteContentForward':
        event.preventDefault();
        sendKey(AndroidKeyCode.FORWARD_DEL);
        break;
    }
  };

  const onInput = () => {
    if (composing) return;
    const value = capture.value;
    capture.value = '';
    sendText(value);
  };

  const onCompositionEnd = (event: CompositionEvent) => {
    composing = false;
    capture.value = '';
    sendText(event.data);
  };

  const onPaste = (event: ClipboardEvent) => {
    event.preventDefault();
    sendText(event.clipboardData?.getData('text/plain') ?? '');
  };

  onMount(() => {
    props.onCanvas(canvas);
    props.ref?.({
      focusKeyboard: () => capture.focus({ preventScroll: true }),
      releaseKeyboard: () => capture.blur(),
    });
    // Wheel must be non-passive to stop the page from scrolling.
    container.addEventListener('wheel', onWheel, { passive: false });
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(layout);
      observer.observe(container);
    }
    window.addEventListener('resize', layout);
    window.addEventListener('blur', cancelPointers);
    onCleanup(() => {
      moves.dispose();
      container.removeEventListener('wheel', onWheel);
      observer?.disconnect();
      window.removeEventListener('resize', layout);
      window.removeEventListener('blur', cancelPointers);
    });
  });

  // Re-layout whenever the video size changes (rotation, quality).
  createEffect(on(props.videoSize, layout));

  return (
    <div
      ref={container}
      class="andromote-screen"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onContextMenu={(event) => event.preventDefault()}
    >
      <canvas
        ref={canvas}
        class="andromote-canvas"
        role="img"
        aria-label={props.label}
        classList={{ hidden: !props.videoSize() }}
        style={{
          left: `${box().left}px`,
          top: `${box().top}px`,
          width: `${box().width}px`,
          height: `${box().height}px`,
        }}
      />
      <textarea
        ref={capture}
        class="andromote-keyboard-capture"
        aria-label={props.keyboardLabel}
        autocomplete="off"
        autocapitalize="off"
        spellcheck={false}
        onKeyDown={onKeyDown}
        onKeyUp={onKeyUp}
        onBeforeInput={onBeforeInput}
        onInput={onInput}
        onCompositionStart={() => (composing = true)}
        onCompositionEnd={onCompositionEnd}
        onPaste={onPaste}
        onFocus={() => props.onKeyboardCapture?.(true)}
        onBlur={() => {
          releaseKeys();
          props.onKeyboardCapture?.(false);
        }}
      />
      <Show when={props.children}>{props.children}</Show>
    </div>
  );
};

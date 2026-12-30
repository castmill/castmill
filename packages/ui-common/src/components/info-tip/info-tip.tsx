/** @jsxImportSource solid-js */
import {
  createEffect,
  createSignal,
  createUniqueId,
  onCleanup,
} from 'solid-js';
import { Portal } from 'solid-js/web';
import { BsInfoCircle } from 'solid-icons/bs';
import styles from './info-tip.module.scss';

export const InfoTip = (props: { label: string; text: string }) => {
  const id = createUniqueId();
  const [open, setOpen] = createSignal(false);
  const [buttonRef, setButtonRef] = createSignal<HTMLButtonElement>();
  const [tipRef, setTipRef] = createSignal<HTMLSpanElement>();
  let wasOpen = false;
  const close = () => setOpen(false);
  const leave = (event: PointerEvent) => {
    if (event.pointerType !== 'mouse') return;
    const next = event.relatedTarget;
    if (
      next instanceof Node &&
      (buttonRef()?.contains(next) || tipRef()?.contains(next))
    )
      return;
    close();
  };

  createEffect(() => {
    if (!open()) return;
    const button = buttonRef();
    const tip = tipRef();
    if (!button || !tip) return;
    const rect = button.getBoundingClientRect();
    const margin = parseFloat(getComputedStyle(tip).fontSize);
    const left = rect.left + (rect.width - tip.offsetWidth) / 2;
    tip.style.left = `${Math.max(margin, Math.min(left, window.innerWidth - tip.offsetWidth - margin))}px`;
    tip.style.top = `${rect.bottom + tip.offsetHeight + margin < window.innerHeight ? rect.bottom : Math.max(margin, rect.top - tip.offsetHeight)}px`;
    const outside = (event: PointerEvent) => {
      if (
        !button.contains(event.target as Node) &&
        !tip.contains(event.target as Node)
      )
        close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
      }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape, true);
    document.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    onCleanup(() => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape, true);
      document.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    });
  });

  return (
    <span class={styles.root} onPointerLeave={leave}>
      <button
        ref={setButtonRef}
        type="button"
        aria-label={props.label}
        aria-describedby={id}
        onPointerEnter={(event) => {
          if (event.pointerType === 'mouse') setOpen(true);
        }}
        onPointerDown={(event) => {
          wasOpen = event.pointerType !== 'mouse' && open();
        }}
        onFocus={() => setOpen(true)}
        onBlur={close}
        onClick={(event) => setOpen(event.detail === 0 ? !open() : !wasOpen)}
      >
        <BsInfoCircle aria-hidden="true" />
      </button>
      <Portal
        mount={buttonRef()?.closest('[data-drawer-panel]') ?? document.body}
      >
        <span
          ref={setTipRef}
          id={id}
          role="tooltip"
          hidden={!open()}
          class={styles.tip}
          onPointerLeave={leave}
        >
          {props.text}
        </span>
      </Portal>
    </span>
  );
};

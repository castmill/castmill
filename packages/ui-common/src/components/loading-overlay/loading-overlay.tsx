/** @jsxImportSource solid-js */
import { Component, Show } from 'solid-js';
import styles from './loading-overlay.module.scss';

interface LoadingOverlayProps {
  show: boolean;
  /** Announced to assistive technology while loading (e.g. "Loading…"). */
  label?: string;
}

export const LoadingOverlay: Component<LoadingOverlayProps> = (props) => {
  return (
    <Show when={props.show}>
      <div
        class={styles.loadingOverlay}
        role={props.label ? 'status' : undefined}
        aria-label={props.label}
      >
        <div class={styles.spinner}></div>
      </div>
    </Show>
  );
};

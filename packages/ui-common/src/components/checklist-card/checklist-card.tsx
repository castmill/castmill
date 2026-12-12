/** @jsxImportSource solid-js */

import { For, JSX, Show, createUniqueId } from 'solid-js';
import { BsCheckCircleFill, BsCircle, BsX } from 'solid-icons/bs';

import styles from './checklist-card.module.scss';

export interface ChecklistItem {
  id: string;
  label: JSX.Element;
  done: boolean;
  /** Takes the user to the step (e.g. opens the right panel). */
  action?: () => void;
}

export interface ChecklistCardLabels {
  /** Accessible name of the dismiss button. */
  dismiss: string;
  /** Announced after a finished step's label, e.g. "done". */
  done: string;
  /** Progress text, e.g. "2 of 4 done". */
  progress: (done: number, total: number) => string;
}

export interface ChecklistCardProps {
  title: JSX.Element;
  items: ChecklistItem[];
  labels: ChecklistCardLabels;
  /** Hides the card; the caller remembers it. */
  onDismiss: () => void;
  class?: string;
}

/**
 * A dismissible "getting started" card: a short list of steps with their
 * progress. Steps with an `action` are buttons that take the user there.
 */
export const ChecklistCard = (props: ChecklistCardProps) => {
  const titleId = createUniqueId();
  const doneCount = () => props.items.filter((item) => item.done).length;
  const percent = () =>
    props.items.length ? (doneCount() / props.items.length) * 100 : 0;

  return (
    <section
      class={`${styles.card} ${props.class ?? ''}`}
      aria-labelledby={titleId}
      data-checklist-card=""
    >
      <header class={styles.header}>
        <div class={styles.heading}>
          <h3 id={titleId}>{props.title}</h3>
          <p class={styles.progress} aria-live="polite">
            {props.labels.progress(doneCount(), props.items.length)}
          </p>
        </div>
        <button
          type="button"
          class={styles.dismiss}
          aria-label={props.labels.dismiss}
          title={props.labels.dismiss}
          onClick={() => props.onDismiss()}
        >
          <BsX aria-hidden="true" />
        </button>
      </header>
      <div class={styles.bar} aria-hidden="true">
        <span style={{ width: `${percent()}%` }} />
      </div>
      <ol class={styles.items}>
        <For each={props.items}>
          {(item) => {
            const content = () => (
              <>
                <span class={styles.mark} aria-hidden="true">
                  <Show when={item.done} fallback={<BsCircle />}>
                    <BsCheckCircleFill />
                  </Show>
                </span>
                <span class={styles.label}>{item.label}</span>
                <Show when={item.done}>
                  <span class={styles.hidden}>{props.labels.done}</span>
                </Show>
              </>
            );
            return (
              <li class={styles.item} data-done={item.done ? '' : undefined}>
                <Show
                  when={item.action}
                  fallback={<div class={styles.step}>{content()}</div>}
                >
                  {(action) => (
                    <button
                      type="button"
                      class={styles.step}
                      onClick={() => action()()}
                    >
                      {content()}
                    </button>
                  )}
                </Show>
              </li>
            );
          }}
        </For>
      </ol>
    </section>
  );
};

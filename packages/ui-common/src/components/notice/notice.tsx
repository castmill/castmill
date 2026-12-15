/** @jsxImportSource solid-js */

import { ParentComponent, splitProps, JSX } from 'solid-js';
import { Dynamic } from 'solid-js/web';
import type { IconTypes } from 'solid-icons';
import {
  BsExclamationTriangle,
  BsInfoCircle,
  BsXOctagon,
} from 'solid-icons/bs';

import styles from './notice.module.scss';

export type NoticeTone = 'info' | 'warning' | 'error';

const ICONS: Record<NoticeTone, IconTypes> = {
  info: BsInfoCircle,
  warning: BsExclamationTriangle,
  error: BsXOctagon,
};

export interface NoticeProps extends JSX.HTMLAttributes<HTMLDivElement> {
  tone: NoticeTone;
  /** Replaces the tone's icon, e.g. a "wifi off" icon for an offline device. */
  icon?: IconTypes;
}

/**
 * A tinted message inside a card or form: information, a warning, or an
 * error. Errors are announced at once (`role="alert"`), others politely.
 */
export const Notice: ParentComponent<NoticeProps> = (props) => {
  const [local, rest] = splitProps(props, [
    'tone',
    'icon',
    'class',
    'children',
  ]);
  return (
    <div
      role={local.tone === 'error' ? 'alert' : 'status'}
      {...rest}
      class={`${styles.notice} ${local.class ?? ''}`}
      data-tone={local.tone}
      data-notice=""
    >
      <span class={styles.icon} aria-hidden="true">
        <Dynamic component={local.icon ?? ICONS[local.tone]} />
      </span>
      <div class={styles.body}>{local.children}</div>
    </div>
  );
};

import { Accessor, createEffect, createSignal, on } from 'solid-js';

import type { DocChange } from '../store/draft-store';

export const CHECKLIST_STEPS = [
  'content',
  'option',
  'portrait',
  'publish',
] as const;
export type ChecklistStep = (typeof CHECKLIST_STEPS)[number];

interface ChecklistState {
  dismissed?: boolean;
  done?: Partial<Record<ChecklistStep, boolean>>;
}

const storageKey = (widgetId: number) =>
  `castmill.widgetDesigner.checklist.${widgetId}`;

// Browser storage can be missing or throw (private windows, blocked storage).
const read = (widgetId: number): ChecklistState => {
  try {
    return JSON.parse(localStorage.getItem(storageKey(widgetId)) || '{}');
  } catch {
    return {};
  }
};

const write = (widgetId: number, state: ChecklistState) => {
  try {
    localStorage.setItem(storageKey(widgetId), JSON.stringify(state));
  } catch {
    // Not remembered: the card comes back next time.
  }
};

const CONTENT_KEY = /^#[^/]+\/opts(\/|$)/;

/**
 * The getting-started checklist of a widget, remembered per viewer: steps
 * are ticked off by what the user does here (edit a node's content, add an
 * option, preview portrait, publish) and the card can be dismissed.
 */
export function createChecklist(options: {
  widgetId: number;
  change: Accessor<DocChange>;
  shape: Accessor<string>;
  published: Accessor<boolean>;
}) {
  const initial = read(options.widgetId);
  const [dismissed, setDismissed] = createSignal(!!initial.dismissed);
  const [done, setDone] = createSignal<Partial<Record<ChecklistStep, boolean>>>(
    initial.done || {}
  );

  const save = () =>
    write(options.widgetId, { dismissed: dismissed(), done: done() });

  const mark = (step: ChecklistStep) => {
    if (done()[step]) return;
    setDone({ ...done(), [step]: true });
    save();
  };

  createEffect(
    on(options.change, (change) => {
      if (change.source !== 'local') return;
      if (change.touched.some((key) => CONTENT_KEY.test(key))) mark('content');
      if (change.touched.some((key) => key.indexOf('/options_schema') === 0))
        mark('option');
    })
  );
  createEffect(() => options.shape() === '9:16' && mark('portrait'));
  createEffect(() => options.published() && mark('publish'));

  return {
    dismissed,
    done: (step: ChecklistStep) => !!done()[step],
    dismiss() {
      setDismissed(true);
      save();
    },
  };
}

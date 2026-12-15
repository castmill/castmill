import type { ColorFieldLabels } from '@castmill/ui-common';
import { setAt } from '../model/node-ops';
import type { NodeEntry } from '../model/tree';
import type { Draft, DraftOp } from '../model/types';

/** What every inspector section works with. */
export interface InspectorContext {
  t: (key: string, params?: Record<string, unknown>) => string;
  draft: Draft;
  entry: NodeEntry;
  /** Sends one edit (one undo step; `coalesce` merges typing into one). */
  edit: (ops: DraftOp[], coalesce?: string) => void;
  /** Selects another node (after wrapping a node in a group). */
  select: (id: string) => void;
}

export const nodePath = (ctx: InspectorContext, sub: string) =>
  `node:${ctx.entry.id}/${sub}`;

/** Sets one property of the node; typing in the same field coalesces. */
export const setProp = (ctx: InspectorContext, sub: string, value: unknown) =>
  ctx.edit(setAt(ctx.draft, nodePath(ctx, sub), value), nodePath(ctx, sub));

export const colorLabels = (t: InspectorContext['t']): ColorFieldLabels => ({
  picker: t('widgets.designer.color.picker'),
  opacity: t('widgets.designer.color.opacity'),
  value: t('widgets.designer.color.value'),
});

/** Swatches offered by colour fields. */
export const SWATCHES = [
  '#ffffff',
  '#0f172a',
  '#e2e8f0',
  '#38bdf8',
  '#22c55e',
  '#f59e0b',
  '#ef4444',
  'rgba(0, 0, 0, 0.5)',
];

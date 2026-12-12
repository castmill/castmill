import { pointer, templateNodes } from '@castmill/player/lint';
import type { DraftDocument, TemplateNode } from './types';

/** Component types whose single child is `component` (not `components`). */
export const SINGLE_CHILD_TYPES = ['paginated-list', 'list', 'scroller'];

export interface NodeEntry {
  node: TemplateNode;
  id: string;
  /** Segments from the document root (`['template', ...]`). */
  segs: string[];
  parentId: string | null;
  /** Index in the parent's `components` (0 for a single `component`). */
  index: number;
  depth: number;
}

/** The template's nodes by `$id`, in traversal order. */
export function indexNodes(template: unknown): Map<string, NodeEntry> {
  const entries = templateNodes(template);
  const byPath = new Map<string, NodeEntry>();
  const out = new Map<string, NodeEntry>();
  for (const { segs, node } of entries) {
    const id = typeof node.$id === 'string' ? node.$id : pointer(segs);
    const parentSegs =
      segs[segs.length - 1] === 'component'
        ? segs.slice(0, -1)
        : segs.slice(0, -2);
    const parent =
      segs.length > 1 ? byPath.get(pointer(parentSegs)) : undefined;
    const last = segs[segs.length - 1];
    const entry: NodeEntry = {
      node: node as TemplateNode,
      id,
      segs,
      parentId: parent ? parent.id : null,
      index: last === 'component' || segs.length === 1 ? 0 : Number(last),
      depth: parent ? parent.depth + 1 : 0,
    };
    byPath.set(pointer(segs), entry);
    out.set(id, entry);
  }
  return out;
}

export const childrenOf = (node: TemplateNode): TemplateNode[] =>
  Array.isArray(node.components)
    ? node.components
    : node.component
      ? [node.component]
      : [];

/** Whether a node can take (another) child. */
export const acceptsChildren = (node: TemplateNode): boolean =>
  node.type === 'group' ||
  (SINGLE_CHILD_TYPES.indexOf(node.type) >= 0 && !node.component);

const isMap = (value: unknown): value is Record<string, any> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * A path for segments that keeps pointing at the same place when other nodes
 * move: relative to the deepest template node with an `$id`
 * (`node:<id>/style/color`), else a JSON pointer.
 */
export function addressOf(doc: DraftDocument, segs: string[]): string {
  if (segs[0] !== 'template') return pointer(segs);
  let node: any = doc.template;
  let best: { id: string; depth: number } | null =
    isMap(node) && typeof node.$id === 'string'
      ? { id: node.$id, depth: 1 }
      : null;
  for (let i = 1; i < segs.length && node !== undefined; i++) {
    node = node === null ? undefined : node[segs[i] as any];
    // A node sits at `components/<n>` or `component`.
    const isNodeSlot =
      (segs[i - 1] === 'components' && /^\d+$/.test(segs[i])) ||
      segs[i] === 'component';
    if (isNodeSlot && isMap(node) && typeof node.$id === 'string') {
      best = { id: node.$id, depth: i + 1 };
    }
  }
  if (!best) return pointer(segs);
  return `node:${best.id}${pointer(segs.slice(best.depth))}`;
}

/** The value at segments, or undefined. */
export function valueAt(doc: unknown, segs: string[]): any {
  let value: any = doc;
  for (const seg of segs) {
    if (value === null || typeof value !== 'object') return undefined;
    value = value[seg as any];
  }
  return value;
}

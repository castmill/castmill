import {
  applyOps,
  jsonEqual,
  newId,
  resolvePath,
  stripIds,
  templateNodes,
} from '@castmill/player/lint';
import { acceptsChildren, addressOf, indexNodes, valueAt } from './tree';
import type { DraftDocument, DraftOp, TemplateNode } from './types';

/**
 * Builders of the ops the designer sends. Each returns the ops for one user
 * action (one undo step); none mutates the document.
 */

const isMap = (value: unknown): value is Record<string, any> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Sets (or with `undefined`, removes) the value at a path, adding missing
 * parent objects. No ops when nothing changes.
 */
export function setAt(
  doc: DraftDocument,
  path: string,
  value: unknown
): DraftOp[] {
  const segs = resolvePath(doc, path);
  if (!segs) return [];
  const current = valueAt(doc, segs);
  if (value === undefined) {
    return current === undefined
      ? []
      : [{ op: 'remove', path: addressOf(doc, segs) }];
  }
  if (current !== undefined && jsonEqual(current, value)) return [];

  // The first missing parent gets the rest of the path as nested objects.
  for (let i = 1; i < segs.length; i++) {
    const parent = valueAt(doc, segs.slice(0, i));
    if (parent === undefined || parent === null) {
      let nested: unknown = value;
      for (let j = segs.length - 1; j >= i; j--) nested = { [segs[j]]: nested };
      return [
        { op: 'add', path: addressOf(doc, segs.slice(0, i)), value: nested },
      ];
    }
  }
  // `replace` for an existing value, so a conflict re-apply is guarded.
  return [
    {
      op: current === undefined ? 'add' : 'replace',
      path: addressOf(doc, segs),
      value,
    },
  ];
}

/** Sets several keys of one object at once (e.g. style presets). */
export function setKeys(
  doc: DraftDocument,
  path: string,
  values: Record<string, unknown>
): DraftOp[] {
  let current = doc;
  const ops: DraftOp[] = [];
  for (const key of Object.keys(values)) {
    const keyOps = setAt(current, `${path}/${key}`, values[key]);
    if (!keyOps.length) continue;
    const result = applyOps(current, keyOps);
    if (!result.ok) continue;
    ops.push(...keyOps);
    current = result.document;
  }
  return ops;
}

/** All `$id`s in the document's template. */
export const takenIds = (doc: DraftDocument): Record<string, true> => {
  const taken: Record<string, true> = {};
  for (const { node } of templateNodes(doc.template)) {
    if (typeof node.$id === 'string') taken[node.$id] = true;
  }
  return taken;
};

/**
 * Gives a new subtree fresh `$id`s, chosen here so the designer's and the
 * server's documents agree (the server keeps valid, untaken ids).
 */
export function withFreshIds(
  doc: DraftDocument,
  node: TemplateNode
): TemplateNode {
  const taken = takenIds(doc);
  const fresh = (value: TemplateNode): TemplateNode => {
    const id = newId(taken);
    taken[id] = true;
    const out: TemplateNode = { ...value, $id: id };
    if (Array.isArray(value.components))
      out.components = value.components.map(fresh);
    if (isMap(value.component))
      out.component = fresh(value.component as TemplateNode);
    return out;
  };
  return fresh(stripIds(node));
}

export interface InsertTarget {
  parentId: string;
  /** Index in the parent's components; the end when omitted. */
  index?: number;
}

/** Where a new node goes: into the selection if it takes children, else after it. */
export function insertTarget(
  doc: DraftDocument,
  selectedId: string | null
): InsertTarget {
  const nodes = indexNodes(doc.template);
  const root = (doc.template as TemplateNode).$id as string;
  const selected = selectedId ? nodes.get(selectedId) : undefined;
  if (!selected) return { parentId: root };
  if (acceptsChildren(selected.node)) return { parentId: selected.id };
  const parent = selected.parentId ? nodes.get(selected.parentId) : undefined;
  if (parent && Array.isArray(parent.node.components)) {
    return { parentId: parent.id, index: selected.index + 1 };
  }
  return { parentId: root };
}

/** Adds a node (with fresh ids); returns the ops and the new node's id. */
export function insertNode(
  doc: DraftDocument,
  node: TemplateNode,
  target: InsertTarget
): { ops: DraftOp[]; id: string } {
  const parent = indexNodes(doc.template).get(target.parentId);
  const fresh = withFreshIds(doc, node);
  const id = fresh.$id as string;
  if (!parent) return { ops: [], id };
  if (!Array.isArray(parent.node.components) && parent.node.type !== 'group') {
    return {
      ops: [{ op: 'add', path: `node:${parent.id}/component`, value: fresh }],
      id,
    };
  }
  if (!Array.isArray(parent.node.components)) {
    return {
      ops: [
        { op: 'add', path: `node:${parent.id}/components`, value: [fresh] },
      ],
      id,
    };
  }
  const index = target.index === undefined ? '-' : String(target.index);
  return {
    ops: [
      {
        op: 'add',
        path: `node:${parent.id}/components/${index}`,
        value: fresh,
      },
    ],
    id,
  };
}

export const removeNode = (id: string): DraftOp[] => [
  { op: 'remove', path: `node:${id}` },
];

/** Moves a node; `index` counts after its removal (as `move` resolves it). */
export function moveNode(
  doc: DraftDocument,
  id: string,
  to: { parentId: string | null; index: number }
): DraftOp[] {
  const nodes = indexNodes(doc.template);
  const node = nodes.get(id);
  const parent = to.parentId ? nodes.get(to.parentId) : undefined;
  if (!node || !parent) return [];
  if (node.parentId === parent.id && node.index === to.index) return [];
  const path = Array.isArray(parent.node.components)
    ? `node:${parent.id}/components/${to.index}`
    : `node:${parent.id}/component`;
  return [{ op: 'move', from: `node:${id}`, path }];
}

/** Inserts a copy (with fresh ids) right after the node. */
export function duplicateNode(
  doc: DraftDocument,
  id: string
): { ops: DraftOp[]; id: string } {
  const entry = indexNodes(doc.template).get(id);
  if (!entry || !entry.parentId) return { ops: [], id };
  const parent = indexNodes(doc.template).get(entry.parentId);
  if (!parent || !Array.isArray(parent.node.components)) return { ops: [], id };
  const copy = { ...entry.node, name: entry.node.name } as TemplateNode;
  return insertNode(doc, copy, { parentId: parent.id, index: entry.index + 1 });
}

/** Style keys that place a box in its parent (they move to a wrapper group). */
export const PLACEMENT_KEYS = [
  'position',
  'left',
  'right',
  'top',
  'bottom',
  'width',
  'height',
  'margin',
  'margin-left',
  'margin-right',
  'margin-top',
  'margin-bottom',
  'flex-shrink',
  'z-index',
];

/**
 * Wraps a node in a group that takes over its placement, for features only
 * groups support ($styles, animations). Returns the ops and the group's id.
 */
export function wrapInGroup(
  doc: DraftDocument,
  id: string,
  groupName: string
): { ops: DraftOp[]; id: string } {
  const entry = indexNodes(doc.template).get(id);
  if (!entry || !entry.parentId) return { ops: [], id };
  const style = { ...entry.node.style };
  const placement: Record<string, unknown> = {};
  for (const key of PLACEMENT_KEYS) {
    if (key in style) {
      placement[key] = style[key];
      delete style[key];
    }
  }
  // The child fills the group in the dimensions the group took over.
  if ('width' in placement) style.width = '100%';
  if ('height' in placement) style.height = '100%';
  const child: TemplateNode = { ...entry.node, style };
  const taken = takenIds(doc);
  const groupId = newId(taken);
  const group: TemplateNode = {
    $id: groupId,
    type: 'group',
    name: groupName,
    style: placement,
    components: [child],
  };
  // The child keeps its $id: the replaced node is gone, so it isn't taken.
  return {
    ops: [{ op: 'replace', path: `node:${id}`, value: group }],
    id: groupId,
  };
}

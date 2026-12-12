import { applyOps, jsonEqual, resolvePath } from '@castmill/player/lint';
import { addressOf, valueAt } from './tree';
import type { DraftDocument, DraftOp } from './types';

export interface AppliedEdit {
  document: DraftDocument;
  /** Ops that undo the edit, applied to `document`. */
  inverse: DraftOp[];
  /**
   * `test` ops of the values the edit replaced or removed: re-applied after a
   * conflict, they make it fail instead of overwriting someone else's change.
   */
  guards: DraftOp[];
  touched: string[];
}

const isIndex = (seg: string) => /^\d+$/.test(seg) || seg === '-';

/**
 * Applies ops one at a time and records how to undo each: `add` becomes
 * `remove` (or `replace` of the old value), `remove` becomes `add`, `replace`
 * restores the old value and `move` moves back. Paths are node addresses where
 * possible, so undo still works after other nodes moved.
 */
export function applyWithInverse(
  doc: DraftDocument,
  ops: DraftOp[]
): AppliedEdit | { error: string; index: number | null } {
  const inverse: DraftOp[] = [];
  const guards: DraftOp[] = [];
  const touched: string[] = [];
  let current = doc;

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    const result = applyOps(current, [op]);
    if (!result.ok) return { error: result.message, index: i };
    const next = result.document;
    const segs = resolvePath(current, op.path) || resolvePath(next, op.path);
    if (segs) inverse.unshift(...invert(op, segs, current, next));
    if (segs && (op.op === 'replace' || op.op === 'remove')) {
      guards.push({
        op: 'test',
        path: addressOf(current, segs),
        value: valueAt(current, segs),
      });
    }
    touched.push(...result.touched);
    current = next;
  }
  return { document: current, inverse, guards, touched };
}

function invert(
  op: DraftOp,
  segs: string[],
  before: DraftDocument,
  after: DraftDocument
): DraftOp[] {
  const parentSegs = segs.slice(0, -1);
  const last = segs[segs.length - 1];
  const parentBefore = valueAt(before, parentSegs);
  // Undo ops run on `after`; node addresses resolve there by id.

  switch (op.op) {
    case 'test':
      return [];
    case 'replace':
      return [
        {
          op: 'replace',
          path: addressOf(after, segs),
          value: valueAt(before, segs),
        },
      ];
    case 'remove': {
      const parent = addressOf(after, parentSegs);
      return [
        {
          op: 'add',
          path: `${parent}/${escape(last)}`,
          value: valueAt(before, segs),
        },
      ];
    }
    case 'add':
    case 'copy': {
      if (Array.isArray(parentBefore) && isIndex(last)) {
        const index = last === '-' ? parentBefore.length : Number(last);
        return [
          {
            op: 'remove',
            path: addressOf(after, parentSegs.concat(String(index))),
          },
        ];
      }
      const existed =
        parentBefore !== null &&
        typeof parentBefore === 'object' &&
        Object.prototype.hasOwnProperty.call(parentBefore, last);
      return existed
        ? [
            {
              op: 'replace',
              path: addressOf(after, segs),
              value: valueAt(before, segs),
            },
          ]
        : [{ op: 'remove', path: addressOf(after, segs) }];
    }
    case 'move': {
      const fromSegs = resolvePath(before, op.from);
      if (!fromSegs) return [];
      const value = valueAt(before, fromSegs);
      // Where the value is now (a move's target index counts after the
      // removal, so it resolves in the new document) and where it came from:
      // its old parent, addressed in the new document.
      const id = value && typeof value.$id === 'string' ? value.$id : null;
      const toSegs = resolvePath(after, op.path);
      const from = id
        ? `node:${id}`
        : addressOf(after, locateValue(after, toSegs || segs, value));
      const back = addressOf(before, fromSegs.slice(0, -1));
      return [
        {
          op: 'move',
          from,
          path: `${back}/${escape(fromSegs[fromSegs.length - 1])}`,
        },
      ];
    }
  }
}

/** The segments of the moved value in `after` (an array `-` resolves to its index). */
function locateValue(
  after: DraftDocument,
  segs: string[],
  value: unknown
): string[] {
  const last = segs[segs.length - 1];
  if (last !== '-') return segs;
  const parent = valueAt(after, segs.slice(0, -1));
  if (!Array.isArray(parent)) return segs;
  for (let i = parent.length - 1; i >= 0; i--) {
    if (jsonEqual(parent[i], value)) return segs.slice(0, -1).concat(String(i));
  }
  return segs.slice(0, -1).concat(String(parent.length - 1));
}

const escape = (seg: string) => seg.replace(/~/g, '~0').replace(/\//g, '~1');

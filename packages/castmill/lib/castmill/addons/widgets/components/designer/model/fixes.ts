import { resolvePath } from '@castmill/player/lint';
import { setAt, wrapInGroup } from './node-ops';
import { valueAt } from './tree';
import type { DraftDocument, DraftOp, Finding, TemplateNode } from './types';

/**
 * Mechanical fixes for validation findings: the ops that resolve a finding,
 * or null when it needs a person. Paths are the finding's JSON pointers.
 */

/** 1em under fontScale is 10px on a 1080p screen. */
const PX_PER_EM = 10;

const pxToEm = (css: string) =>
  css.replace(
    /(-?\d*\.?\d+)px\b/g,
    (_, n) => `${Math.round((parseFloat(n) / PX_PER_EM) * 100) / 100}em`
  );

/** Wraps a node in a group and moves one of its keys (`$styles`, `animations`) to the group. */
function wrapMoving(
  doc: DraftDocument,
  nodeId: string,
  key: string,
  name: string
): DraftOp[] | null {
  const wrapped = wrapInGroup(doc, nodeId, name);
  const op = wrapped.ops[0];
  if (!op || op.op !== 'replace') return null;
  const group = op.value as TemplateNode;
  const child = { ...(group.components as TemplateNode[])[0] };
  group[key] = child[key];
  delete child[key];
  return [
    { op: 'replace', path: op.path, value: { ...group, components: [child] } },
  ];
}

export function fixFor(
  doc: DraftDocument,
  finding: Finding,
  groupName: string
): DraftOp[] | null {
  const segs = finding.path ? resolvePath(doc, finding.path) : null;
  const value = segs ? valueAt(doc, segs) : undefined;
  switch (finding.rule) {
    case 'styles-ignored':
      return finding.node_id
        ? wrapMoving(doc, finding.node_id, '$styles', groupName)
        : null;
    case 'animations-ignored':
    case 'animated-text':
      return finding.node_id
        ? wrapMoving(doc, finding.node_id, 'animations', groupName)
        : null;
    case 'switch-default': {
      if (!segs) return null;
      // A visibility switch defaults to hidden; a value switch to empty.
      const fallback = segs.indexOf('when') >= 0 ? false : '';
      return setAt(doc, `${finding.path}/cases/default`, fallback);
    }
    case 'font-scale-unit':
      return typeof value === 'string' && /\dpx\b/.test(value)
        ? setAt(doc, finding.path, pxToEm(value))
        : null;
    case 'font-stack':
      return typeof value === 'string'
        ? setAt(doc, finding.path, `${value}, sans-serif`)
        : null;
    case 'font-required':
      return segs ? setAt(doc, `${finding.path}/optional`, true) : null;
    case 'autofit-min-size':
      return value !== undefined ? setAt(doc, finding.path, undefined) : null;
    default:
      return null;
  }
}

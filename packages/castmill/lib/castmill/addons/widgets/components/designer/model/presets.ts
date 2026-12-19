import { applyOps, templateNodes } from '@castmill/player/lint';
import { setAt, setKeys, wrapInGroup } from './node-ops';
import { indexNodes } from './tree';
import type { DraftDocument, DraftOp, TemplateNode } from './types';

/**
 * Curated, Chrome 38-safe presets: placement (absolute boxes in % and em, no
 * transforms, so animations stay free to use them), visibility (`when`
 * bindings) and motion (transform/opacity animations on groups).
 */

export type AnchorX = 'start' | 'center' | 'end';
export type AnchorY = 'top' | 'middle' | 'bottom';

export const ANCHORS_X: AnchorX[] = ['start', 'center', 'end'];
export const ANCHORS_Y: AnchorY[] = ['top', 'middle', 'bottom'];

const DEFAULT_INSET = '5%';

/** The anchor a node's style uses, or null when it isn't placed absolutely. */
export function anchorOf(
  style: Record<string, unknown> = {}
): { x: AnchorX; y: AnchorY } | null {
  if (style.position !== 'absolute') return null;
  const x: AnchorX =
    style['margin-left'] === 'auto' && style['margin-right'] === 'auto'
      ? 'center'
      : style.right !== undefined && style.left === undefined
        ? 'end'
        : 'start';
  const y: AnchorY =
    style['margin-top'] === 'auto' && style['margin-bottom'] === 'auto'
      ? 'middle'
      : style.bottom !== undefined && style.top === undefined
        ? 'bottom'
        : 'top';
  return { x, y };
}

/**
 * Style values placing a box at one of nine anchors. Centering uses
 * `left: 0; right: 0; margin: auto` with the box's own size, which works on
 * old players without `transform` or `calc`.
 */
export function anchorStyle(
  style: Record<string, unknown> = {},
  x: AnchorX,
  y: AnchorY
): Record<string, unknown> {
  const inset = (key: string, other: string) =>
    typeof style[key] === 'string' &&
    style[key] !== '0' &&
    style[key] !== 'auto'
      ? style[key]
      : typeof style[other] === 'string' &&
          style[other] !== '0' &&
          style[other] !== 'auto'
        ? style[other]
        : DEFAULT_INSET;
  const horizontal: Record<string, unknown> =
    x === 'center'
      ? { left: '0', right: '0', 'margin-left': 'auto', 'margin-right': 'auto' }
      : x === 'start'
        ? {
            left: inset('left', 'right'),
            right: undefined,
            'margin-left': undefined,
            'margin-right': undefined,
          }
        : {
            right: inset('right', 'left'),
            left: undefined,
            'margin-left': undefined,
            'margin-right': undefined,
          };
  const vertical: Record<string, unknown> =
    y === 'middle'
      ? { top: '0', bottom: '0', 'margin-top': 'auto', 'margin-bottom': 'auto' }
      : y === 'top'
        ? {
            top: inset('top', 'bottom'),
            bottom: undefined,
            'margin-top': undefined,
            'margin-bottom': undefined,
          }
        : {
            bottom: inset('bottom', 'top'),
            top: undefined,
            'margin-top': undefined,
            'margin-bottom': undefined,
          };
  return {
    position: 'absolute',
    width: style.width ?? '40%',
    height: style.height ?? '20%',
    ...horizontal,
    ...vertical,
  };
}

/** Fills the parent. */
export const FILL_STYLE: Record<string, unknown> = {
  position: 'absolute',
  left: '0',
  top: '0',
  right: undefined,
  bottom: undefined,
  width: '100%',
  height: '100%',
  'margin-left': undefined,
  'margin-right': undefined,
  'margin-top': undefined,
  'margin-bottom': undefined,
};

// --- Visibility -----------------------------------------------------------

export type Visibility =
  | { kind: 'always' }
  | { kind: 'present'; key: string }
  | { kind: 'equals'; key: string; value: string }
  | { kind: 'advanced' };

const isMap = (value: unknown): value is Record<string, any> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function visibilityOf(node: TemplateNode): Visibility {
  const when = node.when;
  if (when === undefined && node.filter === undefined)
    return { kind: 'always' };
  if (node.filter !== undefined) return { kind: 'advanced' };
  if (
    isMap(when) &&
    typeof when.key === 'string' &&
    Object.keys(when).length === 1
  ) {
    return { kind: 'present', key: when.key };
  }
  const sw = isMap(when) && isMap(when.switch) ? when.switch : null;
  if (sw && typeof sw.key === 'string' && isMap(sw.cases)) {
    const keys = Object.keys(sw.cases).filter((k) => k !== 'default');
    if (
      keys.length === 1 &&
      sw.cases[keys[0]] === true &&
      sw.cases.default === false
    ) {
      return { kind: 'equals', key: sw.key, value: keys[0] };
    }
  }
  return { kind: 'advanced' };
}

/** The `when` binding of a visibility preset; "equals" is a switch with a default. */
export function whenOf(visibility: Visibility): unknown {
  switch (visibility.kind) {
    case 'present':
      return { key: visibility.key };
    case 'equals':
      return {
        switch: {
          key: visibility.key,
          cases: { [visibility.value]: true, default: false },
        },
      };
    default:
      return undefined;
  }
}

export const setVisibility = (
  doc: DraftDocument,
  id: string,
  visibility: Visibility
) =>
  visibility.kind === 'advanced'
    ? []
    : setAt(doc, `node:${id}/when`, whenOf(visibility));

// --- Motion -----------------------------------------------------------------

export type MotionPreset =
  | 'none'
  | 'fade-in'
  | 'fade-up'
  | 'slide-in'
  | 'zoom-in'
  | 'float'
  | 'rotate'
  | 'ken-burns';

export const ENTRANCES: MotionPreset[] = [
  'fade-in',
  'fade-up',
  'slide-in',
  'zoom-in',
];
export const LOOPS: MotionPreset[] = ['float', 'rotate'];

const ENTRANCE_SECONDS = 0.8;

/** The animations of a preset (transforms and opacity only; loops coast). */
export function presetAnimations(
  preset: MotionPreset,
  delayMs = 0
): Record<string, unknown>[] {
  const delay = delayMs / 1000;
  const entrance = (from: Record<string, unknown>) => [
    {
      keyframes: [
        {
          from: {
            ...from,
            duration: ENTRANCE_SECONDS,
            ease: 'power2.out',
            ...(delay ? { delay } : {}),
          },
        },
      ],
    },
  ];
  switch (preset) {
    case 'fade-in':
      return entrance({ opacity: 0 });
    case 'fade-up':
      return entrance({ opacity: 0, yPercent: 8 });
    case 'slide-in':
      return entrance({ opacity: 0, xPercent: -12 });
    case 'zoom-in':
      return entrance({ opacity: 0, scale: 0.85 });
    case 'float':
      return [
        {
          init: { repeat: -1, yoyo: true },
          coast: true,
          decorative: true,
          keyframes: [
            { to: { yPercent: -4, duration: 3, ease: 'sine.inOut' } },
          ],
        },
      ];
    case 'rotate':
      return [
        {
          init: { repeat: -1 },
          coast: true,
          decorative: true,
          keyframes: [{ to: { rotation: 360, duration: 20, ease: 'none' } }],
        },
      ];
    default:
      return [];
  }
}

/** The preset a node's animations match, `null` for custom ones. */
export function motionOf(
  node: TemplateNode
): { preset: MotionPreset; delayMs: number } | null {
  if (node.type === 'image') {
    const motion = node.opts?.motion;
    if (motion === 'ken-burns') return { preset: 'ken-burns', delayMs: 0 };
  }
  const animations = node.animations;
  if (!animations || animations.length === 0)
    return { preset: 'none', delayMs: 0 };
  const json = JSON.stringify(animations);
  for (const preset of [...ENTRANCES, ...LOOPS]) {
    const from = (animations[0] as any)?.keyframes?.[0]?.from;
    const delayMs =
      from && typeof from.delay === 'number'
        ? Math.round(from.delay * 1000)
        : 0;
    if (JSON.stringify(presetAnimations(preset, delayMs)) === json)
      return { preset, delayMs };
  }
  return null;
}

/**
 * Applies a motion preset. Animations play on groups only, so other nodes are
 * wrapped in a group first (Ken Burns is the image's own motion). Entrances
 * update the template's `previewTime` to their settled frame.
 */
export function setMotion(
  doc: DraftDocument,
  id: string,
  preset: MotionPreset,
  delayMs: number,
  groupName: string
): { ops: DraftOp[]; id: string } {
  const entry = indexNodes(doc.template).get(id);
  if (!entry) return { ops: [], id };
  if (preset === 'ken-burns') {
    return entry.node.type === 'image'
      ? { ops: setAt(doc, `node:${id}/opts/motion`, 'ken-burns'), id }
      : { ops: [], id };
  }

  let ops: DraftOp[] = [];
  let current = doc;
  const add = (more: DraftOp[]) => {
    const result = applyOps(current, more);
    if (result.ok) {
      ops = ops.concat(more);
      current = result.document;
    }
  };
  if (entry.node.type === 'image' && entry.node.opts?.motion !== undefined) {
    add(setAt(current, `node:${id}/opts/motion`, undefined));
  }
  let targetId = id;
  if (entry.node.type !== 'group' && preset !== 'none') {
    const wrapped = wrapInGroup(current, id, groupName);
    add(wrapped.ops);
    targetId = wrapped.id;
  }
  const animations = presetAnimations(preset, delayMs);
  add(
    setAt(
      current,
      `node:${targetId}/animations`,
      animations.length ? animations : undefined
    )
  );
  add(previewTimeOps(current));
  return { ops, id: targetId };
}

/** Sets the root `previewTime` just after the last entrance settles. */
export function previewTimeOps(doc: DraftDocument): DraftOp[] {
  let end = 0;
  for (const { node } of templateNodes(doc.template)) {
    for (const animation of (node.animations as any[]) || []) {
      if (animation?.init?.repeat) continue;
      let seconds = 0;
      for (const frame of animation?.keyframes || []) {
        const vars = frame.from || frame.to || frame.set || {};
        seconds += (Number(vars.delay) || 0) + (Number(vars.duration) || 0);
      }
      const start =
        typeof animation.start === 'number' && animation.start > 0
          ? animation.start
          : 0;
      end = Math.max(end, start + seconds * 1000);
    }
  }
  const root = doc.template as TemplateNode;
  const previewTime = end > 0 ? Math.ceil((end + 200) / 100) * 100 : undefined;
  return setKeys(doc, `node:${root.$id}`, { previewTime });
}

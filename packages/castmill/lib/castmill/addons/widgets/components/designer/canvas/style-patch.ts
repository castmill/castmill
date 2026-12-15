import { indexNodes } from '../model/tree';
import { resolveAssetRefs } from '../model/preview';
import type { Draft } from '../model/types';

const STYLE_KEY = /^#([^/]+)\/style\/([^/]+)$/;

/**
 * Applies style-only edits to the rendered preview in place, so they don't
 * remount the player. Returns false (rebuild instead) unless every touched
 * key is a literal style value of a node without `$styles`.
 */
export function patchStyles(
  root: HTMLElement | undefined,
  draft: Draft,
  touched: string[]
): boolean {
  if (!root || touched.length === 0) return false;
  const nodes = indexNodes(draft.template);
  const updates: { id: string; key: string; value: string | null }[] = [];
  for (const key of touched) {
    const match = key.match(STYLE_KEY);
    if (!match) return false;
    const entry = nodes.get(match[1]);
    if (!entry || entry.node.$styles) return false;
    const property = match[2].replace(/~1/g, '/').replace(/~0/g, '~');
    const value = entry.node.style ? entry.node.style[property] : undefined;
    if (
      value !== undefined &&
      typeof value !== 'string' &&
      typeof value !== 'number'
    )
      return false;
    updates.push({
      id: match[1],
      key: property,
      value:
        value === undefined
          ? null
          : String(resolveAssetRefs(value, draft.assets)),
    });
  }
  for (const update of updates) {
    const elements = root.querySelectorAll<HTMLElement>(
      `[data-cm-id="${cssEscape(update.id)}"]`
    );
    // A node that renders nothing (hidden, not mounted yet) can't be patched.
    if (elements.length === 0) return false;
    elements.forEach((element) => {
      if (update.value === null) element.style.removeProperty(update.key);
      else element.style.setProperty(update.key, update.value);
    });
  }
  return true;
}

/** Ids are base32 (`[a-z2-7]`), but guard against anything a selector can't take. */
export const cssEscape = (value: string) => value.replace(/["\\]/g, '\\$&');

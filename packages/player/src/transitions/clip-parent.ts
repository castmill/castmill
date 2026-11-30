export interface ClippedParent {
  el: HTMLElement;
  style: string | null;
  /** Perspective distance in pixels, when one was added. */
  perspective?: number;
}

/**
 * Keeps layers that move during a transition from painting outside the
 * playlist area, optionally adding a perspective for 3D transitions. The
 * parent's style is restored by `restoreParent`.
 */
export function clipParent(
  el: HTMLElement,
  perspective = false
): ClippedParent | null {
  const parent = el.parentElement;
  if (!parent) return null;
  const clipped: ClippedParent = {
    el: parent,
    style: parent.getAttribute('style'),
  };
  parent.style.overflow = 'hidden';
  if (perspective) {
    // Relative to the area size so the depth looks the same at any size.
    clipped.perspective = Math.max(parent.clientWidth, 400) * 2;
    const depth = `${clipped.perspective}px`;
    parent.style.setProperty('-webkit-perspective', depth);
    parent.style.perspective = depth;
  }
  return clipped;
}

export function restoreParent(clipped: ClippedParent | null) {
  if (!clipped) return;
  if (clipped.style === null) clipped.el.removeAttribute('style');
  else clipped.el.setAttribute('style', clipped.style);
}

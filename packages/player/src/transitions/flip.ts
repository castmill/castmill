import { gsap } from 'gsap';

import { Layer } from '../layer';
import { GsapTransition } from './gsap-transition';
import { clipParent, ClippedParent, restoreParent } from './clip-parent';

/**
 * Turns the item around a vertical axis, revealing the incoming item on its
 * back side. The turn is split in two halves: the outgoing item turns until it
 * is edge-on and is hidden, then the incoming item is shown edge-on and turns
 * into place. Hiding the layers explicitly, instead of relying on
 * `backface-visibility`, also hides videos, whose own compositing layers
 * ignore the backface of their ancestors. They are hidden with opacity, not
 * `visibility`, so the incoming layer is painted and uploaded before the
 * switch; with `visibility` slow players paint it at the edge-on midpoint and
 * visibly pause there. Needs 3D transforms, which makes it the most expensive
 * transition on old players.
 */
export class Flip extends GsapTransition {
  private parent: ClippedParent | null = null;

  constructor(opts?: { duration: number; ease?: string }) {
    super(opts);
  }

  init(src: Layer, dst: Layer) {
    super.init(src, dst);
    this.parent = clipParent(src.el, true);

    const half = this.duration / 2000;
    const tl = this.timeline!;

    // Hidden from the start, before the timeline is first rendered.
    gsap.set(dst.el, { opacity: 0, rotationY: -90, zIndex: 2, force3D: true });

    tl.fromTo(
      src.el,
      { rotationY: 0, zIndex: 1 },
      { rotationY: 90, duration: half, ease: 'power1.in', force3D: true },
      0
    );
    tl.set(src.el, { opacity: 0 }, half);
    tl.set(dst.el, { opacity: 1 }, half);
    tl.fromTo(
      dst.el,
      { rotationY: -90 },
      {
        rotationY: 0,
        duration: half,
        ease: 'power1.out',
        force3D: true,
        immediateRender: false,
      },
      half
    );
  }

  reset() {
    super.reset();
    restoreParent(this.parent);
    this.parent = null;
  }
}

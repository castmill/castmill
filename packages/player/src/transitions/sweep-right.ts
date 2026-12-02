import { Layer } from '../layer';
import { GsapTransition } from './gsap-transition';
import { clipParent, ClippedParent, restoreParent } from './clip-parent';

/**
 * Moves the outgoing item off to the right, uncovering the incoming item
 * that is already in place underneath. Only transforms are animated so that
 * old players (Chrome 38) can composite the animation on the GPU.
 */
export class SweepRight extends GsapTransition {
  private parent: ClippedParent | null = null;

  constructor(opts?: { duration: number; ease?: string }) {
    super(opts);
  }

  init(src: Layer, dst: Layer) {
    super.init(src, dst);

    // The outgoing item must not paint outside the playlist area while it
    // moves away.
    this.parent = clipParent(src.el);

    const duration = this.duration / 1000;
    const ease = this.ease ?? 'power1.inOut';

    this.timeline!.set(dst.el, { opacity: 1, zIndex: 1 }, 0);
    this.timeline!.fromTo(
      src.el,
      { xPercent: 0, zIndex: 2 },
      { xPercent: 100, duration, ease, force3D: true },
      0
    );
  }

  reset() {
    super.reset();
    restoreParent(this.parent);
    this.parent = null;
  }
}

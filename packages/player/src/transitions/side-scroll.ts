import { Layer } from '../layer';
import { GsapTransition } from './gsap-transition';
import { clipParent, ClippedParent, restoreParent } from './clip-parent';

/**
 * Pushes the outgoing item off to the left while the incoming item slides in
 * from the right. Only transforms are animated so that old players
 * (Chrome 38) can composite the animation on the GPU.
 */
export class SideScroll extends GsapTransition {
  private parent: ClippedParent | null = null;

  constructor(opts?: { duration: number; ease?: string }) {
    super(opts);
  }

  init(src: Layer, dst: Layer) {
    super.init(src, dst);
    this.parent = clipParent(src.el);

    const duration = this.duration / 1000;
    const ease = this.ease ?? 'power1.inOut';

    this.timeline!.fromTo(
      src.el,
      { xPercent: 0, zIndex: 1 },
      { xPercent: -100, duration, ease, force3D: true },
      0
    );
    this.timeline!.fromTo(
      dst.el,
      { xPercent: 100, opacity: 1, zIndex: 2 },
      { xPercent: 0, duration, ease, force3D: true },
      0
    );
  }

  reset() {
    super.reset();
    restoreParent(this.parent);
    this.parent = null;
  }
}

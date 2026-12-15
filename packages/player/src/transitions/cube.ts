import { gsap } from 'gsap';

import { Layer } from '../layer';
import { GsapTransition } from './gsap-transition';
import { clipParent, ClippedParent, restoreParent } from './clip-parent';

/**
 * Angle in degrees beyond which a face of a cube turning about its centre,
 * `depth / 2` behind the screen, shows its back to a viewer `perspective`
 * pixels in front of the screen. Near the end of the turn the outgoing face
 * becomes the cube's top face, seen from below; at the start the incoming
 * face is the bottom face, seen from above.
 */
export function cubeFaceLimit(depth: number, perspective?: number): number {
  if (!perspective || !depth) return 90;
  return (Math.acos(depth / (2 * perspective + depth)) * 180) / Math.PI;
}

/** Progress (0..1) at which `ease` reaches `value`, for an increasing ease. */
function inverseEase(ease: (progress: number) => number, value: number) {
  let low = 0;
  let high = 1;
  for (let i = 0; i < 30; i++) {
    const mid = (low + high) / 2;
    if (ease(mid) < value) low = mid;
    else high = mid;
  }
  return high;
}

/**
 * Shows the items on two faces of a cube that turns upwards: the outgoing
 * item turns up and away while the incoming one rises from the bottom face.
 * Both layers rotate about the cube's centre, half the area's height behind
 * the screen. A face is hidden while it shows its back: layers are drawn in
 * stacking order, not by depth, so the back of the outgoing face would cover
 * the incoming one. As in `Flip`, it is hidden with opacity, because videos
 * ignore the `backface-visibility` of their ancestors. Needs 3D transforms on
 * both layers at once, which makes it as expensive as `Flip` on old players.
 */
export class Cube extends GsapTransition {
  private parent: ClippedParent | null = null;

  constructor(opts?: { duration: number; ease?: string }) {
    super(opts);
  }

  init(src: Layer, dst: Layer) {
    super.init(src, dst);
    this.parent = clipParent(src.el, true);

    const height =
      src.el.offsetHeight || src.el.parentElement?.clientHeight || 0;
    const limit = cubeFaceLimit(height, this.parent?.perspective);
    const transformOrigin = `50% 50% ${-height / 2}px`;
    const duration = this.duration / 1000;
    const ease = 'power1.inOut';
    // Time at which the eased turn reaches `angle`.
    const at = (angle: number) =>
      duration * inverseEase(gsap.parseEase(ease), angle / 90);
    const tl = this.timeline!;

    // On the bottom face, hidden while it shows its back, from the start.
    gsap.set([src.el, dst.el], { transformOrigin, force3D: true });
    gsap.set(src.el, { opacity: 1 });
    gsap.set(dst.el, { rotationX: -90, opacity: limit < 90 ? 0 : 1 });

    tl.fromTo(
      src.el,
      { rotationX: 0 },
      { rotationX: 90, duration, ease, force3D: true },
      0
    );
    tl.fromTo(
      dst.el,
      { rotationX: -90 },
      { rotationX: 0, duration, ease, force3D: true, immediateRender: false },
      0
    );
    if (limit < 90) {
      tl.set(dst.el, { opacity: 1 }, at(90 - limit));
      tl.set(src.el, { opacity: 0 }, at(limit));
    }
  }

  reset() {
    super.reset();
    restoreParent(this.parent);
    this.parent = null;
  }
}

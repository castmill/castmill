import { Layer } from '../layer';
import { GsapTransition } from './gsap-transition';

export class CrossFade extends GsapTransition {
  constructor(opts?: { duration: number; ease?: string }) {
    super(opts);
  }

  init(src: Layer, dst: Layer) {
    super.init(src, dst);

    const duration = this.duration / 1000;

    // Without their own compositor layers, Android WebView re-rasterises
    // the faded layers each frame (about 60% janky frames on an RK3568);
    // promoting them halves that. reset() restores the original styles,
    // releasing the layers when the transition ends.
    dst.el.style.willChange = 'opacity';
    if (!this.backdrop) src.el.style.willChange = 'opacity';

    if (this.backdrop) {
      // Both layers are opaque, so fading the incoming layer in over the
      // outgoing one is a true crossfade without a dip to the background,
      // and only one layer is blended per frame.
      this.timeline!.set(src.el, { opacity: 1, zIndex: 0 }, 0);
    } else {
      this.timeline!.fromTo(
        src.el,
        { opacity: 1, zIndex: 0 },
        { opacity: 0, duration }
      );
    }
    this.timeline!.fromTo(
      dst.el,
      { opacity: 0, zIndex: 1 },
      { opacity: 1, duration },
      0
    );
  }
}

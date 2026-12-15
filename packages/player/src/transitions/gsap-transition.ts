import { Observable } from 'rxjs';
import { gsap } from 'gsap';

import { Transition, TransitionOptions } from './transition';
import { Layer } from '../layer';

export class GsapTransition extends Transition {
  protected timeline: gsap.core.Timeline | null = null;

  private src: Layer | null = null;
  private dst: Layer | null = null;

  private srcStyle: string | null = null;
  private dstStyle: string | null = null;

  /**
   * Colour painted behind both layers while the transition runs, so an
   * item's letterbox area moves (or fades) together with the item instead of
   * uncovering the other item. Undefined when the area behind the playlist is
   * not a plain colour (for example a background image).
   */
  protected backdrop: string | undefined;

  constructor(opts?: TransitionOptions) {
    super(opts);
  }

  init(src: Layer, dst: Layer) {
    this.src = src;
    this.dst = dst;

    // Store original styles
    this.srcStyle = src.el.getAttribute('style');
    this.dstStyle = dst.el.getAttribute('style');

    this.backdrop = findBackdrop(src.el.parentElement);
    if (this.backdrop) {
      src.el.style.backgroundColor = this.backdrop;
      dst.el.style.backgroundColor = this.backdrop;
    }

    if (this.timeline) {
      this.timeline.kill();
    }

    this.timeline = gsap.timeline({ paused: true });
  }

  /**
   * Stops the animation and restores the styles both layers had before
   * `init`. Safe to call more than once.
   */
  reset() {
    this.timeline?.kill();
    restoreStyle(this.src, this.srcStyle);
    restoreStyle(this.dst, this.dstStyle);
    this.src = this.dst = null;
    this.srcStyle = this.dstStyle = null;
    this.backdrop = undefined;
  }

  run(offset: number): Observable<'transition:end'> {
    if (!this.timeline) {
      throw new Error('Transition not initialized');
    }

    const tl = this.timeline;

    return new Observable<'transition:end'>((subscriber) => {
      tl.seek(offset / 1000);

      const handler = () => {
        // Restore original layer styles
        this.reset();
        subscriber.next('transition:end');
        subscriber.complete();
      };

      tl.eventCallback('onComplete', handler);

      tl.play();

      return () => {
        tl.eventCallback('onComplete', null);
        tl.kill();
      };
    });
  }

  seek(offset: number) {
    if (!this.timeline) {
      throw new Error('Transition not initialized');
    }
    const time = offset / 1000;
    this.timeline.seek(time);
  }
}

function restoreStyle(layer: Layer | null, style: string | null) {
  if (!layer) return;
  // GSAP caches transforms on the element; clear them too, or the next
  // transition of this layer would start from this one's final rotation.
  gsap.set(layer.el, { clearProps: 'transform' });
  if (style === null) layer.el.removeAttribute('style');
  else layer.el.setAttribute('style', style);
}

const isTransparent = (color: string) =>
  !color ||
  color === 'transparent' ||
  /^rgba\(.*,\s*0(\.0+)?\s*\)$/.test(color);

/**
 * The first opaque background colour behind `el`, or undefined when an
 * ancestor paints an image first. Falls back to black, the player canvas.
 */
export function findBackdrop(el: HTMLElement | null): string | undefined {
  for (let node = el; node; node = node.parentElement) {
    const style = window.getComputedStyle(node);
    const image = style.backgroundImage;
    if (image && image !== 'none') return;
    if (!isTransparent(style.backgroundColor)) return style.backgroundColor;
  }
  return 'black';
}

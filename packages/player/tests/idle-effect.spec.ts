import { expect } from 'chai';
import { afterEach, beforeEach, describe, it } from 'mocha';
// @ts-ignore jsdom is hoisted from other workspaces without type declarations.
import { JSDOM } from 'jsdom';
import { useFakeTimers } from 'sinon';
import {
  createIdleEffect,
  IDLE_FADE_MS,
  Layer,
  lightFrame,
  Player,
  Playlist,
  Renderer,
} from '../dist/index.js';

describe('Idle effect', () => {
  const globals = globalThis as any;
  const keys = ['window', 'document', 'Node', 'HTMLElement', 'Element'];
  const saved: Record<string, unknown> = {};
  let dom: any;

  beforeEach(() => {
    dom = new JSDOM('<!doctype html><div id="root"></div>', {
      pretendToBeVisual: true,
    });
    keys.forEach((key) => {
      saved[key] = globals[key];
      globals[key] = key === 'window' ? dom.window : dom.window[key];
    });
    globals.document = dom.window.document;
    // jsdom has no canvas: the effect then keeps its plain background.
    dom.window.HTMLCanvasElement.prototype.getContext = () => null;
  });

  afterEach(() => {
    keys.forEach((key) => {
      globals[key] = saved[key];
    });
  });

  // A 2D context that records the drawn frames, and manual animation frames.
  const fakeCanvas = () => {
    let fills = 0;
    let nextId = 0;
    const frames = new Map<number, () => void>();
    const ctx = {
      setTransform() {},
      fillRect() {
        fills++;
      },
      createRadialGradient: () => ({ addColorStop() {} }),
      fillStyle: '',
    };
    dom.window.HTMLCanvasElement.prototype.getContext = () => ctx;
    dom.window.requestAnimationFrame = (callback: () => void) => {
      frames.set(++nextId, callback);
      return nextId;
    };
    dom.window.cancelAnimationFrame = (id: number) => frames.delete(id);
    let time = 0;
    dom.window.performance.now = () => time;
    return {
      fills: () => fills,
      pending: () => frames.size,
      // Runs the pending frames `ms` later.
      advance(ms: number) {
        time += ms;
        const pending = [...frames.values()];
        frames.clear();
        pending.forEach((frame) => frame());
      },
    };
  };

  it('draws the lights on a small canvas with legacy-compatible CSS', () => {
    const canvas = fakeCanvas();
    const doc = dom.window.document;
    const effect = createIdleEffect(doc);
    doc.body.appendChild(effect.el);

    expect(effect.el.querySelector('canvas.castmill-idle-canvas')).to.not.equal(
      null
    );
    // The first frame is drawn at once: the background, three lights and
    // the vignette.
    expect(canvas.fills()).to.equal(5);
    expect(effect.el.querySelector('.castmill-idle-mark')).to.equal(null);
    expect(effect.el.getAttribute('aria-hidden')).to.equal('true');

    canvas.advance(40);
    expect(canvas.fills()).to.equal(10);
    // About 30 frames a second: a frame soon after is skipped.
    canvas.advance(10);
    expect(canvas.fills()).to.equal(10);
    effect.destroy();

    const css = doc.getElementById('castmill-idle-effect-style').textContent;
    // Chrome 38 needs prefixed animations; Grid, blend modes and filters
    // are unsupported or too slow there.
    expect(css).to.contain('@-webkit-keyframes castmill-idle-breathe');
    expect(css).to.contain('-webkit-transition:opacity');
    expect(css).to.not.match(/display:\s*grid|mix-blend-mode|filter:/);
  });

  it('works without canvas support', () => {
    const canvas = fakeCanvas();
    dom.window.HTMLCanvasElement.prototype.getContext = () => {
      throw new Error('Not implemented');
    };
    const effect = createIdleEffect(dom.window.document);
    expect(effect.el.querySelector('canvas')).to.not.equal(null);
    expect(canvas.pending()).to.equal(1);
    canvas.advance(40);
    expect(canvas.pending()).to.equal(0);
    effect.destroy();
  });

  it('adds its style to a document only once', () => {
    fakeCanvas();
    const doc = dom.window.document;
    createIdleEffect(doc).destroy();
    createIdleEffect(doc).destroy();
    expect(doc.querySelectorAll('#castmill-idle-effect-style')).to.have.length(
      1
    );
  });

  it('shows an optional logo and label', () => {
    fakeCanvas();
    const effect = createIdleEffect(dom.window.document, {
      logoUrl: 'logo.png',
      label: 'Nothing here',
    });
    const logo = effect.el.querySelector('img') as HTMLImageElement;
    expect(logo.getAttribute('src')).to.equal('logo.png');
    expect(
      effect.el.querySelector('.castmill-idle-label')?.textContent
    ).to.equal('Nothing here');
    expect(effect.el.hasAttribute('aria-hidden')).to.equal(false);
    effect.destroy();
  });

  it('fades out, keeps moving meanwhile, then stops drawing', () => {
    const canvas = fakeCanvas();
    const doc = dom.window.document;
    const effect = createIdleEffect(doc, { logoUrl: 'logo.png' });
    doc.body.appendChild(effect.el);

    const clock = useFakeTimers();
    try {
      effect.setVisible(false);
      expect(effect.el.classList.contains('castmill-idle-hidden')).to.equal(
        true
      );
      const css = doc.getElementById('castmill-idle-effect-style').textContent;
      expect(css).to.contain(`.castmill-idle-hidden{opacity:0`);

      const before = canvas.fills();
      canvas.advance(40);
      expect(canvas.fills()).to.be.above(before);

      clock.tick(IDLE_FADE_MS);
      canvas.advance(40);
      const faded = canvas.fills();
      canvas.advance(40);
      expect(canvas.fills()).to.equal(faded);

      effect.setVisible(true);
      expect(effect.el.classList.contains('castmill-idle-hidden')).to.equal(
        false
      );
      canvas.advance(40);
      expect(canvas.fills()).to.be.above(faded);
    } finally {
      effect.destroy();
      clock.restore();
    }
    expect(effect.el.parentNode).to.equal(null);
  });

  it('lets an early hide interrupt the entrance fade', () => {
    const canvas = fakeCanvas();
    const doc = dom.window.document;
    const effect = createIdleEffect(doc);
    doc.body.appendChild(effect.el);

    effect.setVisible(false);
    expect(effect.el.classList.contains('castmill-idle-entering')).to.equal(
      true
    );
    expect(effect.el.classList.contains('castmill-idle-hidden')).to.equal(true);
    let styleFlushes = 0;
    Object.defineProperty(effect.el, 'offsetWidth', {
      configurable: true,
      get: () => {
        styleFlushes++;
        return 0;
      },
    });
    canvas.advance(40);
    expect(styleFlushes).to.equal(1);
    expect(effect.el.classList.contains('castmill-idle-entering')).to.equal(
      false
    );

    const css = doc.getElementById('castmill-idle-effect-style').textContent;
    expect(css).to.contain('.castmill-idle-entering{opacity:0}');
    expect(css).to.contain(`transition:opacity ${IDLE_FADE_MS}ms ease-in-out`);
    expect(css).to.not.contain('castmill-idle-in');
    effect.destroy();
  });

  it('updates drawing when reduced-motion preference changes and unsubscribes', () => {
    const canvas = fakeCanvas();
    let matches = false;
    let listener: (() => void) | undefined;
    let removed = false;
    dom.window.matchMedia = () =>
      ({
        get matches() {
          return matches;
        },
        addEventListener: (_type: string, callback: () => void) => {
          listener = callback;
        },
        removeEventListener: (_type: string, callback: () => void) => {
          removed = callback === listener;
        },
      }) as any;
    const effect = createIdleEffect(dom.window.document);
    const initial = canvas.fills();

    canvas.advance(40);
    expect(canvas.fills()).to.be.above(initial);

    matches = true;
    listener?.();
    const reduced = canvas.fills();
    canvas.advance(40);
    expect(canvas.fills()).to.equal(reduced);

    matches = false;
    listener?.();
    canvas.advance(40);
    expect(canvas.fills()).to.be.above(reduced);

    effect.destroy();
    expect(removed).to.equal(true);
  });

  it('supports legacy reduced-motion media-query listeners', () => {
    const canvas = fakeCanvas();
    let matches = false;
    let listener: (() => void) | undefined;
    let removed = false;
    dom.window.matchMedia = () =>
      ({
        get matches() {
          return matches;
        },
        addListener: (callback: () => void) => {
          listener = callback;
        },
        removeListener: (callback: () => void) => {
          removed = callback === listener;
        },
      }) as any;
    const effect = createIdleEffect(dom.window.document);
    matches = true;
    listener?.();
    const reduced = canvas.fills();
    canvas.advance(40);
    expect(canvas.fills()).to.equal(reduced);
    effect.destroy();
    expect(removed).to.equal(true);
  });

  it('draws nothing while paused, and once when still', () => {
    const canvas = fakeCanvas();
    const doc = dom.window.document;
    const effect = createIdleEffect(doc, { logoUrl: 'logo.png' });
    effect.setPaused(true);
    expect(effect.el.classList.contains('castmill-idle-paused')).to.equal(true);
    expect(effect.el.classList.contains('castmill-idle-hidden')).to.equal(
      false
    );
    const paused = canvas.fills();
    canvas.advance(40);
    expect(canvas.fills()).to.equal(paused);
    const css = doc.getElementById('castmill-idle-effect-style').textContent;
    expect(css).to.contain('.castmill-idle-paused .castmill-idle-logo');
    effect.setPaused(false);
    canvas.advance(40);
    expect(canvas.fills()).to.be.above(paused);
    effect.destroy();

    const still = createIdleEffect(doc, { still: true });
    expect(still.el.classList.contains('castmill-idle-still')).to.equal(true);
    expect(still.el.classList.contains('castmill-idle-entering')).to.equal(
      false
    );
    const drawn = canvas.fills();
    still.setPaused(false);
    canvas.advance(40);
    expect(canvas.fills()).to.equal(drawn);
    still.destroy();
  });

  it('eases each light around its looping keyframes', () => {
    const frames: Array<[number, number, number]> = [
      [0, 0, 1],
      [10, 0, 1],
    ];
    expect(lightFrame(frames, 10, 0)).to.deep.equal([0, 0, 1]);
    expect(lightFrame(frames, 10, 2.5)[0]).to.be.closeTo(5, 1e-9);
    expect(lightFrame(frames, 10, 5)).to.deep.equal([10, 0, 1]);
    // It loops back to the first frame.
    expect(lightFrame(frames, 10, 10)).to.deep.equal([0, 0, 1]);
  });

  describe('in a layout zone without a playlist', () => {
    const layoutItem = () => ({
      name: 'layout',
      duration: 10000,
      widget: {
        name: 'Layout Widget',
        template: {
          name: 'layout-ref-widget',
          type: 'layout',
          opts: { layoutRef: { key: 'options.layoutRef' } },
          style: { width: '100%', height: '100%' },
        },
      },
      config: {
        data: {},
        options: {
          layoutRef: {
            layoutId: 2,
            aspectRatio: '16:9',
            zones: {
              zones: [
                { id: 'z1', rect: { x: 0, y: 0, width: 50, height: 50 } },
              ],
            },
            zonePlaylistMap: { z1: { playlistId: 3 } },
          },
        },
      },
    });

    const resources = {
      getMedia: async (url: string) => url,
      refreshMedia: async (url: string) => url,
    } as any;

    const render = (target: 'preview' | 'poster' | 'thumbnail') => {
      const layer = Layer.fromJSON(layoutItem() as any, resources, { target });
      const root = dom.window.document.getElementById('root');
      const renderer = new Renderer(root);
      let ready = false;
      const subscription = renderer.show(layer, 0).subscribe(() => {
        ready = true;
      });
      const effect = root.querySelector('[data-castmill-idle]') as HTMLElement;
      const queue = new Playlist('device', resources);
      queue.add(layer);
      const player = new Player(queue, renderer);
      const cleanUp = () => {
        player.stop();
        subscription.unsubscribe();
        renderer.clear();
        layer.unload();
      };
      return { effect, ready, root, player, cleanUp };
    };

    it('shows the effect without text on screens', () => {
      const { effect, ready, cleanUp } = render('poster');
      try {
        expect(ready).to.equal(true);
        expect(effect).to.not.equal(null);
        expect(effect.textContent).to.equal('');
        expect(effect.parentElement?.hasAttribute('data-empty-zone')).to.equal(
          true
        );
      } finally {
        cleanUp();
      }
    });

    it('names the empty zone in previews', () => {
      const { effect, cleanUp } = render('preview');
      try {
        expect(effect.textContent).to.equal('No playlist selected');
        expect(effect.hasAttribute('aria-hidden')).to.equal(false);
      } finally {
        cleanUp();
      }
    });

    it('shows a still frame in thumbnails', () => {
      const { effect, player, cleanUp } = render('thumbnail');
      try {
        expect(effect.classList.contains('castmill-idle-still')).to.equal(true);
        player.play({ loop: true });
        expect(effect.classList.contains('castmill-idle-still')).to.equal(true);
        player.stop();
        expect(effect.classList.contains('castmill-idle-still')).to.equal(true);
      } finally {
        cleanUp();
      }
    });

    for (const target of ['poster', 'preview'] as const) {
      it(`pauses and resumes ${target} effects with playback`, () => {
        const { effect, player, cleanUp } = render(target);
        const paused = () => effect.classList.contains('castmill-idle-paused');
        try {
          expect(paused()).to.equal(true);
          player.play({ loop: true });
          expect(paused()).to.equal(false);
          player.stop();
          expect(paused()).to.equal(true);
          player.play({ loop: true });
          expect(paused()).to.equal(false);
          player.stop();
          expect(paused()).to.equal(true);
        } finally {
          cleanUp();
        }
      });
    }

    it('removes the effect when the layout is cleared', () => {
      const { root, cleanUp } = render('poster');
      cleanUp();
      expect(root.querySelector('[data-castmill-idle]')).to.equal(null);
    });
  });
});

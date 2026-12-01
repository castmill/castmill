import { expect } from 'chai';
import { afterEach, beforeEach, describe, it } from 'mocha';
// @ts-ignore jsdom is hoisted from other workspaces without type declarations.
import { JSDOM } from 'jsdom';
import {
  createIdleEffect,
  Layer,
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
  });

  afterEach(() => {
    keys.forEach((key) => {
      globals[key] = saved[key];
    });
  });

  it('draws moving lights with legacy-compatible CSS', () => {
    const doc = dom.window.document;
    const effect = createIdleEffect(doc);
    doc.body.appendChild(effect.el);

    const lights = effect.el.querySelectorAll<HTMLElement>(
      '.castmill-idle-light'
    );
    expect(lights).to.have.length(3);
    lights.forEach((light: HTMLElement) => {
      expect(light.style.background).to.contain('radial-gradient');
      expect(light.style.animationName).to.match(/^castmill-idle-/);
    });
    expect(effect.el.querySelector('.castmill-idle-vignette')).to.not.equal(
      null
    );
    expect(effect.el.querySelector('.castmill-idle-mark')).to.equal(null);
    expect(effect.el.getAttribute('aria-hidden')).to.equal('true');

    const css = doc.getElementById('castmill-idle-effect-style').textContent;
    // Chrome 38 needs the prefixed animations; Grid and blend modes are
    // unsupported there.
    expect(css).to.contain('@-webkit-keyframes castmill-idle-a');
    expect(css).to.contain('@keyframes castmill-idle-a');
    expect(css).to.not.match(/display:\s*grid|mix-blend-mode|filter:/);
  });

  it('adds its style to a document only once', () => {
    const doc = dom.window.document;
    createIdleEffect(doc);
    createIdleEffect(doc);
    expect(doc.querySelectorAll('#castmill-idle-effect-style')).to.have.length(
      1
    );
  });

  it('shows an optional logo and label', () => {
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
  });

  it('hides, pauses and removes itself', () => {
    const doc = dom.window.document;
    const effect = createIdleEffect(doc, { still: true });
    doc.body.appendChild(effect.el);
    expect(effect.el.classList.contains('castmill-idle-still')).to.equal(true);

    effect.setVisible(false);
    expect(effect.el.classList.contains('castmill-idle-hidden')).to.equal(true);
    effect.setVisible(true);
    expect(effect.el.classList.contains('castmill-idle-hidden')).to.equal(
      false
    );

    effect.destroy();
    expect(effect.el.parentNode).to.equal(null);
  });

  it('pauses lights and the mark without hiding them', () => {
    const doc = dom.window.document;
    const effect = createIdleEffect(doc, { logoUrl: 'logo.png' });
    effect.setPaused(true);
    expect(effect.el.classList.contains('castmill-idle-paused')).to.equal(true);
    expect(effect.el.classList.contains('castmill-idle-hidden')).to.equal(
      false
    );
    const css = doc.getElementById('castmill-idle-effect-style').textContent;
    expect(css).to.contain('.castmill-idle-paused .castmill-idle-light');
    expect(css).to.contain('.castmill-idle-paused .castmill-idle-mark');
    expect(css).to.contain(
      '-webkit-animation-play-state:paused;animation-play-state:paused'
    );
    effect.setPaused(false);
    expect(effect.el.classList.contains('castmill-idle-paused')).to.equal(
      false
    );
  });

  it('does not resume still or hidden effects when unpaused', () => {
    const doc = dom.window.document;
    for (const still of [true, false]) {
      const effect = createIdleEffect(doc, { still, label: 'Nothing here' });
      doc.body.appendChild(effect.el);
      effect.setVisible(still);
      effect.setPaused(true);
      effect.setPaused(false);
      for (const selector of ['.castmill-idle-light', '.castmill-idle-mark']) {
        expect(
          dom.window.getComputedStyle(effect.el.querySelector(selector))
            .animationPlayState
        ).to.equal('paused');
      }
      effect.destroy();
    }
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

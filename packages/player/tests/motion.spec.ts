import { expect } from 'chai';
import { describe, it } from 'mocha';
// @ts-ignore jsdom is hoisted from other workspaces without type declarations.
import { JSDOM } from 'jsdom';
import { firstValueFrom } from 'rxjs';

import { TemplateWidget } from '../dist/index.js';
import {
  applyMotion,
  motionAnimation,
  motionKeyframes,
  MOTION_EFFECTS,
  resolveMotion,
  sameMotion,
} from '../src/widgets/template/motion';
import { Timeline } from '../src/widgets/template/timeline';

const globals = globalThis as any;

const withDom = async (run: (dom: any) => Promise<void> | void) => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>');
  const keys = [
    'window',
    'document',
    'Node',
    'HTMLElement',
    'Element',
    'MutationObserver',
    'getComputedStyle',
    'Image',
  ];
  const saved: Record<string, unknown> = {};
  keys.forEach((key) => {
    saved[key] = globals[key];
  });
  globals.window = dom.window;
  globals.document = dom.window.document;
  globals.Node = dom.window.Node;
  globals.HTMLElement = dom.window.HTMLElement;
  globals.Element = dom.window.Element;
  globals.MutationObserver = dom.window.MutationObserver;
  globals.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  globals.Image = class {
    complete = true;
    naturalWidth = 100;
    src = '';
    onload = null;
    onerror = null;
  };
  try {
    await run(dom);
  } finally {
    keys.forEach((key) => {
      globals[key] = saved[key];
    });
  }
};

describe('Motion', () => {
  describe('resolveMotion', () => {
    it('accepts an effect name', () => {
      expect(resolveMotion('zoom-in')).to.deep.equal({ effect: 'zoom-in' });
    });

    it('returns no motion for none, empty and unknown values', () => {
      for (const value of [
        'none',
        '',
        undefined,
        null,
        'spin',
        42,
        [],
        { effect: 'none' },
        { effect: 'spin' },
      ]) {
        expect(resolveMotion(value), String(value)).to.equal(undefined);
      }
    });

    it('accepts an object and resolves its fields', () => {
      const options: Record<string, unknown> = {
        effect: 'pan-left',
        scale: '1.3',
        duration: 5000,
        ease: 'none',
      };
      const resolve = (option: unknown) =>
        option && typeof option === 'object' && 'key' in (option as object)
          ? options[(option as { key: string }).key]
          : option;

      expect(
        resolveMotion(
          {
            effect: { key: 'effect' },
            scale: { key: 'scale' },
            duration: { key: 'duration' },
            ease: { key: 'ease' },
          },
          resolve
        )
      ).to.deep.equal({
        effect: 'pan-left',
        scale: 1.3,
        duration: 5000,
        ease: 'none',
      });
      expect(resolveMotion({ key: 'effect' }, resolve)).to.deep.equal({
        effect: 'pan-left',
      });
    });

    it('ignores invalid numbers', () => {
      expect(
        resolveMotion({ effect: 'zoom-out', scale: -1, duration: 'soon' })
      ).to.deep.equal({ effect: 'zoom-out' });
    });
  });

  it('compares motions by value', () => {
    expect(sameMotion({ effect: 'zoom-in' }, { effect: 'zoom-in' })).to.equal(
      true
    );
    expect(sameMotion(undefined, undefined)).to.equal(true);
    expect(sameMotion({ effect: 'zoom-in' }, undefined)).to.equal(false);
    expect(
      sameMotion({ effect: 'zoom-in' }, { effect: 'zoom-in', scale: 1.3 })
    ).to.equal(false);
    expect(sameMotion({ effect: 'zoom-in' }, { effect: 'zoom-out' })).to.equal(
      false
    );
  });

  describe('motionKeyframes', () => {
    it('zooms in and out', () => {
      expect(motionKeyframes('zoom-in')).to.deep.equal({
        from: { scale: 1, xPercent: 0, yPercent: 0 },
        to: { scale: 1.2, xPercent: 0, yPercent: 0 },
      });
      expect(motionKeyframes('zoom-out')).to.deep.equal({
        from: { scale: 1.2, xPercent: 0, yPercent: 0 },
        to: { scale: 1, xPercent: 0, yPercent: 0 },
      });
    });

    it('pans in every direction without revealing the edges', () => {
      expect(motionKeyframes('pan-left')).to.deep.equal({
        from: { scale: 1.2, xPercent: 8, yPercent: 0 },
        to: { scale: 1.2, xPercent: -8, yPercent: 0 },
      });
      expect(motionKeyframes('pan-right')!.to.xPercent).to.equal(8);
      expect(motionKeyframes('pan-up')!.to.yPercent).to.equal(-8);
      expect(motionKeyframes('pan-down')!.to.yPercent).to.equal(8);

      for (const effect of MOTION_EFFECTS) {
        const keyframes = motionKeyframes(effect, 1.5, () => 0.5);
        if (!keyframes) continue;
        for (const state of [keyframes.from, keyframes.to]) {
          // A target scaled by s overflows each side by (s - 1) / 2.
          const room = ((state.scale - 1) / 2) * 100;
          expect(Math.abs(state.xPercent), effect).to.be.at.most(room);
          expect(Math.abs(state.yPercent), effect).to.be.at.most(room);
        }
      }
    });

    it('zooms in while drifting for ken-burns', () => {
      expect(motionKeyframes('ken-burns')).to.deep.equal({
        from: { scale: 1, xPercent: 0, yPercent: 0 },
        to: { scale: 1.2, xPercent: 8, yPercent: 8 },
      });
    });

    it('clamps the scale', () => {
      expect(motionKeyframes('zoom-in', 5)!.to.scale).to.equal(2);
      expect(motionKeyframes('zoom-in', 1)!.to.scale).to.equal(1.05);
      expect(motionKeyframes('zoom-in', NaN)!.to.scale).to.equal(1.2);
    });

    it('picks one of the other effects at random', () => {
      expect(motionKeyframes('random', 1.2, () => 0)).to.deep.equal(
        motionKeyframes('zoom-in')
      );
      expect(motionKeyframes('random', 1.2, () => 0.9999)).to.deep.equal(
        motionKeyframes('ken-burns')
      );
    });

    it('has no keyframes for none', () => {
      expect(motionKeyframes('none')).to.equal(undefined);
    });
  });

  describe('motionAnimation', () => {
    it('lasts the given duration with a smooth ease', () => {
      expect(motionAnimation({ effect: 'zoom-in' }, 8000)).to.deep.equal({
        keyframes: [
          { set: { scale: 1, xPercent: 0, yPercent: 0 } },
          {
            to: {
              scale: 1.2,
              xPercent: 0,
              yPercent: 0,
              duration: 8,
              ease: 'sine.inOut',
            },
          },
        ],
      });
      expect(
        motionAnimation({ effect: 'zoom-in', ease: 'none' }, 8000)!.keyframes[1]
          .to!.ease
      ).to.equal('none');
    });

    it('has no animation without motion or duration', () => {
      expect(motionAnimation(undefined, 8000)).to.equal(undefined);
      expect(motionAnimation({ effect: 'zoom-in' }, 0)).to.equal(undefined);
    });
  });

  describe('applyMotion', () => {
    it('adds a seekable motion to the timeline and removes it', () =>
      withDom((dom) => {
        const timeline = new Timeline('motion');
        const target = dom.window.document.createElement('div');

        const cleanUp = applyMotion(
          timeline,
          target,
          { effect: 'zoom-in' },
          10000
        );
        expect(timeline.items).to.have.length(1);
        expect(timeline.items[0].start).to.equal(0);
        expect(timeline.items[0].duration).to.equal(10000);
        expect(timeline.duration()).to.equal(10000);
        // The first frame (scale 1) is set before playback.
        expect(target.style.transform).to.not.equal('');
        expect(target.style.transform).to.not.contain('scale(');

        timeline.seek(10000);
        expect(target.style.transform).to.contain('scale(1.2');

        cleanUp();
        timeline.pause();
        expect(timeline.items).to.have.length(0);
        expect(target.style.transform).to.equal('');
      }));

    it('prefers the duration of the motion', () =>
      withDom((dom) => {
        const timeline = new Timeline('motion');
        const target = dom.window.document.createElement('div');
        const cleanUp = applyMotion(
          timeline,
          target,
          { effect: 'pan-left', duration: 4000 },
          10000
        );
        expect(timeline.items[0].duration).to.equal(4000);
        // Pans start zoomed in, before playback.
        expect(target.style.transform).to.contain('scale(1.2');
        expect(target.style.transform).to.contain('8%');
        cleanUp();
      }));

    it('does nothing without motion', () =>
      withDom((dom) => {
        const timeline = new Timeline('motion');
        const target = dom.window.document.createElement('div');
        applyMotion(timeline, target, undefined, 10000)();
        expect(timeline.items).to.have.length(0);
      }));
  });

  describe('image component', () => {
    const showImage = (
      opts: Record<string, unknown>,
      options: Record<string, unknown>,
      run: (root: HTMLElement, widget: TemplateWidget) => Promise<void> | void,
      getMedia: (url: string) => Promise<string | void> = async (url) =>
        `/cached/${url}`
    ) =>
      withDom(async (dom) => {
        const widget = new TemplateWidget({ getMedia } as any, {
          widget: {
            name: 'image-motion',
            template: { type: 'image', name: 'image', opts },
          } as any,
          config: { options, data: {} } as any,
          globals: { target: 'poster' } as any,
        });
        const root = dom.window.document.getElementById('root')!;
        try {
          await firstValueFrom(widget.show(root, 0));
          await run(root, widget);
        } finally {
          widget.stop();
          await widget.unload();
        }
      });

    it('moves the image inside a clipping frame for the display time', () =>
      showImage(
        {
          url: { key: 'options.url' },
          autozoom: { key: 'options.autozoom' },
          motion: { key: 'options.motion' },
        },
        { url: 'photo.jpg', autozoom: true, motion: 'zoom-in', duration: 6 },
        (root, widget) => {
          const frame = root.querySelector(
            '[data-component="image"]'
          ) as HTMLElement;
          const layer = frame.querySelector('[data-motion]') as HTMLElement;

          expect(frame.style.overflow).to.equal('hidden');
          expect(frame.style.position).to.equal('relative');
          expect(frame.style.backgroundImage).to.equal('');
          expect(layer.getAttribute('data-motion')).to.equal('zoom-in');
          expect(layer.style.backgroundImage).to.contain('/cached/photo.jpg');
          expect(layer.style.backgroundSize).to.equal('cover');
          expect(layer.style.position).to.equal('absolute');

          const timeline = (widget as any).timeline;
          expect(timeline.items).to.have.length(1);
          expect(timeline.items[0].duration).to.equal(6000);
          timeline.seek(6000);
          expect(layer.style.transform).to.contain('scale(1.2');
          timeline.pause();
        }
      ));

    it('keeps the image display duration independent of motion duration', () =>
      showImage(
        {
          url: { key: 'options.url' },
          duration: 20000,
          motion: { key: 'options.motion' },
        },
        { url: 'photo.jpg', motion: { effect: 'zoom-in', duration: 4000 } },
        (_root, widget) => {
          const timeline = (widget as any).timeline as Timeline;
          const motionItem = timeline.items.find(
            (item) => item.excludeFromDurationSource
          );
          expect(motionItem?.duration).to.equal(20000);
          expect(timeline.duration()).to.equal(20000);
          expect(widget.duration()).to.equal(20000);
          expect(motionItem?.child.duration()).to.equal(4);
        }
      ));

    it('updates the default motion length when another component sets the duration', () =>
      showImage(
        {
          url: { key: 'options.url' },
          motion: { key: 'options.motion' },
        },
        { url: 'photo.jpg', motion: 'zoom-in' },
        (_root, widget) => {
          const timeline = (widget as any).timeline as Timeline;
          const videoItem = {
            start: 0,
            duration: 20000,
            child: {
              duration: () => 20000,
              seek: () => {},
              play: () => {},
              pause: () => {},
            },
          };
          timeline.add(videoItem);
          const motionItem = timeline.items.find(
            (item) => item.excludeFromDurationSource
          );
          expect(motionItem?.duration).to.equal(20000);
          expect(timeline.duration()).to.equal(20000);
          timeline.remove(videoItem);
          expect(timeline.duration()).to.equal(10000);
        }
      ));

    it('uses a render-only Blob URL for cached data images and revokes it on cleanup', async () => {
      const blobs: Blob[] = [];
      const revoked: string[] = [];
      let background = '';
      await withDom(async (dom) => {
        dom.window.URL.createObjectURL = (blob: Blob) => {
          blobs.push(blob);
          return 'blob:motion-image';
        };
        dom.window.URL.revokeObjectURL = (url: string) => revoked.push(url);
        const widget = new TemplateWidget(
          { getMedia: async () => 'data:image/png;base64,AA==' } as any,
          {
            widget: {
              name: 'image-motion',
              template: {
                type: 'image',
                name: 'image',
                opts: { url: 'photo.png', motion: 'zoom-in' },
              },
            } as any,
            config: { options: {}, data: {} } as any,
            globals: { target: 'poster' } as any,
          }
        );
        const root = dom.window.document.getElementById('root')!;
        try {
          await firstValueFrom(widget.show(root, 0));
          const layer = root.querySelector('[data-motion]') as HTMLElement;
          background = layer.style.backgroundImage;
        } finally {
          widget.stop();
          await widget.unload();
        }
      });

      expect(background).to.contain('blob:motion-image');
      expect(blobs).to.have.length(1);
      expect(revoked).to.deep.equal(['blob:motion-image']);
    });

    it('starts paginated image motion with its page and repeats each list cycle', async () => {
      await withDom(async (dom) => {
        const globals = globalThis as any;
        const savedRequestAnimationFrame = globals.requestAnimationFrame;
        const savedRect =
          dom.window.HTMLElement.prototype.getBoundingClientRect;
        const rect = {
          x: 0,
          y: 0,
          top: 0,
          right: 400,
          bottom: 200,
          left: 0,
          width: 400,
          height: 200,
          toJSON: () => ({}),
        };
        globals.requestAnimationFrame = (callback: () => void) =>
          setTimeout(callback, 0);
        dom.window.HTMLElement.prototype.getBoundingClientRect = () =>
          rect as any;
        const widget = new TemplateWidget(
          { getMedia: async (url: string) => `/cached/${url}` } as any,
          {
            widget: {
              name: 'paginated-images',
              template: {
                type: 'paginated-list',
                name: 'pages',
                opts: {
                  items: { key: 'data.images' },
                  pageDuration: 5,
                  pageSize: 1,
                },
                component: {
                  type: 'image',
                  name: 'page-image',
                  opts: { url: { key: '$.url' }, motion: 'zoom-in' },
                },
              },
            } as any,
            config: {
              options: {},
              data: { images: [{ url: 'first.png' }, { url: 'second.png' }] },
            } as any,
            globals: { target: 'poster' } as any,
          }
        );
        const root = dom.window.document.getElementById('root')!;
        try {
          await firstValueFrom(widget.show(root, 0));
          const motionItems = (widget as any).timeline.items.filter(
            (item: any) => item.excludeFromDuration
          );
          expect(
            motionItems
              .map((item: any) => item.start)
              .sort((a: number, b: number) => a - b)
          ).to.deep.equal([0, 6000]);
          expect(motionItems).to.have.length(2);
          motionItems.forEach((item: any) => {
            expect(item.duration).to.equal(13000);
            expect(item.child.repeat()).to.equal(-1);
            expect(item.child.repeatDelay()).to.equal(8);
          });
        } finally {
          widget.stop();
          await widget.unload();
          dom.window.HTMLElement.prototype.getBoundingClientRect = savedRect;
          if (savedRequestAnimationFrame) {
            globals.requestAnimationFrame = savedRequestAnimationFrame;
          } else {
            delete globals.requestAnimationFrame;
          }
        }
      });
    });

    it('keeps a still image without motion', () =>
      showImage(
        { url: { key: 'options.url' }, motion: { key: 'options.motion' } },
        { url: 'photo.jpg', motion: 'none' },
        (root, widget) => {
          const image = root.querySelector(
            '[data-component="image"]'
          ) as HTMLElement;

          expect(image.querySelector('[data-motion]')).to.equal(null);
          expect(image.style.overflow).to.equal('');
          expect(image.style.backgroundImage).to.contain('/cached/photo.jpg');
          expect((widget as any).timeline.items).to.have.length(0);
        }
      ));
  });
});

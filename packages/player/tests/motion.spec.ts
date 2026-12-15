import { expect } from 'chai';
import { describe, it } from 'mocha';
// @ts-ignore jsdom is hoisted from other workspaces without type declarations.
import { JSDOM } from 'jsdom';
import { firstValueFrom, NEVER, Observable, Subject } from 'rxjs';
import { useFakeTimers } from 'sinon';
import { gsap } from 'gsap';

import { Layer, TemplateWidget } from '../dist/index.js';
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
    it('turns on a random effect per item with true', () => {
      expect(resolveMotion(true)).to.deep.equal({ effect: 'random' });
      expect(resolveMotion('true')).to.deep.equal({ effect: 'random' });
      expect(resolveMotion(false)).to.equal(undefined);
      expect(resolveMotion('false')).to.equal(undefined);
    });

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
      };
      const resolve = (option: unknown) =>
        option && typeof option === 'object' && 'key' in (option as object)
          ? options[(option as { key: string }).key]
          : option;

      expect(
        resolveMotion(
          { effect: { key: 'effect' }, scale: { key: 'scale' } },
          resolve
        )
      ).to.deep.equal({ effect: 'pan-left', scale: 1.3 });
      expect(resolveMotion({ key: 'effect' }, resolve)).to.deep.equal({
        effect: 'pan-left',
      });
    });

    it('ignores invalid numbers', () => {
      expect(resolveMotion({ effect: 'zoom-out', scale: -1 })).to.deep.equal({
        effect: 'zoom-out',
      });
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
    it('moves at a constant speed for the duration and the overrun', () => {
      expect(motionAnimation({ effect: 'zoom-in' }, 8000)).to.deep.equal({
        keyframes: [
          { set: { scale: 1, xPercent: 0, yPercent: 0 } },
          {
            to: {
              scale: 1.2,
              xPercent: 0,
              yPercent: 0,
              duration: 12,
              ease: 'none',
            },
          },
        ],
      });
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
        // It keeps moving while the item transitions out.
        expect(timeline.items[0].duration).to.equal(15000);
        expect(timeline.items[0].decorative).to.equal(true);
        expect(timeline.items[0].coast).to.equal(true);
        // Decorative: the motion never sets the timeline's duration.
        expect(timeline.duration()).to.equal(0);
        // The first frame (scale 1) is set before playback.
        expect(target.style.transform).to.not.equal('');
        expect(target.style.transform).to.not.contain('scale(');

        timeline.seek(15000);
        expect(target.style.transform).to.contain('scale(1.2');

        cleanUp();
        timeline.pause();
        expect(timeline.items).to.have.length(0);
        expect(target.style.transform).to.equal('');
      }));

    it('keeps moving after playback ends, until the next seek', () =>
      withDom((dom) => {
        const clock = useFakeTimers();
        const timeline = new Timeline('motion');
        const target = dom.window.document.createElement('div');
        const cleanUp = applyMotion(
          timeline,
          target,
          { effect: 'zoom-in' },
          10000
        );
        const motion = timeline.items[0].child as gsap.core.Timeline;
        try {
          timeline.play(0);
          clock.tick(1000);
          expect(motion.paused()).to.equal(false);

          // Playback ends (e.g. the item transitions out): it carries on.
          timeline.pause({ coast: true });
          expect(motion.paused()).to.equal(false);
          expect(timeline.isPlaying(timeline.items[0])).to.equal(false);

          // Unloading the item seeks it, which stops the motion.
          timeline.seek(0);
          expect(motion.paused()).to.equal(true);

          timeline.play(0);
          timeline.pause();
          expect(motion.paused()).to.equal(true);
        } finally {
          cleanUp();
          clock.restore();
        }
      }));

    it('carries on when the timeline loops instead of jumping back', () =>
      withDom((dom) => {
        const clock = useFakeTimers();
        const timeline = new Timeline('motion', {
          loop: true,
          duration: 10000,
        });
        const target = dom.window.document.createElement('div');
        const cleanUp = applyMotion(
          timeline,
          target,
          { effect: 'zoom-in' },
          10000
        );
        const motion = timeline.items[0].child as gsap.core.Timeline;
        try {
          timeline.play(9900);
          motion.seek(9.9);
          clock.tick(200);
          // Wrapped to the start, but the motion was not sent back.
          expect(timeline.time).to.be.below(1000);
          expect(motion.paused()).to.equal(false);
          expect(motion.time()).to.be.above(9);
        } finally {
          timeline.pause();
          cleanUp();
          clock.restore();
        }
      }));

    it('starts pans zoomed in', () =>
      withDom((dom) => {
        const timeline = new Timeline('motion');
        const target = dom.window.document.createElement('div');
        const cleanUp = applyMotion(
          timeline,
          target,
          { effect: 'pan-left' },
          10000
        );
        // Pans start zoomed in, before playback.
        expect(target.style.transform).to.contain('scale(1.2');
        expect(target.style.transform).to.contain('8%');
        cleanUp();
      }));

    it('leaves the duration to the content', () =>
      withDom((dom) => {
        const timeline = new Timeline('motion');
        const target = dom.window.document.createElement('div');
        const cleanUp = applyMotion(
          timeline,
          target,
          { effect: 'zoom-in' },
          10000
        );
        timeline.add({ start: 0, duration: 4000, child: new Timeline('x') });
        expect(timeline.duration()).to.equal(4000);
        cleanUp();
        timeline.pause();
      }));

    it('does nothing without motion', () =>
      withDom((dom) => {
        const timeline = new Timeline('motion');
        const target = dom.window.document.createElement('div');
        applyMotion(timeline, target, undefined, 10000)();
        expect(timeline.items).to.have.length(0);
      }));

    it('stops the widget on cancellation, but not when its slot ends', () =>
      withDom(() => {
        let playbackTornDown = false;
        let stopped = false;
        let stoppedAfterTeardown = false;
        const widget = {
          play: () =>
            new Observable<string>(() => () => {
              playbackTornDown = true;
            }),
          stop: () => {
            stopped = true;
            stoppedAfterTeardown = playbackTornDown;
          },
        };
        const layer = new Layer('test', { widget: widget as any });
        const timer$ = new Subject<number>();
        const completed = layer.play(timer$).subscribe();

        timer$.next(0);
        timer$.complete();
        expect(completed.closed).to.equal(true);
        expect(stopped).to.equal(false);

        playbackTornDown = false;
        const cancelled = layer.play(NEVER).subscribe();
        cancelled.unsubscribe();
        expect(stopped).to.equal(true);
        expect(stoppedAfterTeardown).to.equal(true);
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
          expect(timeline.items[0].duration).to.equal(9000);
          timeline.seek(9000);
          expect(layer.style.transform).to.contain('scale(1.2');
          timeline.pause();
        }
      ));

    it('lasts the display time without changing it', () =>
      showImage(
        { url: { key: 'options.url' }, motion: { key: 'options.motion' } },
        { url: 'photo.jpg', motion: 'pan-left', duration: 20 },
        (_root, widget) => {
          const timeline = (widget as any).timeline as Timeline;
          expect(timeline.items).to.have.length(1);
          expect(timeline.items[0].duration).to.equal(30000);
          expect(widget.duration()).to.equal(20000);
        }
      ));

    it('uses the image duration when the widget has none', () =>
      showImage(
        { url: { key: 'options.url' }, motion: 'zoom-in' },
        { url: 'photo.jpg' },
        (_root, widget) => {
          const timeline = (widget as any).timeline as Timeline;
          expect(timeline.items[0].duration).to.equal(15000);
          expect(widget.duration()).to.equal(10000);
        }
      ));

    describe('in an auto-duration group', () => {
      const showGroup = (
        images: Record<string, unknown>[],
        run: (widget: TemplateWidget) => void
      ) =>
        withDom(async (dom) => {
          const widget = new TemplateWidget(
            { getMedia: async (url: string) => `/cached/${url}` } as any,
            {
              widget: {
                name: 'image-motion-group',
                template: {
                  type: 'group',
                  name: 'group',
                  components: images.map((opts, index) => ({
                    type: 'image',
                    name: `image-${index}`,
                    opts: { url: `photo-${index}.jpg`, ...opts },
                  })),
                },
              } as any,
              config: { options: {}, data: {} } as any,
              globals: { target: 'poster' } as any,
            }
          );
          const root = dom.window.document.getElementById('root')!;
          try {
            await firstValueFrom(widget.show(root, 0));
            run(widget);
          } finally {
            widget.stop();
            await widget.unload();
          }
        });

      it('keeps the content duration beside a longer still image', () =>
        showGroup(
          [{ motion: 'zoom-in', duration: 10000 }, { duration: 20000 }],
          (widget) => {
            const timeline = (widget as any).timeline as Timeline;
            expect(timeline.items).to.have.length(1);
            expect(timeline.items[0].duration).to.equal(15000);
            expect(widget.duration()).to.equal(20000);

            const clock = useFakeTimers();
            try {
              timeline.play(0);
              clock.tick(11000);
              expect(timeline.time).to.equal(11000);
            } finally {
              timeline.pause();
              clock.restore();
            }
          }
        ));

      it('gives each moving image its own duration', () =>
        showGroup(
          [
            { motion: 'zoom-in', duration: 10000 },
            { motion: 'pan-left', duration: 20000 },
          ],
          (widget) => {
            const timeline = (widget as any).timeline as Timeline;
            const durations = timeline.items
              .map((item) => item.duration)
              .sort((a, b) => a! - b!);
            expect(durations).to.deep.equal([15000, 30000]);
            expect(widget.duration()).to.equal(20000);
          }
        ));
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

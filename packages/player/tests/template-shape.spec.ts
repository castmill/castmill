import { expect } from 'chai';
import { afterEach, beforeEach, describe, it } from 'mocha';
// @ts-ignore jsdom is hoisted from other workspaces without type declarations.
import { JSDOM } from 'jsdom';
import { NEVER, firstValueFrom } from 'rxjs';

import {
  TemplateWidget,
  resolveKey,
  widgetShape,
  widgetSize,
  baseFontSize,
  previewScreenScale,
} from '../dist/index.js';

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const SIZES: [number, number, string, string][] = [
  [1920, 1080, 'landscape', 'regular'],
  [1080, 1920, 'portrait', 'regular'],
  [1000, 1000, 'square', 'regular'],
  [3840, 1080, 'wide', 'regular'],
  [3840, 720, 'ultrawide', 'regular'],
  [640, 360, 'landscape', 'compact'],
];

describe('Template @shape and @size globals', () => {
  const g = globalThis as any;
  const keys = [
    'window',
    'document',
    'Node',
    'HTMLElement',
    'Element',
    'MutationObserver',
    'getComputedStyle',
    'requestAnimationFrame',
    'cancelAnimationFrame',
  ];
  const saved: Record<string, unknown> = {};
  let dom: any;
  let root: HTMLElement;
  let widget: TemplateWidget | undefined;

  beforeEach(() => {
    dom = new JSDOM('<!doctype html><div id="root"></div>');
    keys.forEach((key) => {
      saved[key] = g[key];
      g[key] = key === 'window' ? dom.window : dom.window[key];
    });
    g.document = dom.window.document;
    g.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
    g.requestAnimationFrame = (callback: () => void) => {
      const id = setTimeout(callback, 0);
      id.unref?.();
      return id;
    };
    g.cancelAnimationFrame = (id: any) => clearTimeout(id);
    root = dom.window.document.getElementById('root');
  });

  afterEach(async () => {
    await widget?.unload();
    widget = undefined;
    keys.forEach((key) => (g[key] = saved[key]));
  });

  const label = (name: string, key: string) => ({
    type: 'text',
    name,
    opts: { text: { key, default: 'none' } },
  });

  // A template that shows both globals and uses them in `$styles` and `when`.
  const template = (fontScale: boolean) => ({
    type: 'group',
    name: 'root',
    fontScale,
    components: [
      label('shape', '@shape'),
      label('size', '@size'),
      {
        type: 'group',
        name: 'styled',
        style: { color: 'blue' },
        $styles: [{ filter: { '@shape': 'wide' }, style: { color: 'red' } }],
        components: [],
      },
      {
        type: 'group',
        name: 'strip',
        when: {
          switch: {
            key: '@shape',
            cases: { wide: true, ultrawide: true, default: false },
          },
        },
        components: [],
      },
    ],
  });

  const show = async (
    fontScale = true,
    templateJson: any = template(fontScale),
    globals: Record<string, unknown> = {}
  ) => {
    widget = new TemplateWidget(
      { getMedia: async (url: string) => url } as any,
      {
        widget: { name: 'shape-test', template: templateJson } as any,
        config: { options: {}, data: {} } as any,
        globals: { target: 'poster', ...globals } as any,
      }
    );
    await firstValueFrom(widget.show(root, 0));
    const el = root.querySelector('[data-component="template"]') as HTMLElement;
    const size = { width: 0, height: 0 };
    Object.defineProperty(el, 'clientWidth', { get: () => size.width });
    Object.defineProperty(el, 'clientHeight', { get: () => size.height });
    const resize = async (width: number, height: number) => {
      size.width = width;
      size.height = height;
      dom.window.dispatchEvent(new dom.window.Event('resize'));
      await settle();
    };
    return { el, resize };
  };

  const named = (name: string) =>
    root.querySelector(`[data-name="${name}"]`) as HTMLElement | null;
  const textOf = (name: string) => named(name)?.textContent;

  it('classifies widget sizes with the documented thresholds', () => {
    SIZES.forEach(([width, height, shape, size]) => {
      expect(widgetShape(width, height), `${width}x${height}`).to.equal(shape);
      expect(
        widgetSize(baseFontSize(width, height)),
        `${width}x${height}`
      ).to.equal(size);
    });
    // Boundaries: 0.8 and 1.3 open the next shape, 2.4 and 4 close theirs.
    expect(widgetShape(799, 1000)).to.equal('portrait');
    expect(widgetShape(800, 1000)).to.equal('square');
    expect(widgetShape(1300, 1000)).to.equal('landscape');
    expect(widgetShape(2400, 1000)).to.equal('landscape');
    expect(widgetShape(2401, 1000)).to.equal('wide');
    expect(widgetShape(4000, 1000)).to.equal('wide');
    expect(widgetShape(4001, 1000)).to.equal('ultrawide');
    // 800×480 is 4.17px and stays regular.
    expect(widgetSize(baseFontSize(800, 480))).to.equal('regular');
    expect(widgetShape(0, 1080)).to.equal(undefined);
    expect(widgetShape(1920, 0)).to.equal(undefined);
    expect(widgetSize(null)).to.equal(undefined);
  });

  it('resolves @shape and @size for each stubbed widget size', async () => {
    const { resize } = await show();
    // Not laid out yet: bindings fall back to their defaults.
    expect(textOf('shape')).to.equal('none');
    expect(textOf('size')).to.equal('none');
    for (const [width, height, shape, size] of SIZES) {
      await resize(width, height);
      expect(textOf('shape'), `${width}x${height}`).to.equal(shape);
      expect(textOf('size'), `${width}x${height}`).to.equal(size);
    }
  });

  it('changes the shape on a resize that keeps the base font', async () => {
    const { el, resize } = await show();
    await resize(1920, 1080);
    expect(el.style.fontSize).to.equal('10px');
    expect(textOf('shape')).to.equal('landscape');
    await resize(3840, 1080);
    expect(el.style.fontSize).to.equal('10px');
    expect(textOf('shape')).to.equal('wide');
    expect(textOf('size')).to.equal('regular');
  });

  it('re-evaluates $styles and when after a resize', async () => {
    const { resize } = await show();
    await resize(1920, 1080);
    expect(named('styled')!.style.color).to.equal('blue');
    expect(named('strip')).to.equal(null);

    await resize(3840, 1080);
    expect(named('styled')!.style.color).to.equal('red');
    expect(named('strip')).to.not.equal(null);

    await resize(1080, 1920);
    expect(named('styled')!.style.color).to.equal('blue');
    expect(named('strip')).to.equal(null);
  });

  it('gives a scaled-down preview the size of the screen it stands for', async () => {
    let scale = 3;
    const { el, resize } = await show(true, template(true), {
      screenScale: () => scale,
    });
    await resize(640, 360);
    // The rendered base font stays that of the preview…
    expect(el.style.fontSize).to.equal(`${baseFontSize(640, 360)}px`);
    // …but the design is the one of a 1920×1080 screen.
    expect(textOf('size')).to.equal('regular');
    expect(textOf('shape')).to.equal('landscape');

    scale = 1;
    await resize(641, 360);
    expect(textOf('size')).to.equal('compact');
  });

  it('gives an ultrawide preview the size the device shows', async () => {
    let preview: HTMLElement | undefined;
    const { el, resize } = await show(true, template(true), {
      screenScale: previewScreenScale(() => preview),
    });
    preview = el;
    // A 3840×720 bar is regular on the device, but its half-size preview's
    // own base font is compact…
    expect(widgetSize(baseFontSize(3840, 720))).to.equal('regular');
    expect(widgetSize(baseFontSize(1920, 360))).to.equal('compact');
    // …so the preview follows the screen and shows the device's design.
    await resize(1920, 360);
    expect(textOf('size')).to.equal('regular');
    expect(textOf('shape')).to.equal('ultrawide');
  });

  it('ignores invalid screen scales', async () => {
    for (const scale of [0, -2, NaN, Infinity]) {
      const { resize } = await show(true, template(true), {
        screenScale: () => scale,
      });
      await resize(640, 360);
      expect(textOf('size'), String(scale)).to.equal('compact');
      await widget?.unload();
      widget = undefined;
      root.innerHTML = '';
    }
  });

  it('computes preview scales against a 1080p screen', () => {
    const element = (width: number, height: number) =>
      ({ clientWidth: width, clientHeight: height }) as HTMLElement;
    expect(previewScreenScale(() => element(640, 360))()).to.equal(3);
    expect(previewScreenScale(() => element(360, 640))()).to.equal(3);
    expect(previewScreenScale(() => element(3840, 2160))()).to.equal(0.5);
    expect(previewScreenScale(() => element(400, 400))()).to.equal(2.7);
    // A 3840×1080 (32:9) preview at half size is that screen.
    expect(previewScreenScale(() => element(1920, 540))()).to.equal(2);
    // A 3840×720 bar previewed at 1920×360 keeps a 1080 px short side
    // (the long side would give 1, a compact design the device never shows).
    expect(previewScreenScale(() => element(1920, 360))()).to.equal(3);
    expect(previewScreenScale(() => element(0, 0))()).to.equal(1);
    expect(previewScreenScale(() => null)()).to.equal(1);
    expect(
      previewScreenScale(() => element(960, 540), {
        width: 3840,
        height: 2160,
      })()
    ).to.equal(4);
    // With the real screen size the scale is exact.
    expect(
      previewScreenScale(() => element(1920, 360), {
        width: 3840,
        height: 720,
      })()
    ).to.equal(2);
  });

  it('leaves @shape and @size undefined without fontScale', async () => {
    const { el, resize } = await show(false);
    await resize(3840, 1080);
    expect(el.style.fontSize).to.equal('');
    expect(textOf('shape')).to.equal('none');
    expect(textOf('size')).to.equal('none');
    expect(named('styled')!.style.color).to.equal('blue');
    expect(named('strip')).to.equal(null);
  });

  it('stays reactive through spread copies of the globals', async () => {
    // Paged lists render each page with `{ ...props.globals }`.
    const { resize } = await show(true, {
      type: 'group',
      name: 'root',
      fontScale: true,
      components: [
        {
          type: 'paginated-list',
          name: 'pages',
          opts: {
            activeOnly: true,
            items: ['one'],
            pageDuration: 5,
            pageSize: 1,
          },
          component: label('page-shape', '@shape'),
        },
      ],
    });
    await resize(1920, 1080);
    await settle();
    expect(textOf('page-shape')).to.equal('landscape');
    await resize(1000, 1000);
    expect(textOf('page-shape')).to.equal('square');
  });

  describe('children mounted by a resize while paused', () => {
    const onWide = {
      switch: { key: '@shape', cases: { wide: true, default: false } },
    };
    const rooted = (component: any) => ({
      type: 'group',
      name: 'root',
      fontScale: true,
      components: [component],
    });

    it('seeks a video to the paused position without playing it', async () => {
      const proto = dom.window.HTMLMediaElement.prototype;
      proto.load = () => {};
      proto.pause = () => {};
      let plays = 0;
      proto.play = () => {
        plays++;
        return Promise.resolve();
      };
      const { resize } = await show(
        true,
        rooted({
          type: 'video',
          name: 'clip',
          when: onWide,
          opts: { url: 'https://example.com/clip.mp4', size: 'contain' },
        })
      );
      await resize(1920, 1080);
      widget!.seek(4000);

      const mountVideo = async () => {
        await resize(3840, 1080);
        const video = named('clip') as HTMLVideoElement;
        const seeks: number[] = [];
        Object.defineProperty(video, 'currentTime', {
          get: () => seeks[seeks.length - 1] ?? 0,
          set: (time: number) => seeks.push(time),
        });
        Object.defineProperty(video, 'duration', { value: 20 });
        Object.defineProperty(video, 'readyState', { value: 4 });
        video.dispatchEvent(new dom.window.Event('loadedmetadata'));
        video.dispatchEvent(new dom.window.Event('canplaythrough'));
        return seeks;
      };

      expect(await mountVideo()).to.deep.equal([4]);
      // Unmounted and mounted again: it was the timeline's only child.
      await resize(1920, 1080);
      expect(named('clip')).to.equal(null);
      expect(await mountVideo()).to.deep.equal([4]);
      expect(plays).to.equal(0);
    });

    it('leaves a video mounted by the next show alone after an unload', async () => {
      const proto = dom.window.HTMLMediaElement.prototype;
      proto.load = () => {};
      proto.pause = () => {};
      widget = new TemplateWidget(
        { getMedia: async (url: string) => url } as any,
        {
          widget: {
            name: 'video-test',
            template: {
              type: 'video',
              name: 'clip',
              opts: { url: 'https://example.com/clip.mp4' },
            },
          } as any,
          config: { options: {}, data: {} } as any,
          globals: { target: 'poster' } as any,
        }
      );
      const showVideo = async () => {
        const shown = firstValueFrom(widget!.show(root, 0));
        await settle();
        const video = root.querySelector('video')!;
        const seeks: number[] = [];
        Object.defineProperty(video, 'currentTime', {
          get: () => 0,
          set: (time: number) => seeks.push(time),
        });
        Object.defineProperty(video, 'duration', { value: 20 });
        Object.defineProperty(video, 'readyState', { value: 4 });
        video.dispatchEvent(new dom.window.Event('loadedmetadata'));
        video.dispatchEvent(new dom.window.Event('canplaythrough'));
        await shown;
        return seeks;
      };

      await showVideo();
      widget.seek(4000);
      await widget.unload();
      // Only the next show's own seek to its offset (plus its load time),
      // not the frame where the previous show was left.
      const seeks = await showVideo();
      expect(seeks).to.have.length(1);
      expect(seeks[0]).to.be.below(1);
    });

    it('shows the page of the paused position in a list', async () => {
      const { resize } = await show(
        true,
        rooted({
          type: 'paginated-list',
          name: 'posts',
          when: onWide,
          opts: {
            activeOnly: true,
            pageSize: 1,
            pageDuration: 5,
            items: ['one', 'two', 'three'].map((message) => ({ message })),
          },
          component: {
            type: 'text',
            name: 'message',
            opts: { text: { key: '$.message' } },
          },
        })
      );
      await resize(1920, 1080);
      widget!.seek(7000);
      await resize(3840, 1080);
      await settle();
      expect(textOf('message')).to.equal('two');
    });

    describe('a layout zone', () => {
      const textItem = (text: string, duration: number) => ({
        duration,
        widget: {
          name: 'Text',
          template: {
            type: 'text',
            name: 'zone-text',
            opts: { text },
          },
        },
        config: { options: {}, data: {} },
      });
      const videoItem = (duration: number) => ({
        duration,
        widget: {
          name: 'Video',
          template: {
            type: 'video',
            name: 'zone-video',
            opts: { url: 'https://example.com/clip.mp4' },
          },
        },
        config: { options: {}, data: {} },
      });
      const layout = (items: any[]) =>
        rooted({
          type: 'layout',
          name: 'layout',
          when: onWide,
          opts: {
            containers: [
              {
                playlist: { name: 'zone', items },
                rect: { x: 0, y: 0, width: 100, height: 100 },
              },
            ],
          },
        });
      const wait = (ms: number) =>
        new Promise((resolve) => setTimeout(resolve, ms));

      it('shows the frame of a repeating zone past its duration', async () => {
        const { resize } = await show(
          true,
          layout([textItem('one', 1000), textItem('two', 2000)])
        );
        await resize(1920, 1080);
        // One loop of the 3000 ms zone and 1000 ms into the next one.
        widget!.seek(4000);
        await resize(3840, 1080);
        await settle();
        expect(textOf('zone-text')).to.equal('two');
      });

      it('plays a zone whose first item was replaced by the paused frame', async () => {
        const proto = dom.window.HTMLMediaElement.prototype;
        proto.load = () => {};
        proto.pause = () => {};
        proto.play = () => Promise.resolve();
        // The video never gets ready, so only the catch-up frame shows.
        const { resize } = await show(
          true,
          layout([videoItem(200), textItem('two', 200), textItem('three', 200)])
        );
        await resize(1920, 1080);
        widget!.seek(300);
        await resize(3840, 1080);
        await settle();
        expect(textOf('zone-text')).to.equal('two');

        const playing = widget!.play(NEVER).subscribe();
        try {
          await wait(350);
          expect(textOf('zone-text')).to.equal('three');
        } finally {
          playing.unsubscribe();
          widget!.stop();
        }
      });
    });

    it('keeps a list mounted while paused when its page changes', async () => {
      const { resize } = await show(
        true,
        rooted({
          type: 'paginated-list',
          name: 'posts',
          when: onWide,
          opts: {
            activeOnly: true,
            pageSize: 1,
            pageDuration: 5,
            items: ['one', 'two', 'three'].map((message) => ({ message })),
          },
          component: {
            type: 'text',
            name: 'message',
            opts: { text: { key: '$.message' } },
          },
        })
      );
      await resize(1920, 1080);
      widget!.seek(7000);
      await resize(3840, 1080);
      await settle();
      expect(textOf('message')).to.equal('two');
      // Its effect must not depend on what the seek on mount read, or a
      // page change would remove and re-add the list (pausing it).
      const timeline = (widget as any).timeline;
      const remove = timeline.remove.bind(timeline);
      let removes = 0;
      timeline.remove = (item: unknown) => {
        removes++;
        remove(item);
      };
      widget!.seek(12000);
      await settle();
      expect(textOf('message')).to.equal('three');
      expect(removes).to.equal(0);
    });
  });

  it('reads the accessors from a spread copy in resolveKey', () => {
    let shape: string | undefined = 'portrait';
    const accessors = {
      shapeAccessor: () => shape,
      sizeAccessor: () => 'compact',
    };
    const globals = { ...accessors };
    expect(resolveKey('@shape', {} as any, null, globals)).to.deep.equal([
      'portrait',
      undefined,
    ]);
    shape = 'wide';
    expect(resolveKey('@shape', {} as any, null, globals)[0]).to.equal('wide');
    expect(resolveKey('@size', {} as any, null, globals)[0]).to.equal(
      'compact'
    );
    shape = undefined;
    const [value, error] = resolveKey('@shape', {} as any, null, globals);
    expect(value).to.equal(undefined);
    expect(error).to.be.instanceOf(Error);
    // Older hosts and non-fontScale templates have no accessors.
    expect(resolveKey('@size', {} as any, null, {})[1]).to.be.instanceOf(Error);
    expect(resolveKey('@size', {} as any, null, undefined as any)[0]).to.equal(
      undefined
    );
  });
});

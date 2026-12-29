/*
 * Text `autoscroll`: a fitted text that doesn't fit even at
 * `autoscroll.minSize` stays at that size and glides upwards, without making
 * the widget last longer.
 */
import { expect } from 'chai';
import { afterEach, beforeEach, describe, it } from 'mocha';
// @ts-ignore jsdom is hoisted from other workspaces without type declarations.
import { JSDOM } from 'jsdom';
// @ts-ignore Node built-ins have no type declarations in this package.
import { readFileSync } from 'node:fs';
import { firstValueFrom } from 'rxjs';

import { TemplateWidget } from '../dist/index.js';
import { lintTemplate } from '../dist/lint.js';
import { resolveOption } from '../src/widgets/template/binding';
import { balanceCaption } from '../src/widgets/template/text-autofit';

const messagesTemplate = JSON.parse(
  readFileSync(
    new URL('./fixtures/messages-template.json', import.meta.url),
    'utf8'
  )
);

const BOX = 100;

describe('text autoscroll', function () {
  this.timeout(10000);

  const g = globalThis as any;
  const keys = [
    'window',
    'document',
    'Node',
    'HTMLElement',
    'Element',
    'MutationObserver',
    // jsdom has none: texts refit on window resize events instead.
    'ResizeObserver',
    'getComputedStyle',
  ];
  const saved: Record<string, unknown> = {};
  let dom: any;
  let widget: TemplateWidget | undefined;
  let observer: MutationObserver | undefined;
  let rafs: unknown[] = [];
  // The text's height per em of font size.
  let heightPerEm = 0;
  // The text's width per em, unless it wraps in the box (0: the box's width).
  let widthPerEm = 0;
  let boxWidth = BOX;

  const isText = (el: HTMLElement) =>
    el.parentElement?.getAttribute('data-component') === 'text';
  const textHeight = (el: HTMLElement) =>
    (parseFloat(el.style.fontSize) || 1) * heightPerEm;
  const textWidth = (el: HTMLElement) =>
    widthPerEm && el.style.maxWidth !== '100%'
      ? (parseFloat(el.style.fontSize) || 1) * widthPerEm
      : BOX;
  const layout: Record<string, PropertyDescriptor> = {
    getBoundingClientRect: {
      configurable: true,
      writable: true,
      value(this: HTMLElement) {
        const height = isText(this) ? textHeight(this) : BOX;
        const width = isText(this) ? textWidth(this) : BOX;
        return {
          x: 0,
          y: 0,
          top: 0,
          left: 0,
          right: width,
          bottom: height,
          width,
          height,
          toJSON: () => ({}),
        };
      },
    },
    clientHeight: { configurable: true, get: () => BOX },
    clientWidth: { configurable: true, get: () => boxWidth },
    offsetHeight: {
      configurable: true,
      get(this: HTMLElement) {
        return isText(this) ? textHeight(this) : BOX;
      },
    },
  };
  // The original descriptors of every stubbed prototype.
  const stubbed = new Map<
    any,
    Record<string, PropertyDescriptor | undefined>
  >();
  // Stubs the HTMLElement prototype in a node's own prototype chain (it owns
  // offsetHeight).
  const stub = (node: any) => {
    let proto = node;
    while (
      proto &&
      !Object.prototype.hasOwnProperty.call(proto, 'offsetHeight')
    ) {
      proto = Object.getPrototypeOf(proto);
    }
    if (!proto || stubbed.has(proto)) return;
    const originals: Record<string, PropertyDescriptor | undefined> = {};
    for (const name of Object.keys(layout)) {
      originals[name] = Object.getOwnPropertyDescriptor(proto, name);
      Object.defineProperty(proto, name, layout[name]);
    }
    stubbed.set(proto, originals);
  };

  beforeEach(() => {
    widthPerEm = 0;
    boxWidth = BOX;
    dom = new JSDOM('<!doctype html><div id="root"></div>');
    keys.forEach((key) => {
      saved[key] = g[key];
      g[key] = key === 'window' ? dom.window : dom.window[key];
    });
    g.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
    // Other specs may leave a frame callback of a closed window behind.
    rafs = [g.requestAnimationFrame, g.cancelAnimationFrame];
    g.requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);
    g.cancelAnimationFrame = (id: any) => clearTimeout(id);

    // jsdom has no layout: the text box is BOX px square and the text is
    // `heightPerEm` px tall per em (the fitted size is set in em). Solid
    // clones nodes from the window of the spec that first rendered a text,
    // and adopted nodes keep that window's prototypes: stub those.
    const root = dom.window.document.getElementById('root');
    stub(root);
    const watcher = new dom.window.MutationObserver((records: any[]) =>
      records.forEach((record) =>
        record.addedNodes.forEach(
          (node: any) => node.nodeType === 1 && stub(node)
        )
      )
    );
    watcher.observe(root, { childList: true, subtree: true });
    observer = watcher;
  });

  afterEach(async () => {
    await widget?.unload();
    widget = undefined;
    observer?.disconnect();
    stubbed.forEach((originals, proto) => {
      for (const [name, descriptor] of Object.entries(originals)) {
        if (descriptor) Object.defineProperty(proto, name, descriptor);
        else delete proto[name];
      }
    });
    stubbed.clear();
    dom.window.close();
    keys.forEach((key) => (g[key] = saved[key]));
    // GSAP's ticker keeps calling these, so keep the shims unless others were
    // installed.
    if (rafs[0]) [g.requestAnimationFrame, g.cancelAnimationFrame] = rafs;
  });

  const show = async (text: string, duration = 10) => {
    widget = new TemplateWidget(
      { getMedia: async (url: string) => url } as any,
      {
        widget: {
          name: 'story',
          template: {
            type: 'text',
            name: 'story',
            opts: {
              text,
              autofit: { maxSize: 3 },
              autoscroll: {
                minSize: 1,
                delay: 1,
                hold: 1,
                duration,
                fade: 0,
              },
            },
            style: { width: '100%', height: '100%' },
          },
        } as any,
        config: { options: {}, data: {} } as any,
        globals: { target: 'default' } as any,
      }
    );
    await firstValueFrom(
      widget.show(dom.window.document.getElementById('root'), 0)
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The first fit may measure nodes before their window's layout was
    // stubbed: refit now that it is.
    dom.window.dispatchEvent(new dom.window.Event('resize'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    return dom.window.document.querySelector(
      '[data-component="text"] > span'
    ) as HTMLElement;
  };

  const translateY = (el: HTMLElement) => {
    const match = /translate(?:3d)?\(\s*[-\d.]+px,\s*([-\d.]+)px/.exec(
      el.style.transform
    );
    return match ? parseFloat(match[1]) : 0;
  };

  describe('Messages system template', () => {
    it('balances short captions without adding lines or splitting a long word', () => {
      const line = document.createElement('span');
      line.textContent = 'Announcements this week';
      line.style.lineHeight = '20px';
      line.style.width = '100%';
      const width = () => parseFloat(line.style.width);
      Object.defineProperties(line, {
        offsetHeight: { get: () => (width() >= 55 ? 40 : 60) },
        clientWidth: { get: width },
        scrollWidth: { get: () => Math.max(68, width()) },
      });
      balanceCaption(line);
      expect(width()).to.be.within(68, 70);
      expect(line.style.wordWrap).to.equal('');
      line.textContent = 'Announcements\nthis week';
      line.style.width = '100%';
      balanceCaption(line);
      expect(width()).to.equal(100);
    });

    it('preserves theme colours while shading only the selected media and layout', () => {
      const contrast = messagesTemplate.components.find(
        (node: { name: string }) => node.name === 'contrast'
      ).style.background;
      const shade = (options: Record<string, string>) =>
        resolveOption(contrast, { options, data: {} }, {}, {});
      for (const theme of ['night', 'poster', 'brand']) {
        const plain = shade({ theme });
        expect(shade({ theme, background: 'none', overlay: 'none' })).to.equal(
          plain
        );
        for (const background of ['image', 'video']) {
          const media = { theme, background };
          expect(shade(media)).to.equal(plain);
          expect(shade({ ...media, overlay: 'themed' })).to.equal(plain);
          expect(shade({ ...media, overlay: 'none' })).to.equal('none');
          const subtle = { ...media, overlay: 'subtle' };
          const rgb = theme === 'poster' ? '255,255,255' : '0,0,0';
          expect(shade(subtle))
            .to.include('radial-gradient')
            .and.include(`rgba(${rgb},`);
          expect(shade({ ...subtle, layout: 'editorial' }))
            .to.include('linear-gradient(to top')
            .and.include(`rgba(${rgb},`);
        }
      }
    });

    const showMessages = async (options: Record<string, unknown>) => {
      widget = new TemplateWidget({ getMedia: async () => undefined } as any, {
        widget: {
          name: 'Messages',
          slug: 'messages',
          template: messagesTemplate,
        },
        config: { options, data: {} } as any,
        globals: {
          target: 'preview',
          showPreviewFrames: true,
          freezePreviewDuringLoad: true,
        },
      });
      await firstValueFrom(
        widget.show(dom.window.document.getElementById('root'), 0)
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      return widget;
    };
    const copy = () =>
      dom.window.document.querySelector(
        '[data-name="message-copy"] > span'
      ) as HTMLElement;

    for (const ratio of [3, 16 / 3]) {
      it(`centers editorial copy around a divider at ${ratio}:1 only with support`, async () => {
        boxWidth = BOX * ratio;
        heightPerEm = 1;
        const current = await showMessages({
          messages: [
            {
              text: 'Welcome to Design Week',
              support: 'Check in at the main entrance',
            },
            { text: 'Welcome' },
          ],
          layout: 'editorial',
          motion: 'still',
        });
        // The template root may come from a previously rendered jsdom window.
        dom.window.dispatchEvent(new dom.window.Event('resize'));
        const area = dom.window.document.querySelector(
          '[data-name="safe-area"]'
        );
        expect(
          parseFloat(area.style.top) * 2 + parseFloat(area.style.height)
        ).to.equal(100);
        expect(copy().style.marginTop).to.equal(copy().style.marginBottom);
        expect(copy().children[1].getAttribute('aria-hidden')).to.equal('true');
        expect(copy().children[2].textContent).to.equal(
          'Check in at the main entrance'
        );
        await firstValueFrom(current.seek(10000));
        expect(copy().children).to.have.length(1);
        expect(copy().querySelector('[aria-hidden]')).to.equal(null);
      });
    }

    it('seeks to a settled preview for every message, including missing background video', async () => {
      expect(lintTemplate({ template: messagesTemplate })).to.deep.equal([]);
      heightPerEm = 1;
      const current = await showMessages({
        background: 'video',
        video: { files: { preview: { uri: 'offline.mp4' } } },
        messages: [
          { text: '<b>Hello</b>', support: 'Team' },
          { text: 'مرحبا' },
          { text: '歓迎' },
        ],
        motion: 'full',
      });
      expect(current.duration()).to.equal(30000);
      expect(copy().querySelector('b')).to.equal(null);
      expect(copy().children).to.have.length(2);
      for (const [index, text] of [
        '<b>Hello</b>Team',
        'مرحبا',
        '歓迎',
      ].entries()) {
        await firstValueFrom(current.seek(index * 10000));
        expect(copy().textContent).to.equal(text);
        expect(
          (copy().firstElementChild as HTMLElement).style.opacity
        ).to.equal('1');
      }
      expect(copy().children).to.have.length(1);
      await firstValueFrom(current.seek(0));
      expect(copy().textContent).to.equal('<b>Hello</b>Team');
    });

    it('scrolls both lines as one surface and clears the density warning after resize', async () => {
      heightPerEm = 100;
      const reports: unknown[] = [];
      dom.window.document.addEventListener(
        'castmill-message-density',
        (event: CustomEvent) => reports.push(event.detail)
      );
      const current = await showMessages({
        messages: [{ text: 'Greeting', support: 'From all of us' }],
        page_duration: 5.5,
        layout: 'editorial',
        theme: 'brand',
        motion: 'still',
      });
      expect(current.duration()).to.equal(5500);
      expect(reports).to.deep.include({
        index: 0,
        text: 'Greeting',
        support: 'From all of us',
        dense: true,
      });
      await firstValueFrom(current.seek(5200));
      expect(translateY(copy())).to.be.lessThan(-400);
      expect(copy().children).to.have.length(2);
      expect((copy().firstElementChild as HTMLElement).style.opacity).to.equal(
        ''
      );
      heightPerEm = 1;
      dom.window.dispatchEvent(new dom.window.Event('resize'));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(reports[reports.length - 1]).to.deep.equal({
        index: 0,
        text: 'Greeting',
        support: 'From all of us',
        dense: false,
      });
      expect(translateY(copy())).to.equal(0);
    });
  });

  it('stops shrinking at minSize and scrolls the rest into view', async () => {
    // 400px at 1em in a 100px box: it never fits.
    heightPerEm = 400;
    const text = await show('A very long description');

    expect(text.style.fontSize).to.equal('1em');
    expect(text.style.display).to.equal('inline-block');

    await firstValueFrom(widget!.seek(500));
    expect(translateY(text)).to.equal(0);

    // Halfway through the scroll (from 1s to 9s), ease in-out.
    await firstValueFrom(widget!.seek(5000));
    expect(translateY(text)).to.be.closeTo(-150, 1);

    await firstValueFrom(widget!.seek(9500));
    expect(translateY(text)).to.be.closeTo(-300, 1);
  });

  it('leaves short items time to scroll to the end', async () => {
    heightPerEm = 400;
    // The delay and hold (1s each) alone outlast this 1.5s item.
    const text = await show('A very long description', 1.5);

    await firstValueFrom(widget!.seek(1400));
    expect(translateY(text)).to.be.closeTo(-300, 1);
  });

  it('breaks a word wider than the box at minSize', async () => {
    heightPerEm = 400;
    // An unbroken URL: 300px at 1em in a 100px box.
    widthPerEm = 300;
    const text = await show('https://example.com/a/very/long/unbroken/path');

    expect(text.style.fontSize).to.equal('1em');
    expect(text.style.maxWidth).to.equal('100%');
    expect(text.style.overflowWrap).to.equal('break-word');
  });

  it('keeps words whole when the text is only too tall', async () => {
    heightPerEm = 400;
    const text = await show('A very long description');

    expect(text.style.maxWidth).to.equal('');
    expect(text.style.overflowWrap).to.equal('normal');
  });

  it('never makes the widget last longer', async () => {
    heightPerEm = 400;
    await show('A very long description', 30);

    expect(widget!.duration()).to.be.below(30000);
  });

  it('only fits a text that fits', async () => {
    heightPerEm = 30;
    const text = await show('Short');

    expect(parseFloat(text.style.fontSize)).to.be.above(1);
    await firstValueFrom(widget!.seek(5000));
    expect(translateY(text)).to.equal(0);
  });
});

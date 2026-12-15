/*
 * Text `autoscroll`: a fitted text that doesn't fit even at
 * `autoscroll.minSize` stays at that size and glides upwards, without making
 * the widget last longer.
 */
import { expect } from 'chai';
import { afterEach, beforeEach, describe, it } from 'mocha';
// @ts-ignore jsdom is hoisted from other workspaces without type declarations.
import { JSDOM } from 'jsdom';
import { firstValueFrom } from 'rxjs';

import { TemplateWidget } from '../dist/index.js';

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

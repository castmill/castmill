import { expect } from 'chai';
import { afterEach, beforeEach, describe, it } from 'mocha';
// @ts-ignore jsdom is hoisted from other workspaces without type declarations.
import { JSDOM } from 'jsdom';
// @ts-ignore Node built-ins have no type declarations in this package.
import { readFileSync } from 'fs';
import { firstValueFrom, Subject } from 'rxjs';
import { spy, useFakeTimers } from 'sinon';

import { TemplateWidget, Layer, Renderer } from '../dist/index.js';
import { stubScrollerLayout } from './scroller-layout';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const painted = () => new Promise((resolve) => setTimeout(resolve, 60));

describe('TemplateWidget.show', () => {
  const globals = globalThis as any;
  const saved: Record<string, unknown> = {};
  const keys = [
    'window',
    'document',
    'Node',
    'HTMLElement',
    'Element',
    'MutationObserver',
    'ResizeObserver',
    'getComputedStyle',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'Image',
    'FontFace',
  ];
  let dom: any;

  beforeEach(() => {
    dom = new JSDOM('<!doctype html><div id="root"></div>');
    keys.forEach((key) => {
      saved[key] = globals[key];
      globals[key] = key === 'window' ? dom.window : dom.window[key];
    });
    globals.document = dom.window.document;
    globals.requestAnimationFrame = (callback: () => void) =>
      setTimeout(callback, 0);
    globals.cancelAnimationFrame = (id: ReturnType<typeof setTimeout>) =>
      clearTimeout(id);
    // jsdom does not implement media loading.
    dom.window.HTMLMediaElement.prototype.load = () => {};
  });

  afterEach(() => {
    keys.forEach((key) => {
      globals[key] = saved[key];
    });
  });

  const createVideoWidget = () =>
    new TemplateWidget({ getMedia: async (url: string) => url } as any, {
      widget: {
        name: 'video',
        template: {
          type: 'video',
          name: 'video',
          opts: { url: 'https://example.com/clip.mp4' },
        },
      } as any,
      config: { options: {}, data: {} } as any,
      globals: { target: 'poster' },
    });

  it('registers one message listener only while a template widget is mounted', async () => {
    const win: Window = dom.window;
    const add = spy(win, 'addEventListener');
    const remove = spy(win, 'removeEventListener');
    const root = dom.window.document.getElementById('root');
    const widget = new TemplateWidget({} as any, {
      widget: {
        name: 'text',
        template: { type: 'text', opts: { text: 'Ready' } },
      } as any,
      config: { options: {}, data: {} } as any,
      globals: { target: 'poster' },
    });
    const messageHandlers = (calls: unknown[][]) =>
      calls
        .filter(([type]) => type === 'message')
        .map(([, handler]) => handler);
    try {
      expect(messageHandlers(add.args)).to.have.length(0);
      await firstValueFrom(widget.show(root, 0));
      await firstValueFrom(widget.show(root, 0));
      expect(messageHandlers(add.args)).to.have.length(1);
      await widget.unload();
      await firstValueFrom(widget.show(root, 0));
      await widget.unload();
      expect(messageHandlers(add.args)).to.have.length(2);
      expect(messageHandlers(remove.args)).to.deep.equal(
        messageHandlers(add.args)
      );
    } finally {
      await widget.unload();
      add.restore();
      remove.restore();
    }
  });

  it('distinguishes a pending image cache lookup from image load/decode without logging the URL', async () => {
    let finishLookup!: (url: string) => void;
    const getMedia = () =>
      new Promise<string>((resolve) => {
        finishLookup = resolve;
      });
    let finishLoad: (() => void) | undefined;
    let finishDecode!: () => void;
    globals.Image = class {
      onload: (() => void) | null = null;
      decode() {
        return new Promise<void>((resolve) => {
          finishDecode = resolve;
        });
      }
      set src(url: string) {
        if (url) finishLoad = () => this.onload?.();
      }
    };
    const secretUrl = 'https://example.com/photo.png?token=private';
    const widget = new TemplateWidget({ getMedia } as any, {
      widget: {
        name: 'photo',
        template: { type: 'image', opts: { url: secretUrl } },
      } as any,
      config: { options: {}, data: {} } as any,
      globals: { target: 'poster' },
    });
    const subscription = widget
      .show(dom.window.document.getElementById('root'), 0)
      .subscribe();
    try {
      expect(widget.samplePlayback()[0]).to.deep.include({
        pending: 'Image cache lookup',
      });
      finishLookup(secretUrl);
      await flush();
      const photo = document.querySelector<HTMLElement>(
        '[data-component=image]'
      )!;
      expect(photo.style.backgroundImage).to.contain(secretUrl);
      expect(photo.hasAttribute('data-image-ready')).to.equal(false);
      expect(widget.samplePlayback()[0]).to.deep.include({
        pending: 'Image load/decode',
      });
      expect(JSON.stringify(widget.samplePlayback())).not.to.contain(secretUrl);
      finishLoad?.();
      await flush();
      expect(photo.hasAttribute('data-image-ready')).to.equal(false);
      finishDecode();
      await flush();
      expect(photo.dataset.imageReady).to.equal('true');
      expect(widget.samplePlayback()).to.deep.equal([]);
    } finally {
      subscription.unsubscribe();
      await widget.unload();
    }
  });

  it('shows an optional image immediately while its cache lookup continues', async () => {
    let finishLookup!: (url: string) => void;
    let finishLoad!: () => void;
    globals.Image = class {
      onload: (() => void) | null = null;
      set src(url: string) {
        if (url) finishLoad = () => this.onload?.();
      }
    };
    const widget = new TemplateWidget(
      {
        getMedia: () =>
          new Promise<string>((resolve) => {
            finishLookup = resolve;
          }),
      } as any,
      {
        widget: {
          name: 'photo',
          template: {
            type: 'image',
            opts: {
              url: 'https://example.com/optional.png',
              optional: true,
              motion: 'zoom-in',
            },
          },
        } as any,
        config: { options: {}, data: {} } as any,
        globals: { target: 'poster' },
      }
    );
    const onReady = spy();
    const root = dom.window.document.getElementById('root');
    const subscription = widget.show(root, 0).subscribe(onReady);
    try {
      await flush();
      expect(onReady.calledOnce).to.equal(true);
      expect(widget.samplePlayback()[0].pending).to.equal('Image cache lookup');
      finishLookup('https://example.com/optional.png');
      await flush();
      const layer = root.querySelector(
        '[data-component=image] > [data-motion]'
      );
      expect(layer.style.backgroundImage).to.contain('optional.png');
      expect(layer.hasAttribute('data-image-ready')).to.equal(false);
      finishLoad();
      await flush();
      expect(widget.samplePlayback()).to.deep.equal([]);
      expect(layer.dataset.imageReady).to.equal('true');
      expect(layer.parentElement.hasAttribute('data-image-ready')).to.equal(
        false
      );
    } finally {
      finishLookup('https://example.com/optional.png');
      subscription.unsubscribe();
      await widget.unload();
    }
  });

  it('recovers an optional library photo after an outage without blocking the message', async () => {
    const url = 'https://example.com/library.jpg';
    const getMedia = spy(async () => url);
    const blocked = spy();
    let online = false;
    globals.Image = class {
      onload?: () => void;
      onerror?: () => void;
      set src(value: string) {
        if (value) (online ? this.onload : this.onerror)?.();
      }
    };
    const widget = new TemplateWidget({ getMedia } as any, {
      widget: {
        name: 'photo',
        template: {
          type: 'image',
          opts: { url, optional: true, retryOptional: true },
        },
      } as any,
      config: { options: {}, data: {} } as any,
      globals: { target: 'poster', setPlaybackBlocked: blocked },
    });
    const clock = useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const onReady = spy();
    const root = dom.window.document.getElementById('root');
    const subscription = widget.show(root, 0).subscribe(onReady);
    try {
      await clock.tickAsync(4999);
      const photo = root.querySelector('[data-component=image]');
      expect(photo.style.backgroundImage).to.equal('');
      expect(onReady.calledOnce).to.equal(true);
      expect(getMedia.calledOnce).to.equal(true);
      online = true;
      await clock.tickAsync(1);
      expect(photo.style.backgroundImage).to.contain(url);
      await clock.tickAsync(60000);
      expect(getMedia.calledTwice).to.equal(true);
      expect(blocked.args.some(([, reason]) => !!reason)).to.equal(false);
      expect(onReady.calledOnce).to.equal(true);
    } finally {
      subscription.unsubscribe();
      await widget.unload();
      clock.restore();
    }
  });

  it('reports an image ready from its original source after five seconds of waiting for the cache', async () => {
    const sourceUrl = 'https://example.com/original.png';
    const cachedUrl = 'https://example.com/cached.png';
    let finishLookup!: (url: string) => void;
    const getMedia = () =>
      new Promise<string>((resolve) => {
        finishLookup = resolve;
      });
    const loadedUrls: string[] = [];
    globals.Image = class {
      onload: (() => void) | null = null;
      set src(url: string) {
        if (!url) return;
        loadedUrls.push(url);
        this.onload?.();
      }
    };
    const widget = new TemplateWidget({ getMedia } as any, {
      widget: {
        name: 'photo',
        template: { type: 'image', opts: { url: sourceUrl } },
      } as any,
      config: { options: {}, data: {} } as any,
      globals: { target: 'poster' },
    });
    const clock = useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const onReady = spy();
    const root = dom.window.document.getElementById('root');
    const subscription = widget.show(root, 0).subscribe(onReady);
    try {
      await clock.tickAsync(4999);
      expect(onReady.called).to.equal(false);
      expect(loadedUrls).to.deep.equal([]);

      await clock.tickAsync(1);
      expect(onReady.calledOnce).to.equal(true);
      expect(loadedUrls).to.deep.equal([sourceUrl]);
      expect(widget.samplePlayback()).to.deep.equal([]);

      finishLookup(cachedUrl);
      await clock.tickAsync(0);
      expect(loadedUrls).to.deep.equal([sourceUrl]);
      expect(
        root.querySelector('[data-component=image]').style.backgroundImage
      ).to.contain(sourceUrl);
    } finally {
      subscription.unsubscribe();
      await widget.unload();
      clock.restore();
    }
  });

  it('falls back to the original source and re-caches when a cached image file fails', async () => {
    const sourceUrl = 'https://example.com/original.png';
    const cachedUrl = 'http://127.0.0.1:9080/castmill-cache/missing.png';
    const loadedUrls: string[] = [];
    globals.Image = class {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(url: string) {
        if (!url) return;
        loadedUrls.push(url);
        setTimeout(() => (url === cachedUrl ? this.onerror : this.onload)?.());
      }
    };
    const blocked = spy();
    const refreshMedia = spy(async () => 'fresh');
    const widget = new TemplateWidget(
      { getMedia: async () => cachedUrl, refreshMedia } as any,
      {
        widget: {
          name: 'photo',
          template: { type: 'image', opts: { url: sourceUrl } },
        } as any,
        config: { options: {}, data: {} } as any,
        globals: { target: 'poster', setPlaybackBlocked: blocked } as any,
      }
    );
    const root = dom.window.document.getElementById('root');
    try {
      await firstValueFrom(widget.show(root, 0));
      expect(loadedUrls).to.deep.equal([cachedUrl, sourceUrl]);
      expect(
        root.querySelector('[data-component=image]').style.backgroundImage
      ).to.contain(sourceUrl);
      expect(blocked.args.some(([, error]) => error)).to.equal(false);
      expect(refreshMedia.args).to.deep.equal([[sourceUrl]]);
    } finally {
      await widget.unload();
    }
  });

  it('retries an image that could not be loaded, e.g. offline, and unblocks the widget when it loads', async () => {
    const sourceUrl = 'https://example.com/logo.png';
    let online = false;
    const loadedUrls: string[] = [];
    globals.Image = class {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(url: string) {
        if (!url) return;
        loadedUrls.push(url);
        setTimeout(() => (online ? this.onload : this.onerror)?.());
      }
    };
    const errors: unknown[] = [];
    const widget = new TemplateWidget(
      { getMedia: async () => undefined } as any,
      {
        widget: {
          name: 'logo',
          template: { type: 'image', opts: { url: sourceUrl } },
        } as any,
        config: { options: {}, data: {} } as any,
        globals: {
          target: 'poster',
          reportError: (error: unknown) => errors.push(error),
        } as any,
      }
    );
    let blocked: unknown;
    const blocking = widget.blocked$().subscribe((value) => {
      blocked = value;
    });
    const warn = console.warn;
    console.warn = () => {};
    const clock = useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let shown = false;
    const showing = firstValueFrom(
      widget.show(dom.window.document.getElementById('root'), 0)
    ).then(() => {
      shown = true;
    });
    try {
      await clock.tickAsync(0);
      expect(loadedUrls).to.deep.equal([sourceUrl]);
      expect(blocked).not.to.equal(undefined);

      await clock.tickAsync(5000);
      await clock.tickAsync(1000);
      expect(loadedUrls).to.have.length(2);
      expect(blocked).not.to.equal(undefined);
      expect(shown).to.equal(false);

      // Backoff doubles: the next attempt is 10 seconds after the last one.
      online = true;
      await clock.tickAsync(8000);
      expect(loadedUrls).to.have.length(2);
      await clock.tickAsync(1000);
      await clock.tickAsync(1000);
      await showing;
      expect(loadedUrls).to.have.length(3);
      expect(shown).to.equal(true);
      expect(blocked).to.equal(undefined);
      expect(errors).to.have.length(1);
    } finally {
      console.warn = warn;
      blocking.unsubscribe();
      clock.restore();
      await widget.unload();
    }
  });

  it('isolates widget alignment from the host without overriding authored alignments', async () => {
    const root = dom.window.document.getElementById('root');
    root.style.textAlign = 'center';
    const widget = new TemplateWidget({ getMedia: async () => {} } as any, {
      widget: {
        name: 'alignment',
        template: {
          type: 'group',
          name: 'content',
          components: [
            { type: 'text', name: 'default', opts: { text: 'Default' } },
            ...['left', 'center', 'right'].map((alignment) => ({
              type: 'group',
              name: alignment,
              style: { 'text-align': alignment },
              components: [
                { type: 'text', name: alignment, opts: { text: alignment } },
              ],
            })),
          ],
        },
      } as any,
      config: { options: {}, data: {} } as any,
      globals: { target: 'poster' },
      style: { width: '640px', height: '360px' },
    });
    try {
      await firstValueFrom(widget.show(root, 0));
      const boundary = root.querySelector('[data-component=template]');
      expect(boundary.style.textAlign).to.equal('initial');
      expect(boundary.style.width).to.equal('640px');
      expect(boundary.style.height).to.equal('360px');
      const plain = root.querySelector(
        '[data-component=text][data-name=default]'
      );
      expect(plain.style.textAlign).to.equal('');
      for (const alignment of ['left', 'center', 'right']) {
        expect(
          root.querySelector(`[data-component=group][data-name=${alignment}]`)
            .style.textAlign
        ).to.equal(alignment);
      }
    } finally {
      await widget.unload();
    }
  });

  it('preserves explicit template-boundary alignment', async () => {
    const root = dom.window.document.getElementById('root');
    const widget = new TemplateWidget({ getMedia: async () => {} } as any, {
      widget: {
        name: 'explicit-alignment',
        template: { type: 'text', name: 'text', opts: { text: 'Aligned' } },
      } as any,
      config: { options: {}, data: {} } as any,
      globals: { target: 'poster' },
      style: { 'text-align': 'right' },
    });
    try {
      await firstValueFrom(widget.show(root, 0));
      expect(
        root.querySelector('[data-component=template]').style.textAlign
      ).to.equal('right');
    } finally {
      await widget.unload();
    }
  });

  it('waits for every declared font before rendering or reporting ready', async () => {
    const resolveFonts: Array<() => void> = [];
    const added: unknown[] = [];
    globals.FontFace = class {
      load() {
        return new Promise((resolve) => resolveFonts.push(() => resolve(this)));
      }
    };
    Object.defineProperty(dom.window.document, 'fonts', {
      value: { add: (font: unknown) => added.push(font), delete: () => {} },
    });
    const widget = new TemplateWidget(
      { getMedia: async (url: string) => url } as any,
      {
        widget: {
          name: 'font-ready',
          template: { type: 'text', name: 'text', opts: { text: 'Ready' } },
        } as any,
        fonts: [
          { name: 'one', url: '/one.woff' },
          { name: 'two', url: '/two.woff' },
        ],
        config: { options: {}, data: {} } as any,
        globals: { target: 'poster' },
      }
    );
    let ready = false;
    const root = dom.window.document.getElementById('root');
    const shown = firstValueFrom(widget.show(root, 0)).then(() => {
      ready = true;
    });
    try {
      await flush();
      expect(resolveFonts).to.have.length(2);
      expect(root.children.length).to.equal(0);
      resolveFonts[1]();
      await flush();
      expect(ready).to.equal(false);
      resolveFonts[0]();
      await shown;
      expect(added).to.have.length(2);
      expect(root.textContent).to.equal('Ready');
    } finally {
      resolveFonts.forEach((resolve) => resolve());
      await shown;
      await widget.unload();
    }
  });

  it('reports a failed font as blocked without rendering an incomplete template', async () => {
    globals.FontFace = class {
      load() {
        return Promise.reject(new Error('Font download failed'));
      }
    };
    const widget = new TemplateWidget(
      { getMedia: async (url: string) => url } as any,
      {
        widget: {
          name: 'font-failure',
          template: { type: 'text', name: 'text', opts: { text: 'Not ready' } },
        } as any,
        fonts: [{ name: 'missing', url: '/missing.woff' }],
        config: { options: {}, data: {} } as any,
        globals: { target: 'poster' },
      }
    );
    const root = dom.window.document.getElementById('root');
    let ready = false;
    const blocks: unknown[] = [];
    const blocking = widget.blocked$().subscribe((value) => {
      if (value) blocks.push(value);
    });
    const error = console.error;
    console.error = () => {};
    const showing = widget.show(root, 0).subscribe(() => {
      ready = true;
    });
    try {
      await flush();
      expect(ready).to.equal(false);
      expect(root.children.length).to.equal(0);
      expect(blocks).to.have.length(1);
    } finally {
      console.error = error;
      showing.unsubscribe();
      blocking.unsubscribe();
      await widget.unload();
    }
  });

  it('retries a pending font without letting old cleanup remove the new face', async () => {
    const loads: Array<() => void> = [];
    const active = new Set<unknown>();
    const faces: unknown[] = [];
    globals.FontFace = class {
      load() {
        faces.push(this);
        return new Promise((resolve) => loads.push(() => resolve(this)));
      }
    };
    Object.defineProperty(dom.window.document, 'fonts', { value: active });
    const widget = new TemplateWidget(
      { getMedia: async (url: string) => url } as any,
      {
        widget: {
          name: 'font-retry',
          template: { type: 'text', opts: { text: 'Ready' } },
        } as any,
        fonts: [{ name: 'custom', url: '/custom.woff' }],
        config: { options: {}, data: {} } as any,
        globals: { target: 'poster' },
      }
    );
    const root = dom.window.document.getElementById('root');
    const initial = widget.show(root, 0).subscribe();
    await flush();
    initial.unsubscribe();
    const cleanup = widget.unload();
    let ready = false;
    const retry = widget.show(root, 0).subscribe(() => {
      ready = true;
    });
    try {
      await flush();
      expect(loads).to.have.length(2);
      loads[1]();
      await flush();
      expect(ready).to.equal(true);
      loads[0]();
      await cleanup;
      expect([...active]).to.deep.equal([faces[1]]);
    } finally {
      retry.unsubscribe();
      loads.forEach((resolve) => resolve());
      await cleanup;
      await widget.unload();
    }
  });

  for (const kind of ['image', 'image-carousel']) {
    it(`keeps the previous layer when ${kind} fails instead of reporting readiness`, async () => {
      const preloads: Array<{ onerror: (() => void) | null }> = [];
      globals.Image = class {
        complete = false;
        naturalWidth = 0;
        src = '';
        onload = null;
        onerror: (() => void) | null = null;
        constructor() {
          preloads.push(this);
        }
      };
      const errors: unknown[] = [];
      const make = (name: string, template: object) =>
        new Layer(name, {
          widget: new TemplateWidget(
            { getMedia: async (url: string) => url } as any,
            {
              widget: { name, template } as any,
              config: { options: {}, data: {} } as any,
              globals: {
                target: 'poster',
                reportError: (error) => errors.push(error),
              },
            }
          ),
        });
      const previous = make('previous', {
        type: 'text',
        name: 'text',
        opts: { text: 'Previous' },
      });
      const incoming = make('failed', {
        type: kind,
        name: kind,
        opts:
          kind === 'image'
            ? { url: '/missing.png' }
            : { images: ['/missing.png'], imageDuration: 5 },
      });
      const renderer = new Renderer(dom.window.document.getElementById('root'));
      await firstValueFrom(renderer.show(previous, 0));
      let ready = false;
      const blocked: unknown[] = [];
      const blocking = incoming.blocked$().subscribe((value) => {
        if (value) blocked.push(value);
      });
      const showing = renderer.show(incoming, 0).subscribe(() => {
        ready = true;
      });
      const warn = console.warn;
      console.warn = () => {};
      try {
        await flush();
        preloads[0].onerror?.();
        await flush();
        expect(ready).to.equal(false);
        expect(renderer.getCurrentLayer()).to.equal(previous);
        expect(previous.el.isConnected).to.equal(true);
        expect(incoming.el.style.visibility).to.equal('hidden');
        expect(errors).to.have.length(1);
        expect(blocked).to.have.length(1);
      } finally {
        console.warn = warn;
        showing.unsubscribe();
        blocking.unsubscribe();
        renderer.clear();
      }
    });

    for (const playing of [false, true]) {
      it(`keeps the previous layer visible until ${kind} loads and decodes during ${playing ? 'play' : 'show'}`, async () => {
        const preloads: Array<{ onload: (() => void) | null }> = [];
        const decode: Array<() => void> = [];
        globals.Image = class {
          complete = false;
          naturalWidth = 0;
          src = '';
          onload: (() => void) | null = null;
          onerror = null;
          constructor() {
            preloads.push(this);
          }
          decode() {
            return new Promise<void>((resolve) => decode.push(resolve));
          }
        };
        const resourceManager = { getMedia: async (url: string) => url };
        const make = (name: string, template: object) =>
          new Layer(name, {
            widget: new TemplateWidget(resourceManager as any, {
              widget: { name, template } as any,
              config: { options: {}, data: {} } as any,
              globals: { target: 'poster' },
            }),
          });
        const previous = make('previous', {
          type: 'text',
          name: 'text',
          opts: { text: 'Previous' },
        });
        const incoming = make('incoming', {
          type: kind,
          name: kind,
          opts:
            kind === 'image'
              ? { url: '/image.png' }
              : { images: ['/one.png', '/two.png'], imageDuration: 5 },
        });
        const renderer = new Renderer(
          dom.window.document.getElementById('root')
        );
        const timer = new Subject<number>();
        await firstValueFrom(renderer.show(previous, 0));
        let switched = false;
        const subscription = (
          playing
            ? renderer.play(incoming, timer, 0, 100)
            : renderer.show(incoming, 0)
        ).subscribe(() => {
          switched = true;
        });
        try {
          await flush();
          expect(preloads).to.have.length(1);
          expect(renderer.getCurrentLayer()).to.equal(previous);
          expect(previous.el.isConnected).to.equal(true);
          expect(incoming.el.style.visibility).to.equal('hidden');
          preloads.forEach((image) => image.onload?.());
          await flush();
          expect(renderer.getCurrentLayer()).to.equal(previous);
          expect(switched).to.equal(false);
          decode.forEach((resolve) => resolve());
          await flush();
          expect(renderer.getCurrentLayer()).to.equal(incoming);
          expect(incoming.el.style.visibility).to.equal('visible');
          if (playing) {
            // Kept on top until the incoming layer has painted underneath.
            expect(previous.el.isConnected).to.equal(true);
            await painted();
          }
          expect(previous.el.isConnected).to.equal(false);
        } finally {
          subscription.unsubscribe();
          await incoming.stop();
          renderer.clear();
        }
      });
    }
  }

  it('releases an unfinished image preparation when the widget unloads', async () => {
    const preloads: Array<{
      src: string;
      onload: (() => void) | null;
      onerror: (() => void) | null;
    }> = [];
    globals.Image = class {
      complete = false;
      naturalWidth = 0;
      src = '';
      onload = null;
      onerror = null;
      constructor() {
        preloads.push(this);
      }
    };
    const errors: unknown[] = [];
    const widget = new TemplateWidget(
      { getMedia: async (url: string) => url } as any,
      {
        widget: {
          name: 'stalled-image',
          template: {
            type: 'image',
            name: 'image',
            opts: { url: '/stalled.png' },
          },
        } as any,
        config: { options: {}, data: {} } as any,
        globals: {
          target: 'poster',
          reportError: (error) => errors.push(error),
        },
      }
    );
    const clock = useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let ready = false;
    const showing = widget
      .show(dom.window.document.getElementById('root'), 0)
      .subscribe(() => {
        ready = true;
      });
    try {
      await clock.tickAsync(0);
      expect(preloads).to.have.length(1);
      const pendingTimers = clock.countTimers();
      const lateLoad = preloads[0].onload;
      await widget.unload();
      expect(preloads[0].src).to.equal('');
      expect(preloads[0].onload).to.equal(null);
      expect(preloads[0].onerror).to.equal(null);
      expect(clock.countTimers()).to.be.lessThan(pendingTimers);
      lateLoad?.();
      await clock.tickAsync(30000);
      expect(ready).to.equal(false);
      expect(errors).to.have.length(0);
    } finally {
      showing.unsubscribe();
      await widget.unload();
      clock.restore();
    }
  });

  it('does not reveal a pending layer when its show is cancelled', async () => {
    const previous = new Layer('previous', {
      widget: new TemplateWidget({} as any, {
        widget: {
          name: 'previous',
          template: { type: 'text', name: 'text', opts: { text: 'Previous' } },
        } as any,
        config: { options: {}, data: {} } as any,
        globals: { target: 'poster' },
      }),
    });
    const incoming = new Layer('pending', { widget: createVideoWidget() });
    const renderer = new Renderer(dom.window.document.getElementById('root'));
    await firstValueFrom(renderer.show(previous, 0));
    const subscription = renderer.show(incoming, 0).subscribe();
    await flush();
    subscription.unsubscribe();
    expect(renderer.getCurrentLayer()).to.equal(previous);
    expect(previous.el.isConnected).to.equal(true);
    expect(incoming.el.style.visibility).to.equal('hidden');
    renderer.clear();
  });

  it('uses a measured duration hint until the visible widget loads its actual duration', async () => {
    const widget = createVideoWidget();
    widget.setDurationHint(13500);
    widget.setDurationHint(20000);
    expect(widget.duration()).to.equal(13500);
    const shown = firstValueFrom(
      widget.show(dom.window.document.getElementById('root'), 0)
    );
    await flush();
    const video = dom.window.document.querySelector('video')!;
    Object.defineProperty(video, 'duration', { value: 8.5 });
    Object.defineProperty(video, 'readyState', { value: 4 });
    video.dispatchEvent(new dom.window.Event('loadedmetadata'));
    video.dispatchEvent(new dom.window.Event('canplaythrough'));
    await shown;
    expect(widget.duration()).to.equal(8500);
    await widget.unload();
    expect(widget.duration()).to.equal(8500);
  });

  it('waits for the first render to be ready when shown again meanwhile', async () => {
    const widget = createVideoWidget();
    const el = dom.window.document.getElementById('root');
    const events: string[] = [];

    widget.show(el, 0).subscribe(() => events.push('first'));
    await flush();
    widget.show(el, 0).subscribe(() => events.push('second'));
    await flush();

    const videos = el.querySelectorAll('video');
    expect(videos.length).to.equal(1);
    // The video has no metadata yet, so its duration is still the default.
    expect(events).to.deep.equal([]);
    expect(widget.duration()).to.equal(10000);

    const video = videos[0];
    Object.defineProperty(video, 'duration', { value: 13.967 });
    Object.defineProperty(video, 'readyState', { value: 4 });
    video.dispatchEvent(new dom.window.Event('loadedmetadata'));
    video.dispatchEvent(new dom.window.Event('canplaythrough'));
    await flush();

    expect(events).to.deep.equal(['first', 'second']);
    expect(widget.duration()).to.equal(13967);

    // Once ready, later shows complete immediately.
    expect(await firstValueFrom(widget.show(el, 0))).to.equal(
      'template-widget:shown'
    );

    await widget.unload();
    expect(widget.duration()).to.equal(13967);

    const timeline = (widget as any).timeline;
    const originalNow = Date.now;
    let now = originalNow();
    Date.now = () => now;
    try {
      const secondShow = firstValueFrom(widget.show(el, 0));
      await flush();
      expect(widget.duration()).to.equal(13967);

      now += 1500;
      const rerenderedVideo = el.querySelector('video')!;
      Object.defineProperty(rerenderedVideo, 'duration', { value: 8.5 });
      Object.defineProperty(rerenderedVideo, 'readyState', { value: 4 });
      rerenderedVideo?.dispatchEvent(new dom.window.Event('loadedmetadata'));
      rerenderedVideo?.dispatchEvent(new dom.window.Event('canplaythrough'));
      await secondShow;
      expect(timeline.time).to.equal(1500);
      expect(widget.duration()).to.equal(8500);
    } finally {
      Date.now = originalNow;
    }
    await widget.unload();
  });

  it('keeps the requested paused preview position after a slow load', async () => {
    const widget = new TemplateWidget(
      { getMedia: async (url: string) => url } as any,
      {
        widget: {
          name: 'video',
          template: {
            type: 'video',
            name: 'video',
            opts: { url: 'https://example.com/clip.mp4' },
          },
        } as any,
        config: { options: {}, data: {} } as any,
        globals: { target: 'preview', freezePreviewDuringLoad: true },
      }
    );
    const originalNow = Date.now;
    let now = originalNow();
    Date.now = () => now;
    try {
      const shown = firstValueFrom(
        widget.show(dom.window.document.getElementById('root'), 0)
      );
      await flush();
      now += 8000;
      const video = dom.window.document.querySelector('video')!;
      Object.defineProperty(video, 'duration', { value: 20 });
      Object.defineProperty(video, 'readyState', { value: 4 });
      video.dispatchEvent(new dom.window.Event('loadedmetadata'));
      video.dispatchEvent(new dom.window.Event('canplaythrough'));
      await shown;
      expect((widget as any).timeline.time).to.equal(0);
    } finally {
      Date.now = originalNow;
      await widget.unload();
    }
  });

  it('compensates loading time if the preview starts playing while loading', async () => {
    let paused = true;
    const widget = new TemplateWidget(
      { getMedia: async (url: string) => url } as any,
      {
        widget: {
          name: 'video',
          template: {
            type: 'video',
            name: 'video',
            opts: { url: 'https://example.com/clip.mp4' },
          },
        } as any,
        config: { options: {}, data: {} } as any,
        globals: { target: 'preview', freezePreviewDuringLoad: () => paused },
      }
    );
    const originalNow = Date.now;
    let now = originalNow();
    Date.now = () => now;
    try {
      const shown = firstValueFrom(
        widget.show(dom.window.document.getElementById('root'), 0)
      );
      await flush();
      now += 1500;
      paused = false;
      const video = dom.window.document.querySelector('video')!;
      Object.defineProperty(video, 'duration', { value: 20 });
      Object.defineProperty(video, 'readyState', { value: 4 });
      video.dispatchEvent(new dom.window.Event('loadedmetadata'));
      video.dispatchEvent(new dom.window.Event('canplaythrough'));
      await shown;
      expect((widget as any).timeline.time).to.equal(1500);
    } finally {
      Date.now = originalNow;
      await widget.unload();
    }
  });

  it('remeasures scroller duration when an item size changes', async () => {
    const observed: Array<{
      target: Element;
      callback: ResizeObserverCallback;
    }> = [];
    globals.ResizeObserver = class {
      constructor(private callback: ResizeObserverCallback) {}

      observe(target: Element) {
        observed.push({ target, callback: this.callback });
      }

      unobserve() {}

      disconnect() {}
    };

    let contentWidth = 200;
    const widget = new TemplateWidget(
      { getMedia: async (url: string) => url } as any,
      {
        widget: {
          name: 'ticker',
          template: {
            type: 'scroller',
            name: 'ticker',
            opts: {
              items: [{ label: 'first' }],
              gap: '0px',
              speed: 100,
            },
            component: {
              type: 'text',
              name: 'ticker-item',
              opts: { text: { key: '$.label' } },
            },
          },
        } as any,
        config: { options: {}, data: {} } as any,
        globals: { target: 'poster' },
      }
    );
    const el = dom.window.document.getElementById('root');

    try {
      await firstValueFrom(widget.show(el, 0));

      const scrollerContent = await stubScrollerLayout(
        el,
        () => contentWidth / 2
      );
      // The content box fills the container, so only the items' own boxes
      // change size when their content grows.
      const observer = observed.find(
        ({ target }) => target === scrollerContent.firstElementChild
      );
      expect(observer).to.not.equal(undefined);

      observer?.callback([], {} as ResizeObserver);
      expect(widget.duration()).to.equal(1000);

      contentWidth = 400;
      observer?.callback([], {} as ResizeObserver);
      expect(widget.duration()).to.equal(2000);
    } finally {
      await widget.unload();
    }
  });

  it('shows the big-number starter change indicator for a zero change', async () => {
    const starter = JSON.parse(
      readFileSync(
        new URL(
          '../../castmill/priv/widget_starters/big-number.json',
          import.meta.url
        ),
        'utf8'
      ),
      // GSAP's ticker would outlive the restored animation frame globals.
      (key, value) => (key === 'animations' ? undefined : value)
    );
    const render = async (data: Record<string, unknown>) => {
      const root = dom.window.document.getElementById('root');
      const widget = new TemplateWidget(
        { getMedia: async (url: string) => url } as any,
        {
          widget: { name: 'big-number', template: starter.template } as any,
          config: { options: {}, data } as any,
          globals: { target: 'poster' },
        }
      );
      try {
        await firstValueFrom(widget.show(root, 0));
        return root.querySelector('[data-name="change"]')?.textContent;
      } finally {
        await widget.unload();
      }
    };

    expect(await render({ value: 12840, change: 0 })).to.contain('0.0 %');
    expect(await render({ value: 12840 })).to.equal(undefined);
  });

  it('remeasures scroller duration when its container resizes the gaps', async () => {
    const observed: Array<{
      target: Element;
      callback: ResizeObserverCallback;
    }> = [];
    globals.ResizeObserver = class {
      constructor(private callback: ResizeObserverCallback) {}

      observe(target: Element) {
        observed.push({ target, callback: this.callback });
      }

      unobserve() {}

      disconnect() {}
    };

    let loop = 100;
    const widget = new TemplateWidget(
      { getMedia: async (url: string) => url } as any,
      {
        widget: {
          name: 'ticker',
          template: {
            type: 'scroller',
            name: 'ticker',
            opts: {
              items: [{ label: 'first' }],
              gap: '10%',
              speed: 100,
            },
            component: {
              type: 'text',
              name: 'ticker-item',
              opts: { text: { key: '$.label' } },
            },
          },
        } as any,
        config: { options: {}, data: {} } as any,
        globals: { target: 'poster' },
      }
    );
    const el = dom.window.document.getElementById('root');

    try {
      await firstValueFrom(widget.show(el, 0));

      const scrollerContent = await stubScrollerLayout(el, () => loop);
      // Fixed-size items keep their boxes while a percentage gap follows the
      // content box, so the content box itself must be observed.
      const observer = observed.find(
        ({ target }) => target === scrollerContent
      );
      expect(observer).to.not.equal(undefined);

      observer?.callback([], {} as ResizeObserver);
      expect(widget.duration()).to.equal(1000);

      loop = 300;
      observer?.callback([], {} as ResizeObserver);
      expect(widget.duration()).to.equal(3000);
    } finally {
      await widget.unload();
    }
  });

  it('scrolls at an em speed that follows the scroller font size', async () => {
    const observed: Array<{
      target: Element;
      callback: ResizeObserverCallback;
    }> = [];
    globals.ResizeObserver = class {
      constructor(private callback: ResizeObserverCallback) {}

      observe(target: Element) {
        observed.push({ target, callback: this.callback });
      }

      unobserve() {}

      disconnect() {}
    };

    const widget = new TemplateWidget(
      { getMedia: async (url: string) => url } as any,
      {
        widget: {
          name: 'ticker',
          template: {
            type: 'scroller',
            name: 'ticker',
            // Players without emSpeed use speed (1000 px/s here).
            opts: { items: [{ label: 'first' }], speed: 1000, emSpeed: 5 },
            style: { 'font-size': '20px' },
            component: {
              type: 'text',
              name: 'ticker-item',
              opts: { text: { key: '$.label' } },
            },
          },
        } as any,
        config: { options: {}, data: {} } as any,
        globals: { target: 'poster' },
      }
    );
    const el = dom.window.document.getElementById('root');

    try {
      await firstValueFrom(widget.show(el, 0));

      const content = await stubScrollerLayout(el, () => 300);
      const observer = observed.find(({ target }) => target === content);
      // 5em/s at 20px is 100 px/s: a 300 px loop takes 3 seconds.
      observer?.callback([], {} as ResizeObserver);
      expect(widget.duration()).to.equal(3000);

      // The widget grows, and so do its font and its speed (150 px/s).
      const scroller = el.querySelector(
        '[data-component="scroller"]'
      ) as HTMLElement;
      scroller.style.fontSize = '30px';
      observer?.callback([], {} as ResizeObserver);
      expect(widget.duration()).to.equal(2000);
    } finally {
      await widget.unload();
    }
  });

  it('resolves a vertical percentage gap against the container height', async () => {
    const observed: Array<{
      target: Element;
      callback: ResizeObserverCallback;
    }> = [];
    globals.ResizeObserver = class {
      constructor(private callback: ResizeObserverCallback) {}

      observe(target: Element) {
        observed.push({ target, callback: this.callback });
      }

      unobserve() {}

      disconnect() {}
    };

    const widget = new TemplateWidget(
      { getMedia: async (url: string) => url } as any,
      {
        widget: {
          name: 'ticker',
          template: {
            type: 'scroller',
            name: 'ticker',
            opts: {
              items: [{ label: 'first' }],
              direction: 'up',
              gap: '10%',
              speed: 100,
            },
            component: {
              type: 'text',
              name: 'ticker-item',
              opts: { text: { key: '$.label' } },
            },
          },
        } as any,
        config: { options: {}, data: {} } as any,
        globals: { target: 'poster' },
      }
    );
    const el = dom.window.document.getElementById('root');

    try {
      await firstValueFrom(widget.show(el, 0));

      const content = await stubScrollerLayout(el, () => 100);
      const container = content.parentElement as HTMLElement;
      let height = 400;
      Object.defineProperty(container, 'clientHeight', {
        configurable: true,
        get: () => height,
      });
      const item = content.firstElementChild as HTMLElement;
      const observer = observed.find(({ target }) => target === container);
      expect(observer).to.not.equal(undefined);

      // CSS would resolve a percentage margin-bottom against the width.
      observer?.callback([], {} as ResizeObserver);
      expect(item.style.marginBottom).to.equal('40px');

      height = 200;
      observer?.callback([], {} as ResizeObserver);
      expect(item.style.marginBottom).to.equal('20px');

      // Like row-gap, against the content box: the padding is left out.
      container.style.paddingTop = '20px';
      container.style.paddingBottom = '20px';
      height = 400;
      observer?.callback([], {} as ResizeObserver);
      expect(item.style.marginBottom).to.equal('36px');
      container.style.padding = '';

      // An auto height grows with the gaps and never settles: no gap.
      Object.defineProperty(container, 'clientHeight', {
        configurable: true,
        get: () => 100 + 2 * (parseFloat(item.style.marginBottom) || 0),
      });
      observer?.callback([], {} as ResizeObserver);
      expect(item.style.marginBottom).to.equal('0px');
    } finally {
      await widget.unload();
    }
  });

  it('remeasures scroller duration when the legacy font baseline changes', async () => {
    let templateWidth = 960;
    let templateHeight = 540;

    const widget = new TemplateWidget(
      { getMedia: async (url: string) => url } as any,
      {
        widget: {
          name: 'ticker',
          template: {
            type: 'scroller',
            name: 'ticker',
            fontScale: true,
            opts: {
              items: [{ label: 'first' }],
              gap: '0px',
              speed: 100,
            },
            component: {
              type: 'text',
              name: 'ticker-item',
              opts: { text: { key: '$.label' } },
            },
          },
        } as any,
        config: { options: {}, data: {} } as any,
        globals: { target: 'poster' },
      }
    );
    const el = dom.window.document.getElementById('root');

    try {
      await firstValueFrom(widget.show(el, 0));
      const template = el.querySelector(
        '[data-component="template"]'
      ) as HTMLElement;
      Object.defineProperty(template, 'clientWidth', {
        configurable: true,
        get: () => templateWidth,
      });
      Object.defineProperty(template, 'clientHeight', {
        configurable: true,
        get: () => templateHeight,
      });
      await stubScrollerLayout(
        el,
        () => Number.parseFloat(template.style.fontSize || '0') * 20
      );

      dom.window.dispatchEvent(new dom.window.Event('resize'));
      expect(widget.duration()).to.equal(1000);
      templateWidth = 1920;
      templateHeight = 1080;
      dom.window.dispatchEvent(new dom.window.Event('resize'));
      expect(widget.duration()).to.equal(2000);
    } finally {
      await widget.unload();
    }
  });

  it('does not initialize a scroller after cleanup while fonts are loading', async () => {
    let resolveFonts!: () => void;
    let markFontsPending!: () => void;
    const fontsPending = new Promise<void>((resolve) => {
      markFontsPending = resolve;
    });
    const fontsReady = new Promise<void>((resolve) => {
      resolveFonts = resolve;
    });
    Object.defineProperty(dom.window.document, 'fonts', {
      configurable: true,
      value: {
        get ready() {
          markFontsPending();
          return fontsReady;
        },
      },
    });

    const widget = new TemplateWidget(
      { getMedia: async (url: string) => url } as any,
      {
        widget: {
          name: 'ticker',
          template: {
            type: 'scroller',
            name: 'ticker',
            opts: { items: [{ label: 'first' }], gap: '0px' },
            component: {
              type: 'text',
              name: 'ticker-item',
              opts: { text: { key: '$.label' } },
            },
          },
        } as any,
        config: { options: {}, data: {} } as any,
        globals: { target: 'poster' },
      }
    );
    const el = dom.window.document.getElementById('root');
    const timeline = (widget as any).timeline;
    let addedItems = 0;
    const add = timeline.add.bind(timeline);
    timeline.add = (item: unknown) => {
      addedItems++;
      add(item);
    };

    widget.show(el, 0).subscribe();
    await fontsPending;
    await widget.unload();
    resolveFonts();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await flush();

    expect(addedItems).to.equal(0);
    expect(timeline.items).to.have.length(0);
  });

  it('disposes observers on unload and renders again when shown', async () => {
    const widget = new TemplateWidget(
      { getMedia: async (url: string) => url } as any,
      {
        widget: {
          name: 'template',
          template: {
            type: 'group',
            name: 'root',
            fontScale: true,
            components: [],
          },
        } as any,
        config: { options: {}, data: {} } as any,
        globals: { target: 'poster' },
      }
    );
    const el = dom.window.document.getElementById('root');
    let added = 0;
    let removed = 0;
    const addEventListener = dom.window.addEventListener.bind(dom.window);
    const removeEventListener = dom.window.removeEventListener.bind(dom.window);
    dom.window.addEventListener = (type: string, ...args: any[]) => {
      if (type === 'resize') added++;
      return addEventListener(type, ...args);
    };
    dom.window.removeEventListener = (type: string, ...args: any[]) => {
      if (type === 'resize') removed++;
      return removeEventListener(type, ...args);
    };

    await firstValueFrom(widget.show(el, 0));
    expect(added).to.equal(1);
    await widget.unload();
    expect(removed).to.equal(1);
    expect(el.children.length).to.equal(0);

    await firstValueFrom(widget.show(el, 0));
    expect(added).to.equal(2);
    expect(el.children.length).to.equal(1);
    await widget.unload();
    expect(removed).to.equal(2);
  });
  it('does not start a layout timeline after the parent pauses', async () => {
    const clock = useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    try {
      const root = dom.window.document.getElementById('root');
      const widget = new TemplateWidget({} as any, {
        widget: {
          name: 'layout',
          template: {
            type: 'layout',
            name: 'layout',
            opts: { containers: [] },
          },
        } as any,
        config: { options: {}, data: {} } as any,
        globals: { target: 'poster' },
      });
      // The widget timeline is running when the layout mounts, so the
      // layout schedules its own start.
      const playing = widget.play(new Subject<number>()).subscribe();
      const showing = widget.show(root, 0).subscribe();
      const layoutTimeline = (widget as any).timeline.items
        .map((item: any) => item.child)
        .find((child: any) => typeof child?.isRunning === 'function');
      expect(layoutTimeline).to.not.equal(undefined);

      // Paused, but still mounted, before the deferred start runs.
      playing.unsubscribe();
      widget.stop();
      clock.tick(1000);

      expect(layoutTimeline.isRunning()).to.equal(false);
      expect(clock.countTimers()).to.equal(0);

      showing.unsubscribe();
      await widget.unload();
    } finally {
      clock.restore();
    }
  });

  it('does not start a layout timeline after the layout is disposed', async () => {
    const clock = useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    try {
      const root = dom.window.document.getElementById('root');
      const widget = new TemplateWidget({} as any, {
        widget: {
          name: 'layout',
          template: {
            type: 'layout',
            name: 'layout',
            opts: { containers: [] },
          },
        } as any,
        config: { options: {}, data: {} } as any,
        globals: { target: 'poster' },
      });
      // The widget timeline is running when the layout mounts, so the
      // layout schedules its own start.
      const playing = widget.play(new Subject<number>()).subscribe();
      const showing = widget.show(root, 0).subscribe();

      playing.unsubscribe();
      showing.unsubscribe();
      widget.stop();
      await widget.unload();
      clock.tick(1000);

      expect(clock.countTimers()).to.equal(0);
    } finally {
      clock.restore();
    }
  });
});

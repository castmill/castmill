import { expect } from 'chai';
import { afterEach, beforeEach, describe, it } from 'mocha';
import { firstValueFrom } from 'rxjs';
// @ts-ignore jsdom is hoisted from other workspaces without type declarations.
import { JSDOM } from 'jsdom';

import { Layer, Renderer, TemplateWidget } from '../dist/index.js';
import { stubScrollerLayout } from './scroller-layout';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('TemplateWidget optional fonts', () => {
  const g = globalThis as any;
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
    'FontFace',
  ];
  const saved: Record<string, unknown> = {};
  let dom: any;
  let added: string[];
  let sources: string[];
  let warnings: unknown[][];
  let errors: unknown[][];
  const { warn, error } = console;

  beforeEach(() => {
    dom = new JSDOM('<!doctype html><div id="root"></div>');
    keys.forEach((key) => {
      saved[key] = g[key];
      g[key] = key === 'window' ? dom.window : dom.window[key];
    });
    g.document = dom.window.document;
    g.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
    g.requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);
    g.cancelAnimationFrame = (id: ReturnType<typeof setTimeout>) =>
      clearTimeout(id);
    added = [];
    sources = [];
    // Fonts named "broken*" fail to load, like a missing file or bad CORS.
    g.FontFace = class {
      constructor(
        public family: string,
        source: string
      ) {
        sources.push(source);
      }
      load() {
        return this.family.indexOf('broken') === 0
          ? Promise.reject(new Error('Font download failed'))
          : Promise.resolve(this);
      }
    };
    Object.defineProperty(dom.window.document, 'fonts', {
      value: {
        add: (font: { family: string }) => added.push(font.family),
        delete: () => {},
      },
    });
    warnings = [];
    errors = [];
    console.warn = (...args: unknown[]) => warnings.push(args);
    console.error = (...args: unknown[]) => errors.push(args);
  });

  afterEach(() => {
    console.warn = warn;
    console.error = error;
    keys.forEach((key) => (g[key] = saved[key]));
  });

  const render = async (
    fonts: { name: string; url: string; optional?: boolean }[],
    getMedia = async (url: string) => url,
    globals: Record<string, unknown> = {},
    template: any = {
      type: 'text',
      name: 'text',
      opts: { text: 'Ready' },
    }
  ) => {
    const widget = new TemplateWidget({ getMedia } as any, {
      widget: {
        name: 'fonts',
        template,
      } as any,
      fonts,
      config: { options: {}, data: {} } as any,
      globals: { target: 'poster', ...globals },
    });
    const root = dom.window.document.getElementById('root');
    let ready = false;
    const blocks: unknown[] = [];
    const blocking = widget.blocked$().subscribe((value) => {
      if (value) blocks.push(value);
    });
    const showing = widget.show(root, 0).subscribe(() => (ready = true));
    await flush();
    await flush();
    return {
      root,
      blocks,
      isReady: () => ready,
      dispose: async () => {
        showing.unsubscribe();
        blocking.unsubscribe();
        await widget.unload();
      },
    };
  };

  it('renders when an optional font fails and loads the other fonts', async () => {
    const shown = await render([
      { name: 'broken-numerals', url: '/numerals.woff2', optional: true },
      { name: 'labels', url: '/labels.woff2' },
    ]);
    try {
      expect(shown.isReady()).to.equal(true);
      expect(shown.blocks).to.have.length(0);
      expect(shown.root.textContent).to.equal('Ready');
      expect(added).to.deep.equal(['labels']);
      expect(warnings).to.have.length(1);
      expect(String(warnings[0][0])).to.contain('broken-numerals');
      expect(errors).to.have.length(0);
    } finally {
      await shown.dispose();
    }
  });

  it('renders when an optional font cannot be fetched from the cache', async () => {
    const shown = await render(
      [{ name: 'numerals', url: '/numerals.woff2', optional: true }],
      async () => {
        throw new Error('Offline');
      }
    );
    try {
      expect(shown.isReady()).to.equal(true);
      expect(shown.blocks).to.have.length(0);
      expect(warnings).to.have.length(1);
    } finally {
      await shown.dispose();
    }
  });

  it('does not wait for an optional cache lookup, but still waits for required fonts', async () => {
    let finishOptional!: (url: string) => void;
    let finishRequired!: (url: string) => void;
    const shown = await render(
      [
        { name: 'optional', url: '/optional', optional: true },
        { name: 'required', url: '/required' },
      ],
      (url) =>
        new Promise<string>((resolve) => {
          if (url === '/optional') finishOptional = resolve;
          else finishRequired = resolve;
        })
    );
    try {
      expect(shown.isReady()).to.equal(false);
      finishRequired('/required');
      await flush();
      expect(shown.isReady()).to.equal(true);
      expect(added).to.deep.equal(['required']);
      await shown.dispose();
      finishOptional('/optional');
      await flush();
      expect(added).to.deep.equal(['required']);
    } finally {
      finishOptional('/optional');
      finishRequired('/required');
      await shown.dispose();
    }
  });

  it('does not wait for an optional font load or add it after unload', async () => {
    let finishFont!: () => void;
    g.FontFace = class {
      family = 'optional';
      load() {
        return new Promise((resolve) => {
          finishFont = () => resolve(this);
        });
      }
    };
    const shown = await render([
      { name: 'optional', url: '/optional', optional: true },
    ]);
    try {
      expect(shown.isReady()).to.equal(true);
      await shown.dispose();
      finishFont();
      await flush();
      expect(added).to.deep.equal([]);
    } finally {
      finishFont();
      await shown.dispose();
    }
  });

  it('installs a late optional font and refits text even with ResizeObserver', async () => {
    let finishFont!: () => void;
    g.ResizeObserver = class {
      observe() {}
      disconnect() {}
    };
    g.FontFace = class {
      family = 'optional';
      load() {
        return new Promise((resolve) => {
          finishFont = () => resolve(this);
        });
      }
    };
    const shown = await render(
      [{ name: 'optional', url: '/optional', optional: true }],
      undefined,
      {},
      {
        type: 'text',
        name: 'text',
        opts: { text: 'Ready', autofit: { maxSize: 2 } },
      }
    );
    try {
      expect(shown.isReady()).to.equal(true);
      const span = shown.root.querySelector('span') as HTMLSpanElement;
      const box = span.parentElement!;
      box.getBoundingClientRect = () => ({ width: 100, height: 100 }) as any;
      span.getBoundingClientRect = () =>
        ({
          width: 100,
          height: parseFloat(span.style.fontSize || '1') * 200,
        }) as any;
      finishFont();
      await flush();
      await flush();
      expect(added).to.deep.equal(['optional']);
      expect(parseFloat(span.style.fontSize)).to.be.closeTo(0.5, 0.01);
      expect(shown.root.textContent).to.equal('Ready');
    } finally {
      finishFont();
      await shown.dispose();
    }
  });

  it('remeasures a scroller when a late optional font changes item widths', async () => {
    let finishFont!: () => void;
    g.FontFace = class {
      family = 'optional';
      load() {
        return new Promise((resolve) => {
          finishFont = () => resolve(this);
        });
      }
    };
    const widget = new TemplateWidget(
      { getMedia: async (url: string) => url } as any,
      {
        widget: {
          name: 'ticker',
          template: {
            type: 'scroller',
            opts: { items: ['text'], speed: 100 },
            component: { type: 'text', opts: { text: 'Ready' } },
          },
        } as any,
        fonts: [{ name: 'optional', url: '/optional', optional: true }],
        config: { options: {}, data: {} } as any,
        globals: { target: 'poster' },
      }
    );
    const root = dom.window.document.getElementById('root');
    let width = 100;
    const showing = firstValueFrom(widget.show(root, 0));
    try {
      await stubScrollerLayout(root, () => width);
      await showing;
      expect(widget.duration()).to.equal(1000);
      width = 300;
      finishFont();
      await flush();
      expect(added).to.deep.equal(['optional']);
      expect(widget.duration()).to.equal(3000);
    } finally {
      finishFont();
      await widget.unload();
    }
  });

  it('uses an optional font that finishes before a required font', async () => {
    let finishRequired!: (url: string) => void;
    const shown = await render(
      [
        { name: 'optional', url: '/optional', optional: true },
        { name: 'required', url: '/required' },
      ],
      (url) =>
        url === '/required'
          ? new Promise<string>((resolve) => {
              finishRequired = resolve;
            })
          : Promise.resolve(url)
    );
    try {
      expect(shown.isReady()).to.equal(false);
      expect(added).to.deep.equal(['optional']);
      finishRequired('/required');
      await flush();
      expect(shown.isReady()).to.equal(true);
      expect(added).to.deep.equal(['optional', 'required']);
    } finally {
      finishRequired('/required');
      await shown.dispose();
    }
  });

  it('still blocks when a required font fails', async () => {
    const shown = await render([
      { name: 'numerals', url: '/numerals.woff2', optional: true },
      { name: 'broken-labels', url: '/labels.woff2' },
    ]);
    try {
      expect(shown.isReady()).to.equal(false);
      expect(shown.blocks).to.have.length(1);
      expect(shown.root.children.length).to.equal(0);
      expect(warnings).to.have.length(0);
    } finally {
      await shown.dispose();
    }
  });

  it('treats optional: false like a required font', async () => {
    const shown = await render([
      { name: 'broken-numerals', url: '/numerals.woff2', optional: false },
    ]);
    try {
      expect(shown.isReady()).to.equal(false);
      expect(shown.blocks).to.have.length(1);
    } finally {
      await shown.dispose();
    }
  });

  it('loads root-relative fonts from the Castmill server', async () => {
    const requested: string[] = [];
    const shown = await render(
      [
        { name: 'numerals', url: '/widgets/weather/fonts/n.woff2' },
        { name: 'remote', url: 'https://cdn.test/r.woff2' },
        { name: 'inline', url: 'data:font/woff2;base64,AAAA' },
      ],
      async (url) => {
        requested.push(url);
        return url;
      },
      { baseUrl: 'https://api.castmill.test/castmill' }
    );
    try {
      expect(shown.isReady()).to.equal(true);
      const expected = [
        'https://api.castmill.test/widgets/weather/fonts/n.woff2',
        'https://cdn.test/r.woff2',
        'data:font/woff2;base64,AAAA',
      ];
      expect(requested).to.deep.equal(expected);
      expect(sources).to.deep.equal(expected.map((url) => `url(${url})`));
    } finally {
      await shown.dispose();
    }
  });

  it('loads root-relative fonts of widgets in layout zones from the server', async () => {
    const requested: string[] = [];
    const fontItem = {
      name: 'weather',
      duration: 10000,
      widget: {
        name: 'Weather',
        template: { type: 'text', name: 'text', opts: { text: 'Zone' } },
        fonts: [{ name: 'numerals', url: '/widgets/weather/fonts/n.woff2' }],
      },
      config: { options: {}, data: {} },
    };
    // A layout widget whose zone plays a widget with a font, inside the
    // playlist layer that devices and the device preview play.
    const layoutItem = {
      name: 'layout',
      duration: 10000,
      widget: {
        name: 'Layout',
        template: {
          type: 'layout',
          name: 'layout',
          opts: {
            containers: [
              {
                playlist: { name: 'zone', items: [fontItem] },
                style: { width: '100%', height: '100%' },
              },
            ],
          },
          style: { width: '100%', height: '100%' },
        },
      },
      config: { options: {}, data: {} },
    };
    const layer = Layer.fromPlaylist(
      { id: 1, name: 'main', items: [layoutItem] } as any,
      {
        getMedia: async (url: string) => {
          requested.push(url);
          return url;
        },
        refreshMedia: async (url: string) => url,
      } as any,
      { target: 'poster', baseUrl: 'http://localhost:4000' }
    );
    const renderer = new Renderer(dom.window.document.getElementById('root'));
    const subscription = renderer.show(layer, 0).subscribe();
    try {
      for (let i = 0; i < 10 && added.length === 0; i++) await flush();
      expect(requested).to.deep.equal([
        'http://localhost:4000/widgets/weather/fonts/n.woff2',
      ]);
      expect(added).to.deep.equal(['numerals']);
    } finally {
      subscription.unsubscribe();
      renderer.clear();
      layer.unload();
    }
  });
});

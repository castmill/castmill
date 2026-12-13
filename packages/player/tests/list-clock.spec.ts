/* oxlint-disable no-unused-expressions */
import { expect } from 'chai';
import { describe, it } from 'mocha';
// @ts-ignore Node built-ins have no type declarations in this package.
import { JSDOM } from 'jsdom';
import { firstValueFrom } from 'rxjs';

import { TemplateWidget, tickClock } from '../dist/index.js';
import { stubScrollerLayout } from './scroller-layout';

let templateWindow: any;

const withClockWidget = async (
  type: 'paginated-list' | 'scroller',
  run: (
    root: HTMLElement,
    widget: TemplateWidget,
    updated: boolean
  ) => Promise<void>,
  keepItems = false,
  templateOverride?: any,
  dataOverride?: any,
  beforeTick?: (root: HTMLElement) => void,
  options?: {
    getMedia?: (url: string) => Promise<string | void>;
    beforeShow?: (document: Document) => void;
    beforeReady?: (
      root: HTMLElement,
      widget: TemplateWidget,
      advanceClock: () => void
    ) => Promise<void>;
    awaitReady?: boolean;
  }
) => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>');
  templateWindow ||= dom.window;
  const globals = globalThis as any;
  const globalKeys = [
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
  globalKeys.forEach((key) => {
    saved[key] = globals[key];
  });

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
  // Solid clones templates from the first document it renders into, so the
  // elements may come from the template window: stub both windows and restore
  // them afterwards so later specs measure real sizes.
  const stubbedWindows = Array.from(new Set([dom.window, templateWindow]));
  const realRects = stubbedWindows.map(
    (view) => view.HTMLElement.prototype.getBoundingClientRect
  );
  stubbedWindows.forEach((view) => {
    view.HTMLElement.prototype.getBoundingClientRect = () => rect as any;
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
  // Rendered templates are not disposed, so their pending frame callbacks may
  // run after the test: keep this shim unless another one was defined before.
  // Pending frames must not keep the test process alive either.
  const savedFrame = globals.requestAnimationFrame;
  const savedCancelFrame = globals.cancelAnimationFrame;
  globals.requestAnimationFrame = (callback: () => void) => {
    const id = setTimeout(callback, 0);
    (id as any).unref?.();
    return id;
  };
  globals.cancelAnimationFrame = (id: any) => clearTimeout(id);

  const realNow = Date.now;
  let current = new Date(2026, 0, 1, 10, 0).getTime();
  Date.now = () => current;
  tickClock();
  const advanceClock = () => {
    current = new Date(2026, 0, 1, 11, 0).getTime();
    tickClock();
  };

  const iso = (date: Date) => {
    const pad = (value: number) => (value < 10 ? '0' : '') + value;
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:00`;
  };
  const template = templateOverride || {
    type,
    name: 'viewings',
    opts: {
      items: {
        list: {
          key: 'data.viewings',
          where: [{ key: '$.end', gte: '@now' }],
        },
      },
      pageDuration: 30,
      pageSize: 5,
    },
    component: {
      type: 'text',
      name: 'viewing',
      opts: { text: { key: '$.name' }, autofit: {} },
    },
  };
  const data = dataOverride || {
    viewings: [
      {
        name: 'soon',
        end: iso(new Date(2026, 0, 1, keepItems ? 12 : 10, 30)),
      },
      { name: 'later', end: iso(new Date(2026, 0, 1, 12, 0)) },
    ],
  };
  const widget = new TemplateWidget(
    {
      getMedia: options?.getMedia || (async (url: string) => url),
    } as any,
    {
      widget: {
        name: `clock-${type}`,
        template,
      } as any,
      config: {
        options: {},
        data,
      } as any,
      globals: { target: 'poster' },
    }
  );
  const root = dom.window.document.getElementById('root')!;

  try {
    options?.beforeShow?.(dom.window.document);
    const showing = widget.show(root, 0);
    if (options?.awaitReady === false) {
      const subscription = showing.subscribe();
      await options.beforeReady?.(root, widget, advanceClock);
      subscription.unsubscribe();
    } else {
      const ready = firstValueFrom(showing);
      await options?.beforeReady?.(root, widget, advanceClock);
      await ready;
    }
    await run(root, widget, false);
    beforeTick?.(root);
    advanceClock();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await run(root, widget, true);
  } finally {
    widget.stop();
    await widget.unload();
    Date.now = realNow;
    stubbedWindows.forEach((view, index) => {
      view.HTMLElement.prototype.getBoundingClientRect = realRects[index];
    });
    if (savedFrame) {
      globals.requestAnimationFrame = savedFrame;
      globals.cancelAnimationFrame = savedCancelFrame;
    }
    globalKeys.forEach((key) => {
      globals[key] = saved[key];
    });
    if (dom.window !== templateWindow) {
      dom.window.close();
    }
  }
};

describe('@now list consumers', () => {
  it('does not reinitialize a scroller when nested paginated pages update', async function () {
    this.timeout(10000);
    const template = {
      type: 'scroller',
      name: 'scroller',
      opts: { items: { key: 'data.groups' } },
      component: {
        type: 'paginated-list',
        name: 'events',
        opts: {
          items: {
            list: {
              key: '$.events',
              where: [{ key: '$.end', gte: '@now' }],
            },
          },
          pageDuration: 30,
          pageSize: 1,
        },
        component: {
          type: 'text',
          name: 'event',
          opts: { text: { key: '$.name' } },
        },
      },
    };
    const data = {
      groups: [
        {
          events: [
            { name: 'expired', end: '2026-01-01T10:30:00' },
            { name: 'current', end: '2026-01-01T12:00:00' },
          ],
        },
      ],
    };
    let initialDuration: number;
    let loop = 200;

    await withClockWidget(
      'scroller',
      async (_root, widget, updated) => {
        const scrollerItems = () =>
          ((widget as any).timeline.items as any[]).filter(
            (item) =>
              item.repeat &&
              Object.getPrototypeOf(item.child) === Object.prototype
          );
        if (updated) {
          expect(scrollerItems()).to.have.length(1);
          expect(scrollerItems()[0].duration).not.to.equal(initialDuration);
        } else {
          expect(scrollerItems()).to.have.length(1);
          initialDuration = scrollerItems()[0].duration;
        }
      },
      false,
      template,
      data,
      () => {
        loop = 300;
      },
      {
        beforeReady: async (root) => {
          await stubScrollerLayout(root, () => loop);
        },
      }
    );
  });

  it('rebuilds paginated pages when resolved items change', async () => {
    await withClockWidget('paginated-list', async (root, _widget, updated) => {
      if (updated) {
        expect(root.textContent).not.to.contain('soon');
      } else {
        expect(root.textContent).to.contain('soon');
      }
      expect(root.textContent).to.contain('later');
    });
  });

  it('rebuilds scroller content when resolved items change', async () => {
    await withClockWidget('scroller', async (root, _widget, updated) => {
      if (updated) {
        expect(root.textContent).not.to.contain('soon');
      } else {
        expect(root.textContent).to.contain('soon');
      }
      expect(root.textContent).to.contain('later');
    });
  });

  it('ignores readiness from paginated pages removed by a clock update', async () => {
    const pending: {
      url: string;
      resolve: (value: string) => void;
    }[] = [];
    const template = {
      type: 'paginated-list',
      name: 'events',
      opts: {
        items: {
          list: {
            key: 'data.events',
            where: [{ key: '$.end', gte: '@now' }],
          },
        },
        pageDuration: 30,
        pageSize: 1,
      },
      component: {
        type: 'image',
        name: 'event-image',
        opts: { url: { key: '$.src' } },
      },
    };
    const data = {
      events: [
        { src: 'expired.jpg', end: '2026-01-01T10:30:00' },
        { src: 'current.jpg', end: '2026-01-01T12:00:00' },
      ],
    };

    await withClockWidget(
      'paginated-list',
      async (_root, widget, updated) => {
        if (updated) expect(widget.duration()).to.equal(30000);
      },
      false,
      template,
      data,
      undefined,
      {
        getMedia: (url) =>
          new Promise((resolve) => pending.push({ url, resolve })),
        beforeReady: async (_root, widget, advanceClock) => {
          const waitForRequests = async (count: number) => {
            for (let i = 0; i < 50 && pending.length < count; i++) {
              await new Promise((resolve) => setTimeout(resolve, 2));
            }
            expect(pending.length).to.be.at.least(count);
          };

          await waitForRequests(2);
          advanceClock();
          await waitForRequests(3);

          pending[0].resolve('/cached/expired.jpg');
          await new Promise((resolve) => setTimeout(resolve, 20));
          expect(widget.duration()).not.to.equal(30000);

          pending[pending.length - 1].resolve('/cached/current.jpg');
        },
      }
    );
  });

  it('does not initialize a scroller after it is unloaded while waiting for fonts', async () => {
    let resolveFonts!: () => void;
    const fontsReady = new Promise<void>((resolve) => {
      resolveFonts = resolve;
    });

    await withClockWidget(
      'scroller',
      async (_root, widget) => {
        expect(
          (widget as any).timeline.items.filter((item: any) => item.repeat)
        ).to.have.length(0);
      },
      false,
      {
        type: 'scroller',
        name: 'pending-scroller',
        opts: { items: ['one'] },
        component: {
          type: 'text',
          name: 'item',
          opts: { text: 'one' },
        },
      },
      {},
      undefined,
      {
        beforeShow: (document) => {
          Object.defineProperty(document, 'fonts', {
            configurable: true,
            value: { ready: fontsReady },
          });
        },
        awaitReady: false,
        beforeReady: async (_root, widget) => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          await widget.unload();
          resolveFonts();
          await new Promise((resolve) => setTimeout(resolve, 100));
        },
      }
    );
  });

  it('keeps scroller items mounted when the resolved list is unchanged', async () => {
    let firstItem: Element | null = null;
    await withClockWidget(
      'scroller',
      async (root, _widget, updated) => {
        if (updated) {
          expect(
            root.querySelector('[data-component="scroller"] > div > div')
          ).to.equal(firstItem);
        } else {
          firstItem = root.querySelector(
            '[data-component="scroller"] > div > div'
          );
          expect(firstItem).not.to.equal(null);
        }
      },
      true
    );
  });
});

describe('scroller gap', () => {
  for (const [direction, margin] of [
    ['left', 'marginRight'],
    ['up', 'marginBottom'],
  ] as const) {
    it(`spaces ${direction} items with margins, not CSS gap, and loops at the duplicate`, async function () {
      this.timeout(10000);
      const template = {
        type: 'scroller',
        name: 'scroller',
        opts: {
          items: { key: 'data.items' },
          direction,
          speed: 100,
          gap: '3em',
        },
        component: { type: 'text', name: 'item', opts: { text: { key: '$' } } },
      };

      await withClockWidget(
        'scroller',
        async (root, widget) => {
          const content = root.querySelector('[data-component="scroller"]')!
            .firstElementChild as HTMLElement;
          // Legacy players (Chrome 38) ignore flexbox gap.
          expect(content.style.getPropertyValue('gap')).to.equal('');
          const items = Array.from(content.children) as HTMLElement[];
          expect(items).to.have.length(4);
          items.forEach((item) => expect(item.style[margin]).to.equal('3em'));

          const loops = ((widget as any).timeline.items as any[]).filter(
            (item) => item.repeat
          );
          // The duplicate of the first item is 200px away: 2 s at 100px/s.
          expect(loops.map((item) => item.duration)).to.deep.equal([2000]);
        },
        false,
        template,
        { items: ['a', 'b'] },
        undefined,
        {
          beforeReady: async (root) => {
            await stubScrollerLayout(root, () => 200);
          },
        }
      );
    });
  }
});

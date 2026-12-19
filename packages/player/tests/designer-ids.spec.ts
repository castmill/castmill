import { expect } from 'chai';
import { afterEach, beforeEach, describe, it } from 'mocha';
// @ts-ignore jsdom is hoisted from other workspaces without type declarations.
import { JSDOM } from 'jsdom';
import { firstValueFrom } from 'rxjs';

import { TemplateWidget } from '../dist/index.js';

// The widget designer's `designer` global maps rendered elements to draft
// template nodes through `data-cm-id`.
describe('designer node ids', () => {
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
  let rects: (() => void)[] = [];
  const RECT = {
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: 400,
    bottom: 200,
    width: 400,
    height: 200,
    toJSON: () => ({}),
  };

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
    // Lists measure their box to fit pages. Solid may clone elements from
    // the window of an earlier spec, so stub that one too.
    const views = Array.from(new Set([dom.window, saved.window]));
    rects = views.filter(Boolean).map((view: any) => {
      const proto = view.HTMLElement.prototype;
      const real = proto.getBoundingClientRect;
      proto.getBoundingClientRect = () => RECT;
      return () => (proto.getBoundingClientRect = real);
    });
  });

  afterEach(async () => {
    await widget?.unload();
    widget = undefined;
    rects.reverse().forEach((restore) => restore());
    keys.forEach((key) => (g[key] = saved[key]));
  });

  const template = {
    $id: 'root',
    type: 'group',
    name: 'root',
    components: [
      { $id: 'title', type: 'text', name: 'title', opts: { text: 'Hello' } },
      {
        $id: 'list',
        type: 'paginated-list',
        name: 'list',
        opts: { items: { key: 'data.items' }, pageSize: 3 },
        component: {
          $id: 'row',
          type: 'text',
          name: 'row',
          opts: { text: { key: '$.label' } },
        },
      },
      {
        $id: 'qr',
        type: 'qr-code',
        name: 'qr',
        opts: { content: 'https://example.com' },
      },
    ],
  };

  const show = async (globals: Record<string, unknown>) => {
    widget = new TemplateWidget(
      { getMedia: async (url: string) => url } as any,
      {
        widget: { name: 'designer-test', template } as any,
        config: {
          options: {},
          data: { items: [{ label: 'a' }, { label: 'b' }, { label: 'c' }] },
        } as any,
        globals: { target: 'poster', ...globals } as any,
      }
    );
    await firstValueFrom(widget.show(root, 0));
  };

  const ids = () =>
    Array.from(root.querySelectorAll('[data-cm-id]')).map((el) =>
      el.getAttribute('data-cm-id')
    );

  it('tags each component root with its node $id', async () => {
    await show({ designer: true });
    const tagged = (id: string) =>
      root.querySelector(`[data-cm-id="${id}"]`) as HTMLElement | null;

    expect(tagged('root')!.getAttribute('data-component')).to.equal('group');
    expect(tagged('title')!.getAttribute('data-name')).to.equal('title');
    expect(tagged('list')!.getAttribute('data-component')).to.equal(
      'paginated-list'
    );
    expect(tagged('qr')!.getAttribute('data-component')).to.equal('qr-code');
  });

  it('tags every repeated list item with its template node', async () => {
    await show({ designer: true });
    const rows = root.querySelectorAll('[data-cm-id="row"]');
    expect(rows.length).to.equal(3);
    expect(Array.from(rows).map((row) => row.textContent)).to.deep.equal([
      'a',
      'b',
      'c',
    ]);
  });

  it('renders no ids without the designer global (devices)', async () => {
    await show({});
    expect(root.querySelector('[data-component="text"]')).to.not.equal(null);
    expect(ids()).to.deep.equal([]);
    expect(root.innerHTML).to.not.contain('$id');
  });
});

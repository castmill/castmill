import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@solidjs/testing-library';
import { JSX, createEffect, createSignal, on, onMount } from 'solid-js';

import type { Draft, TemplateNode } from '../model/types';
import type { DocChange } from '../store/draft-store';
import { DesignerCanvas } from './designer-canvas';
import { boxStyle, dragBox } from './geometry';

const mounts = vi.hoisted(() => ({ count: 0 }));

// A stand-in player: renders template nodes as divs tagged with their $id
// (list items repeat their template node), like the player's designer global.
vi.mock('../../../../playlists/components/widget-view', () => ({
  WidgetView: (props: {
    widget: { template: TemplateNode };
    onRendered?: (el: HTMLElement) => void;
  }) => {
    const node = (n: TemplateNode): JSX.Element => {
      const children = n.component
        ? [n.component, n.component]
        : n.components || [];
      return (
        <div data-cm-id={n.$id} style={(n.style as JSX.CSSProperties) || {}}>
          {typeof n.opts?.text === 'string' ? n.opts.text : ''}
          {children.map(node)}
        </div>
      );
    };
    let root!: HTMLDivElement;
    // Like the real preview, a new widget prop builds a new player.
    createEffect(
      on(
        () => props.widget,
        () => {
          mounts.count += 1;
          queueMicrotask(() =>
            props.onRendered?.(root.firstElementChild as HTMLElement)
          );
        }
      )
    );
    onMount(() => props.onRendered?.(root.firstElementChild as HTMLElement));
    return <div ref={root}>{node(props.widget.template)}</div>;
  },
}));

const makeDraft = (color = '#ffffff', extra: TemplateNode[] = []): Draft =>
  ({
    template: {
      $id: 'root0001',
      type: 'group',
      style: { position: 'relative' },
      components: [
        {
          $id: 'title001',
          type: 'text',
          opts: { text: 'Hello' },
          style: { position: 'absolute', color },
        },
        {
          $id: 'list0001',
          type: 'paginated-list',
          opts: { items: [] },
          component: { $id: 'item0001', type: 'text', opts: { text: 'Row' } },
        },
        ...extra,
      ],
    },
    options_schema: {},
    data_schema: {},
    translations: {},
    fonts: [],
    assets: {},
    fixtures: [],
    active_fixture: null,
    settings: {},
  }) as unknown as Draft;

const rect = (left: number, top: number, width: number, height: number) =>
  ({
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  }) as DOMRect;

const store = {
  env: { baseUrl: '' },
  i18n: {
    t: (k: string) => k,
    locale: () => 'en',
    formatNumber: (v: number) => `${v * 100}%`,
  },
} as any;

function setup() {
  const [draft, setDraft] = createSignal(makeDraft());
  const [change, setChange] = createSignal<DocChange>({
    touched: [],
    source: 'reset',
    seq: 0,
  });
  const [selected, setSelected] = createSignal<string | null>(null);
  const onGeometry = vi.fn();
  const onHover = vi.fn();
  const utils = render(() => (
    <DesignerCanvas
      store={store}
      t={(k) => k}
      draft={draft()}
      widget={{ id: 1, name: 'W' }}
      change={change()}
      shape="16:9"
      selectedId={selected()}
      hoverId={null}
      highlightIds={[]}
      manipulate
      movable={(id) => id !== 'root0001'}
      onSelect={setSelected}
      onHover={onHover}
      onGeometry={onGeometry}
    />
  ));
  const el = (id: string) =>
    utils.container.querySelector(`[data-cm-id="${id}"]`) as HTMLElement;
  return {
    utils,
    el,
    setDraft,
    setChange,
    selected,
    setSelected,
    onGeometry,
    onHover,
  };
}

// jsdom has no PointerEvent: without it, pointer events lose button and pointerId.
class TestPointerEvent extends MouseEvent {
  pointerId: number;
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 1;
  }
}

beforeEach(() => {
  mounts.count = 0;
  if (!('PointerEvent' in window))
    (window as any).PointerEvent = TestPointerEvent;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('DesignerCanvas', () => {
  it('selects the clicked node and outlines every rendered copy', async () => {
    const { el, selected, utils } = setup();
    await waitFor(() => expect(el('title001')).toBeTruthy());
    const items = utils.container.querySelectorAll('[data-cm-id="item0001"]');
    expect(items).toHaveLength(2);
    fireEvent.pointerDown(items[1], { button: 0, pointerId: 1 });
    fireEvent.pointerUp(items[1], { button: 0, pointerId: 1 });
    expect(selected()).toBe('item0001');
    await waitFor(() =>
      expect(
        utils.container.querySelectorAll(
          '.designer-canvas__outline.is-selected'
        )
      ).toHaveLength(2)
    );
  });

  it('applies style-only edits in place without remounting the player', async () => {
    const { el, setDraft, setChange } = setup();
    await waitFor(() => expect(mounts.count).toBe(1));
    const title = el('title001');
    setDraft(makeDraft('#ff0000'));
    setChange({ touched: ['#title001/style/color'], source: 'local', seq: 1 });
    expect(title.style.color).toBe('rgb(255, 0, 0)');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(mounts.count).toBe(1);
    expect(el('title001')).toBe(title);
  });

  it('rebuilds the preview (debounced) for structural edits', async () => {
    const { el, setDraft, setChange } = setup();
    await waitFor(() => expect(mounts.count).toBe(1));
    setDraft(
      makeDraft('#ffffff', [
        { $id: 'new00001', type: 'text', opts: { text: 'New' } },
      ])
    );
    setChange({ touched: ['#root0001/components'], source: 'local', seq: 1 });
    expect(el('new00001')).toBeNull();
    await waitFor(() => expect(el('new00001')).toBeTruthy());
    expect(mounts.count).toBe(2);
  });

  it('moves the selected node and commits one style edit on pointerup', async () => {
    const { el, setSelected, onGeometry, utils } = setup();
    await waitFor(() => expect(el('title001')).toBeTruthy());
    setSelected('title001');
    const stage = utils.getByTestId('designer-stage');
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue(
      rect(0, 0, 1000, 500)
    );
    vi.spyOn(el('root0001'), 'getBoundingClientRect').mockReturnValue(
      rect(0, 0, 1000, 500)
    );
    vi.spyOn(el('title001'), 'getBoundingClientRect').mockReturnValue(
      rect(100, 50, 200, 100)
    );
    fireEvent.pointerDown(el('title001'), {
      button: 0,
      pointerId: 7,
      clientX: 150,
      clientY: 80,
    });
    fireEvent.pointerMove(stage, { pointerId: 7, clientX: 250, clientY: 130 });
    expect(el('title001').style.transform).toContain('translate(100px, 50px)');
    fireEvent.pointerUp(stage, { pointerId: 7, clientX: 250, clientY: 130 });
    expect(el('title001').style.transform).toBe('');
    expect(onGeometry).toHaveBeenCalledTimes(1);
    expect(onGeometry.mock.calls[0][0]).toBe('title001');
    expect(onGeometry.mock.calls[0][1]).toMatchObject({
      position: 'absolute',
      left: '20%',
      top: '20%',
      right: undefined,
    });
  });
});

describe('geometry', () => {
  it('resizes from any handle and writes % positions and em sizes', () => {
    const start = { left: 100, top: 100, width: 200, height: 100 };
    expect(dragBox(start, 'se', 50, 20)).toEqual({
      left: 100,
      top: 100,
      width: 250,
      height: 120,
    });
    expect(dragBox(start, 'nw', 50, 20)).toEqual({
      left: 150,
      top: 120,
      width: 150,
      height: 80,
    });
    expect(dragBox(start, 'w', 500, 0).width).toBe(4);
    expect(
      boxStyle(
        { left: 250, top: 125, width: 200, height: 50 },
        { left: 0, top: 0, width: 1000, height: 500 },
        10,
        'se'
      )
    ).toMatchObject({
      left: '25%',
      top: '25%',
      width: '20em',
      height: '5em',
    });
  });
});

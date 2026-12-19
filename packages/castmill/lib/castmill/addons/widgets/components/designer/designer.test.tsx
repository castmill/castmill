import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@solidjs/testing-library';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { compileString } from 'sass';
import { ToastProvider } from '@castmill/ui-common';
import {
  THEMES,
  colorLiterals,
  mockMatchMedia,
  setTheme,
} from '@castmill/ui-common/testing';

import { DesignerPage } from './shell/designer-page';
import { NewWidgetDialog } from './new-widget/new-widget-dialog';
import { ProblemsDrawer } from './problems/problems-drawer';
import { Inspector } from './inspector/inspector';
import { indexNodes } from './model/tree';
import { parseWidgetsRoute, widgetsPath } from './routes';
import type { Draft } from './model/types';

const api = vi.hoisted(() => ({
  starters: vi.fn(),
  create: vi.fn(),
  clone: vi.fn(),
  getDraft: vi.fn(),
  patchDraft: vi.fn(),
  publish: vi.fn(),
  discard: vi.fn(),
  putFixture: vi.fn(),
  deleteFixture: vi.fn(),
  uploadAsset: vi.fn(),
  deleteAsset: vi.fn(),
  rename: vi.fn(),
}));

vi.mock('./services/authoring.service', async () => {
  const actual = await vi.importActual<
    typeof import('./services/authoring.service')
  >('./services/authoring.service');
  return { ...actual, createAuthoringApi: () => api };
});

vi.mock('../../services/widgets.service', () => ({
  WidgetsService: {
    getWidgetById: vi.fn(async () => ({
      id: 5,
      name: 'Lobby',
      slug: 'lobby',
      can_manage: true,
    })),
  },
}));

vi.mock('../../../playlists/components/widget-view', () => ({
  WidgetView: (props: { widget: { name: string } }) => (
    <div data-testid="preview">{props.widget.name}</div>
  ),
}));

const report = (errors = 0) => ({
  valid: errors === 0,
  errors,
  warnings: 1,
  findings: [
    {
      severity: 'warning',
      rule: 'font-required',
      path: '/fonts/0',
      node_id: null,
      message_key: 'templateLint.font-required',
      params: { name: 'Inter' },
      message: 'Font Inter blocks the item',
    },
  ],
});

const draft = (): Draft =>
  ({
    template: {
      $id: 'root0001',
      type: 'group',
      name: 'root',
      fontScale: true,
      style: {},
      components: [
        {
          $id: 'title001',
          type: 'text',
          name: 'title',
          opts: { text: 'Hello' },
          style: { position: 'absolute', left: '5%', top: '5%' },
        },
      ],
    },
    options_schema: {},
    data_schema: {},
    translations: {},
    fonts: [{ name: 'Inter', url: '/inter.woff2' }],
    assets: {},
    fixtures: [{ name: 'Default', options: {}, data: {} }],
    active_fixture: 'Default',
    settings: { aspect_ratio: '16:9', update_interval_seconds: 60 },
  }) as unknown as Draft;

const t = (key: string, params?: Record<string, unknown>) =>
  params ? `${key}:${Object.values(params).join(',')}` : key;
const store = {
  organizations: { selectedId: 'org-1' },
  env: { baseUrl: 'http://localhost' },
  i18n: { t, locale: () => 'en', formatNumber: (v: number) => String(v) },
  permissions: { matrix: { widgets: ['create', 'update'] } },
} as any;

const PHONE = '(max-width: 36em)';
const WIDE = '(min-width: 64em)';
const COARSE = '(pointer: coarse)';

const viewports = {
  desktop: [WIDE],
  tablet: [],
  phone: [PHONE, COARSE],
} as const;

const renderPage = () =>
  render(() => (
    <ToastProvider>
      <DesignerPage
        store={store}
        widgetId={5}
        onExit={vi.fn()}
        onOpen={vi.fn()}
      />
    </ToastProvider>
  ));

// jsdom has no ResizeObserver (the Modal's size animation uses one).
class NoopResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('ResizeObserver', NoopResizeObserver);
  api.getDraft.mockImplementation(async () => ({
    ...draft(),
    widget_id: 5,
    revision: 3,
    report: report(),
  }));
  api.patchDraft.mockImplementation(async (_id: number, base: number) => ({
    revision: base + 1,
    report: report(),
    assigned_ids: [],
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  document.documentElement.removeAttribute('data-theme');
  document.documentElement.removeAttribute('dir');
  localStorage.clear();
});

describe('DesignerPage', () => {
  for (const theme of THEMES) {
    for (const [name, queries] of Object.entries(viewports)) {
      it(`lays out the ${name} designer in the ${theme} theme`, async () => {
        setTheme(theme);
        const media = mockMatchMedia([...queries]);
        renderPage();
        await screen.findByText('widgets.designer.status.saved:3');
        expect(screen.getByDisplayValue('Lobby')).toBeInTheDocument();
        expect(
          screen.getByRole('button', { name: 'widgets.designer.publish' })
        ).toBeInTheDocument();
        const tabs = screen.queryAllByRole('tab').map((tab) => tab.textContent);
        if (name === 'desktop') {
          expect(tabs).toEqual([
            'widgets.designer.panes.inspector',
            'widgets.designer.panes.widget',
          ]);
          expect(screen.getByRole('tree')).toBeVisible();
        } else if (name === 'tablet') {
          expect(tabs).toEqual([
            'widgets.designer.panes.canvas',
            'widgets.designer.panes.layers',
            'widgets.designer.panes.inspector',
            'widgets.designer.panes.widget',
          ]);
        } else {
          expect(tabs).not.toContain('widgets.designer.panes.inspector');
        }
        media.restore();
      });
    }
  }

  it('adds a node through the palette and saves it as ops', async () => {
    const media = mockMatchMedia([WIDE]);
    renderPage();
    await screen.findByText('widgets.designer.status.saved:3');
    fireEvent.click(
      screen.getByRole('button', { name: /widgets.designer.layers.add/ })
    );
    fireEvent.click(
      await screen.findByRole('menuitem', {
        name: 'widgets.designer.types.text',
      })
    );
    await waitFor(() => expect(api.patchDraft).toHaveBeenCalled());
    const [, base, ops] = api.patchDraft.mock.calls[0];
    expect(base).toBe(3);
    expect(ops[0]).toMatchObject({
      op: 'add',
      path: 'node:root0001/components/-',
      value: { type: 'text' },
    });
    // The new node is selected in the inspector.
    expect(
      screen.getByDisplayValue('widgets.designer.types.text')
    ).toBeInTheDocument();
    media.restore();
  });

  it('publishes and explains incompatible playlist items', async () => {
    const media = mockMatchMedia([WIDE]);
    api.publish.mockRejectedValueOnce(
      Object.assign(
        new (await import('./services/authoring.service')).AuthoringError(
          'x',
          409,
          'incompatible',
          { total: 4 }
        )
      )
    );
    renderPage();
    await screen.findByText('widgets.designer.status.saved:3');
    fireEvent.click(
      screen.getByRole('button', { name: 'widgets.designer.publish' })
    );
    await screen.findByText('widgets.designer.publishErrors.incompatible:4');
    api.publish.mockResolvedValueOnce({
      widget: { id: 5 },
      version: 2,
      report: report(),
    });
    fireEvent.click(
      screen.getByRole('button', { name: 'widgets.designer.publish' })
    );
    await screen.findByText('widgets.designer.published:2');
    expect(api.publish).toHaveBeenLastCalledWith(5, 3);
    media.restore();
  });

  it('saves edits before publishing and does not publish when saving fails', async () => {
    const media = mockMatchMedia([WIDE]);
    api.patchDraft.mockRejectedValue(new TypeError('Failed to fetch'));
    renderPage();
    await screen.findByText('widgets.designer.status.saved:3');
    fireEvent.click(
      screen.getByRole('button', { name: /widgets.designer.layers.add/ })
    );
    fireEvent.click(
      await screen.findByRole('menuitem', {
        name: 'widgets.designer.types.text',
      })
    );
    fireEvent.click(
      screen.getByRole('button', { name: 'widgets.designer.publish' })
    );
    await waitFor(() => expect(api.patchDraft).toHaveBeenCalled());
    await screen.findAllByText('widgets.designer.notices.saveFailed');
    expect(api.publish).not.toHaveBeenCalled();
    media.restore();
  });

  it('offers a clone for widgets without a draft', async () => {
    const { AuthoringError } = await import('./services/authoring.service');
    api.getDraft.mockRejectedValueOnce(
      new AuthoringError('nf', 404, 'not_found')
    );
    renderPage();
    expect(
      await screen.findByText('widgets.designer.readonly')
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'widgets.designer.clone' })
    ).toBeInTheDocument();
  });
});

describe('DesignerPage states and shortcuts', () => {
  const key = (k: string, init: KeyboardEventInit = {}) =>
    fireEvent.keyDown(document.body, { key: k, ...init });
  const lastOps = () => api.patchDraft.mock.calls.flatMap((call) => call[2]);

  const selectTitle = async () => {
    renderPage();
    await screen.findByText('widgets.designer.status.saved:3');
    fireEvent.click(screen.getByText('title'));
    await screen.findByDisplayValue('title');
  };

  it('shows a loading state, then retries a failed load', async () => {
    let rejectLoad!: (error: unknown) => void;
    api.getDraft.mockImplementationOnce(
      () => new Promise((_resolve, reject) => (rejectLoad = reject))
    );
    renderPage();
    expect(
      await screen.findByRole('status', { name: 'common.loading' })
    ).toBeInTheDocument();
    await waitFor(() => expect(api.getDraft).toHaveBeenCalled());
    rejectLoad(new Error('offline'));
    fireEvent.click(
      await screen.findByRole('button', { name: 'widgets.designer.retry' })
    );
    await screen.findByText('widgets.designer.status.saved:3');
    expect(api.getDraft).toHaveBeenCalledTimes(2);
  });

  for (const theme of THEMES) {
    it(`nudges, duplicates, deletes, undoes and deselects from the keyboard (${theme}, RTL)`, async () => {
      setTheme(theme);
      document.documentElement.setAttribute('dir', 'rtl');
      const media = mockMatchMedia([WIDE]);
      await selectTitle();
      // The canvas keeps the widget's own direction: arrows aren't mirrored.
      expect(screen.getByTestId('designer-stage')).toHaveAttribute(
        'dir',
        'ltr'
      );
      key('ArrowRight');
      key('ArrowDown', { shiftKey: true });
      await waitFor(() =>
        expect(lastOps()).toEqual([
          { op: 'replace', path: 'node:title001/style/left', value: '5.5%' },
          { op: 'replace', path: 'node:title001/style/top', value: '10%' },
        ])
      );
      key('z', { ctrlKey: true });
      await waitFor(() =>
        expect(lastOps()).toContainEqual({
          op: 'replace',
          path: 'node:title001/style/top',
          value: '5%',
        })
      );
      key('d', { metaKey: true });
      await waitFor(() =>
        expect(lastOps()).toContainEqual(
          expect.objectContaining({
            op: 'add',
            path: 'node:root0001/components/1',
          })
        )
      );
      // The copy is selected; Delete removes it.
      key('Delete');
      await waitFor(() =>
        expect(lastOps()).toContainEqual(
          expect.objectContaining({ op: 'remove' })
        )
      );
      fireEvent.click(screen.getByText('title'));
      key('Escape');
      expect(
        await screen.findByText('widgets.designer.inspector.empty')
      ).toBeInTheDocument();
      media.restore();
    });
  }

  it('ignores shortcuts while typing and for the root', async () => {
    const media = mockMatchMedia([WIDE]);
    renderPage();
    await screen.findByText('widgets.designer.status.saved:3');
    fireEvent.click(screen.getByText('root'));
    key('Delete');
    key('ArrowLeft');
    fireEvent.keyDown(screen.getByDisplayValue('Lobby'), { key: 'Delete' });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(api.patchDraft).not.toHaveBeenCalled();
    media.restore();
  });

  for (const [name, queries] of Object.entries(viewports)) {
    it(`tracks and dismisses the getting-started checklist (${name})`, async () => {
      const media = mockMatchMedia([...queries]);
      const first = renderPage();
      await screen.findByText('widgets.designer.status.saved:3');
      const card = screen.getByRole('region', {
        name: 'widgets.designer.checklist.title',
      });
      expect(card).toHaveTextContent('widgets.designer.checklist.progress:0,4');
      fireEvent.click(
        screen.getByRole('button', {
          name: 'widgets.designer.checklist.portrait',
        })
      );
      expect(card).toHaveTextContent('widgets.designer.checklist.progress:1,4');
      fireEvent.click(
        screen.getByRole('button', {
          name: 'widgets.designer.checklist.dismiss',
        })
      );
      expect(
        screen.queryByRole('region', {
          name: 'widgets.designer.checklist.title',
        })
      ).toBeNull();
      first.unmount();
      // Remembered for this viewer.
      renderPage();
      await screen.findByText('widgets.designer.status.saved:3');
      expect(
        screen.queryByRole('region', {
          name: 'widgets.designer.checklist.title',
        })
      ).toBeNull();
      media.restore();
    });
  }

  it('ticks off content and option steps from edits', async () => {
    const media = mockMatchMedia([WIDE]);
    await selectTitle();
    const kinds = screen.getAllByRole('radio');
    fireEvent.click(
      kinds.find((k) => k.textContent === 'widgets.designer.source.option')!
    );
    const card = screen.getByRole('region', {
      name: 'widgets.designer.checklist.title',
    });
    expect(card).toHaveTextContent('widgets.designer.checklist.progress:2,4');
    media.restore();
  });
});

describe('Inspector', () => {
  for (const theme of THEMES) {
    it(`binds content to options and data, and anchors boxes (${theme}, phone)`, () => {
      setTheme(theme);
      const media = mockMatchMedia([PHONE, COARSE]);
      const doc = draft();
      doc.fixtures[0].data = { price: 3 };
      const edit = vi.fn();
      render(() => (
        <Inspector
          t={t}
          draft={doc}
          entry={indexNodes(doc.template).get('title001')}
          edit={edit}
          select={vi.fn()}
        />
      ));
      const kinds = screen.getAllByRole('radio');
      fireEvent.click(
        kinds.find((k) => k.textContent === 'widgets.designer.source.option')!
      );
      expect(edit.mock.calls[0][0]).toEqual([
        {
          op: 'add',
          path: '/options_schema/title_text',
          value: { type: 'string', order: 1, default: 'Hello' },
        },
        {
          op: 'replace',
          path: 'node:title001/opts/text',
          value: { key: 'options.title_text', default: 'Hello' },
        },
      ]);
      fireEvent.click(
        kinds.find((k) => k.textContent === 'widgets.designer.source.data')!
      );
      expect(edit.mock.calls[1][0]).toEqual([
        {
          op: 'replace',
          path: 'node:title001/opts/text',
          value: { key: 'data.price' },
        },
      ]);
      fireEvent.click(
        screen.getByRole('button', {
          name: 'widgets.designer.layout.anchors.middle-center',
        })
      );
      expect(edit.mock.calls[2][0]).toContainEqual({
        op: 'add',
        path: 'node:title001/style/margin-left',
        value: 'auto',
      });
      media.restore();
    });
  }

  it('asks to select something when nothing is selected', () => {
    render(() => (
      <Inspector
        t={t}
        draft={draft()}
        entry={undefined}
        edit={vi.fn()}
        select={vi.fn()}
      />
    ));
    expect(
      screen.getByText('widgets.designer.inspector.empty')
    ).toBeInTheDocument();
  });
});

describe('ProblemsDrawer', () => {
  it('explains findings with their i18n key and fixes mechanical ones', () => {
    const edit = vi.fn();
    render(() => (
      <ProblemsDrawer
        t={t}
        report={report() as any}
        draft={draft()}
        onClose={vi.fn()}
        onSelect={vi.fn()}
        edit={edit}
      />
    ));
    expect(
      screen.getByText('templateLint.font-required:Inter')
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole('button', { name: 'widgets.designer.problems.fix' })
    );
    expect(edit).toHaveBeenCalledWith([
      { op: 'add', path: '/fonts/0/optional', value: true },
    ]);
  });
});

describe('NewWidgetDialog', () => {
  it('creates a widget from a starter and opens it', async () => {
    api.starters.mockResolvedValue([
      {
        id: 'clock',
        name: 'Clock',
        description: 'Time',
        aspect_ratio: '1:1',
        translations: { en: { name: 'Clock and date' } },
      },
    ]);
    api.create.mockResolvedValue({
      widget: { id: 42 },
      draft: { revision: 0 },
      report: report(),
    });
    const onCreated = vi.fn();
    render(() => (
      <NewWidgetDialog store={store} onClose={vi.fn()} onCreated={onCreated} />
    ));
    fireEvent.click(await screen.findByText('Clock and date'));
    expect(screen.getByLabelText('widgets.designer.new.name')).toHaveValue(
      'Clock and date'
    );
    // The modal is still animating in, so query by text, not by role.
    fireEvent.click(
      screen.getByText('widgets.designer.new.create').closest('button')!
    );
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(42));
    expect(api.create).toHaveBeenCalledWith({
      name: 'Clock and date',
      aspect_ratio: '1:1',
      starter: 'clock',
    });
  });
});

describe('routes', () => {
  it('parses and builds the widgets paths', () => {
    expect(parseWidgetsRoute('/org/o/content/widgets')).toEqual({
      kind: 'list',
    });
    expect(parseWidgetsRoute('/org/o/content/widgets/new')).toEqual({
      kind: 'new',
    });
    expect(parseWidgetsRoute('/org/o/content/widgets/12')).toEqual({
      kind: 'details',
      id: 12,
    });
    expect(parseWidgetsRoute('/org/o/content/widgets/12/design')).toEqual({
      kind: 'design',
      id: 12,
    });
    expect(parseWidgetsRoute('/org/o/content/widgets/12/other')).toEqual({
      kind: 'list',
    });
    expect(widgetsPath('o', { kind: 'design', id: 3 })).toBe(
      '/org/o/content/widgets/3/design'
    );
  });
});

describe('designer styles', () => {
  const scss = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory()
        ? scss(path)
        : name.endsWith('.scss')
          ? [path]
          : [];
    });

  it('take every colour from theme tokens (light and dark)', () => {
    const files = scss(__dirname);
    expect(files.length).toBeGreaterThan(5);
    for (const file of files) {
      expect([
        file,
        colorLiterals(compileString(readFileSync(file, 'utf8')).css),
      ]).toEqual([file, []]);
    }
  });
});

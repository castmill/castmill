import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@solidjs/testing-library';

import WidgetsAddon from './index';

vi.mock('./designer/shell/designer-page', () => ({
  DesignerPage: (props: { widgetId: number; onExit: () => void }) => (
    <button onClick={props.onExit}>designer {props.widgetId}</button>
  ),
}));

vi.mock('./designer/new-widget/new-widget-dialog', () => ({
  NewWidgetDialog: () => <div>new widget dialog</div>,
}));

vi.mock('../services/widgets.service', () => ({
  WidgetsService: {
    fetchWidgets: vi.fn(async () => ({
      data: [
        {
          id: 1,
          name: 'Mine',
          slug: 'mine',
          template: { type: 'group' },
          can_manage: true,
          scope: 'organization',
        },
        {
          id: 2,
          name: 'Clock',
          slug: 'clock',
          template: { type: 'group' },
          can_manage: false,
          scope: 'system',
        },
      ],
      count: 2,
    })),
    getWidgetById: vi.fn(async () => null),
    getWidgetIntegrations: vi.fn(async () => []),
  },
}));

const navigate = vi.fn();
const store = (actions = ['create', 'update', 'delete']) =>
  ({
    organizations: { selectedId: 'org-1' },
    env: { baseUrl: 'http://localhost' },
    i18n: { t: (key: string) => key, locale: () => 'en' },
    permissions: { matrix: { widgets: actions } },
    router: { navigate },
  }) as any;

const at = (pathname: string, actions?: string[]) =>
  render(() => (
    <WidgetsAddon
      store={store(actions)}
      params={[{}, vi.fn()]}
      location={{ pathname, search: '' }}
    />
  ));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('widgets addon routes', () => {
  it('shows the designer at /:id/design and goes back to the list', () => {
    at('/org/org-1/content/widgets/7/design');
    fireEvent.click(screen.getByText('designer 7'));
    expect(navigate).toHaveBeenCalledWith('/org/org-1/content/widgets');
  });

  it('opens the "New widget" dialog at /new and from the toolbar', async () => {
    at('/org/org-1/content/widgets/new');
    expect(await screen.findByText('new widget dialog')).toBeInTheDocument();
    fireEvent.click(
      screen.getAllByText('widgets.designer.new.title')[0].closest('button')!
    );
    expect(navigate).toHaveBeenCalledWith(
      '/org/org-1/content/widgets/new',
      expect.anything()
    );
  });

  it('offers Design for own widgets and Clone for everyone who can create', async () => {
    at('/org/org-1/content/widgets');
    await waitFor(() =>
      expect(screen.getAllByText('Mine').length).toBeGreaterThan(0)
    );
    // Row actions are labelled "<action> <widget name>"; Design is hidden for system widgets.
    expect(
      screen.getByLabelText('widgets.designer.design Mine')
    ).toBeInTheDocument();
    expect(screen.queryByLabelText('widgets.designer.design Clock')).toBeNull();
    expect(
      screen.getByLabelText('widgets.designer.clone Clock')
    ).toBeInTheDocument();
  });

  it('hides the designer actions without permissions', async () => {
    at('/org/org-1/content/widgets', []);
    await waitFor(() =>
      expect(screen.getAllByText('Mine').length).toBeGreaterThan(0)
    );
    expect(screen.queryByLabelText('widgets.designer.design Mine')).toBeNull();
    expect(screen.queryByLabelText('widgets.designer.clone Clock')).toBeNull();
  });
});

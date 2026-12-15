import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@solidjs/testing-library';
import {
  createMemoryHistory,
  MemoryRouter,
  Route,
  useLocation,
} from '@solidjs/router';
import { createStore } from 'solid-js/store';
import { I18nProvider } from '../../i18n';
import { store, setStore } from '../../store/store';
import type { AddOn } from '../../interfaces/addon.interface';
import { organizationRoute } from '../../components/organization-route';
import RootRedirect from '../../components/root-redirect';
import PanelItem from '../../components/panel-item/panel-item';
import HomePage from './home-page';
import {
  DESKTOP,
  PHONE,
  TABLET_PORTRAIT,
  mockViewport,
} from '../../components/sidepanel/viewport.test-utils';

vi.mock('../../store/store', () => {
  const [store, setStore] = createStore({
    addons: [] as AddOn[],
    organizations: {
      data: [] as { id: string; name: string }[],
      loaded: true,
      loading: false,
      selectedId: 'org-1',
      selectedName: 'Studio One',
    },
    permissions: { role: 'admin' as string | undefined },
    onboarding: { showTour: false, highlightGuideButton: true },
    network: { isAdmin: false },
  });
  return { store, setStore };
});

const addon = (
  resource: string,
  mount_point: string,
  overrides: Partial<AddOn> = {}
): AddOn => ({
  id: resource,
  name: resource,
  description: '',
  version: '',
  author: '',
  license: '',
  path: '',
  component: '',
  icon: '',
  mount_point,
  mount_path: `/content/${resource}`,
  ...overrides,
});

const addons = [
  addon('medias', 'sidepanel.content.medias'),
  addon('playlists', 'sidepanel.content.playlists'),
  addon('devices', 'sidepanel.devices', { mount_path: '/devices/*rest' }),
];

const originalMatchMedia = window.matchMedia;

const Destination = () => {
  const location = useLocation();
  return <p data-testid="destination">{location.pathname}</p>;
};

const renderHome = (url = '/org/org-1') => {
  const history = createMemoryHistory();
  history.set({ value: url, replace: true, scroll: false });
  return render(() => (
    <I18nProvider>
      <MemoryRouter history={history}>
        <Route path="/" component={() => <RootRedirect />} />
        <Route path="/org/:orgId" component={organizationRoute(HomePage)} />
        <Route path="/org/:orgId/*rest" component={Destination} />
      </MemoryRouter>
    </I18nProvider>
  ));
};

describe('organization home', () => {
  afterEach(() => {
    window.matchMedia = originalMatchMedia;
  });

  beforeEach(() => {
    localStorage.clear();
    vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    setStore('addons', addons);
    setStore('organizations', {
      data: [
        {
          id: 'org-1',
          name: 'Studio One',
          created_at: '',
          updated_at: '',
        },
      ],
      loaded: true,
      loading: false,
      selectedId: 'org-1',
      selectedName: 'Studio One',
    });
    setStore('permissions', { role: 'admin' });
    setStore('onboarding', { showTour: false, highlightGuideButton: true });
  });

  it('shows useful content after the default login redirect', async () => {
    renderHome('/');

    expect(
      await screen.findByRole('heading', { name: 'Welcome back' })
    ).toBeInTheDocument();
    expect(screen.getByText('Studio One')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Take a guided tour' })
    ).toBeInTheDocument();
  });

  it.each([PHONE, TABLET_PORTRAIT, DESKTOP])(
    'keeps shortcuts accessible at viewport $widthEm em',
    (viewport) => {
      mockViewport(viewport);
      renderHome();

      for (const [name, path] of [
        ['Medias', '/content/medias'],
        ['Playlists', '/content/playlists'],
        ['Devices', '/devices'],
        ['Channels', '/channels'],
        ['Teams', '/teams'],
        ['Usage', '/usage'],
      ]) {
        expect(
          screen.getByRole('link', { name: new RegExp(name) })
        ).toHaveAttribute('href', `/org/org-1${path}`);
      }
    }
  );

  it('uses the installed addon path and navigates without losing organization context', async () => {
    setStore('addons', 0, 'mount_path', '/library/*');
    renderHome();
    fireEvent.click(screen.getByRole('link', { name: /Medias/ }));

    await waitFor(() =>
      expect(screen.getByTestId('destination')).toHaveTextContent(
        '/org/org-1/library'
      )
    );
  });

  it('does not offer unavailable or restricted addons', () => {
    setStore('addons', [
      addon('medias', 'sidepanel.content.medias', { mount_path: undefined }),
      addon('devices', 'network.devices', { mount_path: '/devices' }),
      addon('playlists', 'sidepanel.content.playlists', {
        organization_roles: ['manager'],
      }),
    ]);
    renderHome();

    expect(screen.queryByRole('link', { name: /Medias/ })).toBeNull();
    expect(screen.queryByRole('link', { name: /Devices/ })).toBeNull();
    expect(screen.queryByRole('link', { name: /Playlists/ })).toBeNull();
    expect(screen.getByRole('link', { name: /Channels/ })).toBeInTheDocument();

    setStore('permissions', 'role', 'manager');
    expect(screen.getByRole('link', { name: /Playlists/ })).toBeInTheDocument();
  });

  it('starts the existing onboarding tour', () => {
    renderHome();
    fireEvent.click(screen.getByRole('button', { name: 'Take a guided tour' }));
    expect(store.onboarding.showTour).toBe(true);
    expect(store.onboarding.highlightGuideButton).toBe(false);
  });

  it('does not render another organization before store synchronization', () => {
    renderHome('/org/org-2');
    expect(screen.queryByRole('heading', { name: 'Welcome back' })).toBeNull();

    setStore('organizations', {
      selectedId: 'org-2',
      selectedName: 'Studio Two',
    });
    expect(screen.getByText('Studio Two')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Channels/ })).toHaveAttribute(
      'href',
      '/org/org-2/channels'
    );
  });

  it('keeps deep links on their requested page', () => {
    renderHome('/org/org-1/channels');
    expect(screen.getByTestId('destination')).toHaveTextContent(
      '/org/org-1/channels'
    );
    expect(screen.queryByRole('heading', { name: 'Welcome back' })).toBeNull();
  });

  it('only marks the Home navigation link active on the home route', async () => {
    const history = createMemoryHistory();
    history.set({
      value: '/org/org-1/channels',
      replace: true,
      scroll: false,
    });
    render(() => (
      <MemoryRouter
        history={history}
        root={(props) => (
          <>
            <PanelItem to="/org/org-1" text="Home" level={0} end />
            {props.children}
          </>
        )}
      >
        <Route path="/org/:orgId" component={Destination} />
        <Route path="/org/:orgId/channels" component={Destination} />
      </MemoryRouter>
    ));

    expect(screen.getByRole('link', { name: 'Home' })).not.toHaveAttribute(
      'aria-current'
    );
    fireEvent.click(screen.getByRole('link', { name: 'Home' }));
    await waitFor(() =>
      expect(screen.getByRole('link', { name: 'Home' })).toHaveAttribute(
        'aria-current',
        'page'
      )
    );
  });
});

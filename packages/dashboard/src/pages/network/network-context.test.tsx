import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@solidjs/testing-library';
import { I18nProvider } from '../../i18n';
import { NetworkProvider, useNetworkContext } from './network-context';
import { NetworkService } from '../../services/network.service';
import { Component } from 'solid-js';
import { createStore } from 'solid-js/store';
import {
  createMemoryHistory,
  MemoryRouter,
  Route,
  useLocation,
} from '@solidjs/router';

vi.mock('../../services/network.service', () => ({
  NetworkService: {
    getSettings: vi.fn(),
    getStats: vi.fn(),
  },
}));

let mockStoreState: {
  network: { loaded: boolean; isAdmin: boolean; role?: string };
} = {
  network: { loaded: true, isAdmin: true },
};

vi.mock('../../store', () => ({
  get store() {
    return mockStoreState;
  },
  setStore: vi.fn(),
}));

const mockSettings = {
  id: 'network-123',
  name: 'Test Network',
  domain: 'test.example.com',
  email: 'support@test.com',
  logo: null,
  copyright: '© 2025 Test',
  invitation_only: false,
  invitation_only_org_admins: true,
  default_locale: 'en',
  privacy_policy_url: null,
  terms_url: null,
  meta: {},
  inserted_at: '2024-01-01T00:00:00Z',
  updated_at: '2024-01-01T00:00:00Z',
};

const mockStats = {
  organizations_count: 5,
  users_count: 25,
  devices_count: 100,
  teams_count: 10,
  total_storage_bytes: 1073741824,
};

// Helper component that consumes context and shows it
const ContextConsumer: Component = () => {
  const { settings, stats, loading, error } = useNetworkContext();
  return (
    <div>
      <span data-testid="loading">{String(loading())}</span>
      <span data-testid="error">{error() ?? 'none'}</span>
      <span data-testid="name">{settings()?.name ?? ''}</span>
      <span data-testid="users">{stats()?.users_count ?? ''}</span>
    </div>
  );
};

const renderProvider = () =>
  render(() => (
    <I18nProvider>
      <NetworkProvider>
        <ContextConsumer />
      </NetworkProvider>
    </I18nProvider>
  ));

describe('NetworkProvider', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockStoreState = { network: { loaded: true, isAdmin: true } };
  });

  it('loads settings and stats for admin users', async () => {
    vi.mocked(NetworkService.getSettings).mockResolvedValue(mockSettings);
    vi.mocked(NetworkService.getStats).mockResolvedValue(mockStats);

    renderProvider();

    await waitFor(() => {
      expect(screen.getByTestId('name').textContent).toBe('Test Network');
      expect(screen.getByTestId('users').textContent).toBe('25');
    });
  });

  it('shows access denied for non-admin users', async () => {
    mockStoreState = { network: { loaded: true, isAdmin: false } };

    renderProvider();

    await waitFor(() => {
      expect(screen.getByText(/access denied/i)).toBeInTheDocument();
    });

    expect(NetworkService.getSettings).not.toHaveBeenCalled();
  });

  it('waits for the admin status before checking access', async () => {
    vi.mocked(NetworkService.getSettings).mockResolvedValue(mockSettings);
    vi.mocked(NetworkService.getStats).mockResolvedValue(mockStats);
    const [state, setState] = createStore({
      network: { loaded: false, isAdmin: false },
    });
    mockStoreState = state;

    renderProvider();
    expect(screen.queryByText(/access denied/i)).not.toBeInTheDocument();
    expect(NetworkService.getSettings).not.toHaveBeenCalled();

    setState('network', { loaded: true, isAdmin: true });

    await waitFor(() => {
      expect(screen.getByTestId('name').textContent).toBe('Test Network');
    });
    expect(screen.queryByText(/access denied/i)).not.toBeInTheDocument();
  });

  describe('role changes while a page is open', () => {
    const adminState = () =>
      createStore<{
        network: { loaded: boolean; isAdmin: boolean; role?: string };
      }>({ network: { loaded: true, isAdmin: true, role: 'admin' } });

    it('deny an admin page and clear its data when the admin is demoted', async () => {
      vi.mocked(NetworkService.getSettings).mockResolvedValue(mockSettings);
      vi.mocked(NetworkService.getStats).mockResolvedValue(mockStats);
      const [state, setState] = adminState();
      mockStoreState = state;

      renderProvider();
      await waitFor(() =>
        expect(screen.getByTestId('name').textContent).toBe('Test Network')
      );

      setState('network', { isAdmin: false, role: undefined });

      await waitFor(() =>
        expect(screen.getByText(/access denied/i)).toBeInTheDocument()
      );
      expect(screen.queryByTestId('name')).not.toBeInTheDocument();
    });

    it('send a demoted admin from an admin page to the organizations', async () => {
      vi.mocked(NetworkService.getSettings).mockResolvedValue(mockSettings);
      vi.mocked(NetworkService.getStats).mockResolvedValue(mockStats);
      const [state, setState] = adminState();
      mockStoreState = state;
      const Location = () => (
        <div data-testid="location">{useLocation().pathname}</div>
      );
      const history = createMemoryHistory();
      history.set({ value: '/network/settings', replace: true, scroll: false });
      vi.spyOn(window, 'scrollTo').mockImplementation(() => {});

      render(() => (
        <I18nProvider>
          <MemoryRouter history={history}>
            <Route
              path="/network/settings"
              component={() => (
                <NetworkProvider>
                  <ContextConsumer />
                </NetworkProvider>
              )}
            />
            <Route path="/network/organizations" component={Location} />
          </MemoryRouter>
        </I18nProvider>
      ));
      await waitFor(() =>
        expect(screen.getByTestId('name').textContent).toBe('Test Network')
      );

      setState('network', { isAdmin: false, role: 'manager' });

      await waitFor(() =>
        expect(screen.getByTestId('location').textContent).toBe(
          '/network/organizations'
        )
      );
    });

    it('load the admin data when a manager is promoted', async () => {
      vi.mocked(NetworkService.getSettings).mockResolvedValue(mockSettings);
      vi.mocked(NetworkService.getStats).mockResolvedValue(mockStats);
      const [state, setState] = createStore<{
        network: { loaded: boolean; isAdmin: boolean; role?: string };
      }>({ network: { loaded: true, isAdmin: false, role: 'manager' } });
      mockStoreState = state;

      render(() => (
        <I18nProvider>
          <NetworkProvider managerAccess>
            <ContextConsumer />
          </NetworkProvider>
        </I18nProvider>
      ));
      await waitFor(() =>
        expect(screen.getByTestId('loading').textContent).toBe('false')
      );
      expect(NetworkService.getSettings).not.toHaveBeenCalled();

      setState('network', { isAdmin: true, role: 'admin' });

      await waitFor(() =>
        expect(screen.getByTestId('name').textContent).toBe('Test Network')
      );
    });

    it('ignore an admin load that answers after a demotion', async () => {
      let resolveSettings!: (s: typeof mockSettings) => void;
      vi.mocked(NetworkService.getSettings).mockReturnValue(
        new Promise((resolve) => (resolveSettings = resolve))
      );
      vi.mocked(NetworkService.getStats).mockResolvedValue(mockStats);
      const [state, setState] = adminState();
      mockStoreState = state;

      renderProvider();
      await waitFor(() =>
        expect(NetworkService.getSettings).toHaveBeenCalled()
      );

      setState('network', { isAdmin: false, role: undefined });
      await waitFor(() =>
        expect(screen.getByText(/access denied/i)).toBeInTheDocument()
      );

      resolveSettings(mockSettings);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(screen.getByText(/access denied/i)).toBeInTheDocument();
      expect(screen.queryByTestId('name')).not.toBeInTheDocument();
    });
  });

  it('shows error state when API fails', async () => {
    vi.mocked(NetworkService.getSettings).mockRejectedValue(
      new Error('Network error')
    );
    vi.mocked(NetworkService.getStats).mockRejectedValue(
      new Error('Network error')
    );

    renderProvider();

    // The provider renders its own error UI (not the children)
    await waitFor(() => {
      expect(screen.getByText('Network error')).toBeInTheDocument();
    });
  });

  describe('network managers', () => {
    beforeEach(() => {
      mockStoreState = {
        network: { loaded: true, isAdmin: false, role: 'manager' },
      };
    });

    it('render manager pages without admin-only settings and stats', async () => {
      render(() => (
        <I18nProvider>
          <NetworkProvider managerAccess>
            <ContextConsumer />
          </NetworkProvider>
        </I18nProvider>
      ));

      await waitFor(() =>
        expect(screen.getByTestId('loading').textContent).toBe('false')
      );
      expect(screen.getByTestId('error').textContent).toBe('none');
      expect(NetworkService.getSettings).not.toHaveBeenCalled();
      expect(NetworkService.getStats).not.toHaveBeenCalled();
    });

    it('are sent from admin pages to the organizations', async () => {
      const Location = () => (
        <div data-testid="location">{useLocation().pathname}</div>
      );
      const history = createMemoryHistory();
      history.set({ value: '/network/settings', replace: true, scroll: false });
      vi.spyOn(window, 'scrollTo').mockImplementation(() => {});

      render(() => (
        <I18nProvider>
          <MemoryRouter history={history}>
            <Route
              path="/network/settings"
              component={() => (
                <NetworkProvider>
                  <ContextConsumer />
                </NetworkProvider>
              )}
            />
            <Route path="/network/organizations" component={Location} />
          </MemoryRouter>
        </I18nProvider>
      ));

      await waitFor(() =>
        expect(screen.getByTestId('location').textContent).toBe(
          '/network/organizations'
        )
      );
      expect(NetworkService.getSettings).not.toHaveBeenCalled();
    });
  });
});

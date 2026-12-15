import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, waitFor } from '@solidjs/testing-library';
import { buildRedirectUrl } from './protected-route';
import ProtectedRoute from './protected-route';
import { store, setStore } from '../store/store';
import { OrganizationsService } from '../services/organizations.service';
import { NetworkService } from '../services/network.service';
import { dropOrganization } from '../utils/organization-membership';
import { startAuthSession } from './auth-session';

// ----- module mocks -----

const mockLoginUser = vi.fn();
const mockGetUser = vi.fn();
const mockCheckAuth = vi.fn();

vi.mock('./auth', () => ({
  checkAuth: () => mockCheckAuth(),
  getUser: () => mockGetUser(),
  loginUser: () => mockLoginUser(),
}));

const mockNavigate = vi.fn();
const mockLocation = { pathname: '/org/org-1/devices', search: '' };
const mockParams: { orgId?: string } = { orgId: 'org-1' };

vi.mock('@solidjs/router', () => ({
  useNavigate: () => mockNavigate,
  useLocation: () => mockLocation,
  useParams: () => mockParams,
}));

vi.mock('../store/store', () => ({
  store: {
    organizations: {
      data: [],
      loaded: false,
      loading: false,
      selectedId: null,
      selectedName: null,
    },
    addons: [],
    loadedAddons: false,
    loadingAddons: false,
    network: { loaded: false, loading: false },
    networkSettings: { loaded: false, loading: false },
    onboarding: { showTour: false, progress: null },
  },
  setStore: vi.fn(),
}));

vi.mock('../services/organizations.service', () => ({
  OrganizationsService: {
    getAll: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock('../services/network.service', () => ({
  NetworkService: {
    checkAdminStatus: vi.fn().mockResolvedValue({ is_admin: false }),
    getPublicSettings: vi.fn().mockResolvedValue({}),
  },
}));

vi.mock('../services/onboarding.service', () => ({
  OnboardingService: {
    getProgress: vi.fn().mockResolvedValue({
      completed_steps: [],
      is_completed: false,
      dismissed: false,
    }),
  },
}));

vi.mock('../hooks/usePermissions', () => ({
  usePermissions: () => ({ loadPermissions: vi.fn() }),
}));

vi.mock('../i18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
    locale: () => 'en',
    extendTranslations: vi.fn(),
  }),
}));

vi.mock('@castmill/ui-common', () => ({
  useToast: () => ({ error: vi.fn(), success: vi.fn(), info: vi.fn() }),
}));

vi.mock('./server-error/server-error', () => ({
  ServerError: () => null,
}));

vi.mock('./onboarding-dialog/onboarding-dialog', () => ({
  OnboardingDialog: () => null,
}));

vi.mock('./onboarding-tour/onboarding-tour', () => ({
  OnboardingTour: () => null,
}));

vi.mock('../env', () => ({
  baseUrl: 'http://localhost:4000',
  wsEndpoint: 'ws://localhost:4000',
}));

// ----- tests -----

describe('buildRedirectUrl', () => {
  it('returns login url with encoded pathname when not root', () => {
    expect(buildRedirectUrl('/invite', '')).toBe('/login?redirectTo=%2Finvite');
  });

  it('preserves query parameters when provided', () => {
    expect(buildRedirectUrl('/invite', '?token=abc123')).toBe(
      '/login?redirectTo=%2Finvite%3Ftoken%3Dabc123'
    );
  });

  it('redirects to bare login when destination is root', () => {
    expect(buildRedirectUrl('/', '')).toBe('/login');
  });

  it('preserves a registration QR link through login', () => {
    const redirect = buildRedirectUrl('/', '?registrationCode=XUFUG53BKL');
    const loginUrl = new URL(redirect, 'https://app.castmill.dev');

    expect(loginUrl.pathname).toBe('/login');
    expect(loginUrl.searchParams.get('redirectTo')).toBe(
      '/?registrationCode=XUFUG53BKL'
    );
  });
});

describe('ProtectedRoute auth-guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCheckAuth.mockReturnValue(true);
    mockLoginUser.mockResolvedValue(undefined);
    mockLocation.pathname = '/org/org-1/devices';
    mockLocation.search = '';
  });

  afterEach(() => {
    cleanup();
  });

  it('sends an unauthenticated QR scan to login with the code preserved', async () => {
    mockCheckAuth.mockReturnValue(false);
    mockLocation.pathname = '/';
    mockLocation.search = '?registrationCode=XUFUG53BKL';

    render(() => ProtectedRoute({ children: (_addons) => <></> }));

    await waitFor(() =>
      expect(mockNavigate).toHaveBeenCalledWith(
        '/login?redirectTo=%2F%3FregistrationCode%3DXUFUG53BKL',
        { replace: true, state: { from: '/' } }
      )
    );
    expect(mockLoginUser).not.toHaveBeenCalled();
  });

  it('preserves the QR code when a fresh browser has no session to restore', async () => {
    const auth = await vi.importActual<typeof import('./auth')>('./auth');
    auth.resetSession();
    auth.setAuthenticated(true);
    mockCheckAuth.mockImplementation(auth.checkAuth);
    mockGetUser.mockImplementation(auth.getUser);
    mockLoginUser.mockImplementation(() => auth.loginUser());
    mockLocation.pathname = '/';
    mockLocation.search = '?registrationCode=XUFUG53BKL';

    render(() => ProtectedRoute({ children: (_addons) => <></> }));

    await waitFor(() =>
      expect(mockNavigate).toHaveBeenCalledWith(
        '/login?redirectTo=%2F%3FregistrationCode%3DXUFUG53BKL',
        { replace: true }
      )
    );
    expect(mockLoginUser).toHaveBeenCalledTimes(1);
    expect(auth.checkAuth()).toBe(false);
  });

  it('skips loginUser() when user is already loaded', async () => {
    mockGetUser.mockReturnValue({ id: 'user-123', email: 'test@example.com' });

    render(() => ProtectedRoute({ children: (_addons) => <></> }));

    // Allow onMount to complete
    await waitFor(() => {
      expect(mockGetUser).toHaveBeenCalled();
    });

    expect(mockLoginUser).not.toHaveBeenCalled();
  });

  it('calls loginUser() when user is not yet loaded', async () => {
    // No id → user not loaded (page refresh scenario)
    mockGetUser.mockReturnValue({});

    render(() => ProtectedRoute({ children: (_addons) => <></> }));

    await waitFor(() => {
      expect(mockLoginUser).toHaveBeenCalledTimes(1);
    });
  });
});

describe('ProtectedRoute organization selection', () => {
  const organizations = [
    { id: 'org-1', name: 'Tylöprint AB', onboarding_completed: true },
    { id: 'org-2', name: 'Agency A', onboarding_completed: true },
  ];

  const selectedOrganization = async () => {
    render(() => ProtectedRoute({ children: (_addons) => <></> }));

    let selected: string | undefined;
    await waitFor(() => {
      const call = vi
        .mocked(setStore)
        .mock.calls.find(
          ([key, value]: any[]) =>
            key === 'organizations' && value?.loaded === true
        );
      expect(call).toBeDefined();
      selected = (call![1] as any).selectedId;
    });
    return selected;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    mockCheckAuth.mockReturnValue(true);
    mockGetUser.mockReturnValue({ id: 'user-1' });
    vi.mocked(OrganizationsService.getAll).mockResolvedValue(
      organizations as any
    );
    store.organizations.selectedId = null;
    mockLocation.search = '';
  });

  afterEach(() => {
    cleanup();
    mockParams.orgId = 'org-1';
    store.organizations.selectedId = null;
  });

  it('prefers the organization in the URL', async () => {
    mockParams.orgId = 'org-1';
    mockLocation.pathname = '/org/org-1/usage';
    store.organizations.selectedId = 'org-2';

    expect(await selectedOrganization()).toBe('org-1');
  });

  it('keeps the selected organization on routes without one, such as /settings', async () => {
    mockParams.orgId = undefined;
    mockLocation.pathname = '/settings';
    store.organizations.selectedId = 'org-2';

    expect(await selectedOrganization()).toBe('org-2');
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('uses the last selected organization after a reload', async () => {
    mockParams.orgId = undefined;
    mockLocation.pathname = '/settings';
    localStorage.setItem('castmill_last_organization_id', 'org-2');

    expect(await selectedOrganization()).toBe('org-2');
  });

  it('ignores a remembered organization the user is not a member of', async () => {
    mockParams.orgId = undefined;
    mockLocation.pathname = '/settings';
    localStorage.setItem('castmill_last_organization_id', 'org-9');

    expect(await selectedOrganization()).toBe('org-1');
  });
});

describe('ProtectedRoute network role', () => {
  const networkUpdate = async () => {
    render(() => ProtectedRoute({ children: (_addons) => <></> }));
    let update: any;
    await waitFor(() => {
      const call = vi
        .mocked(setStore)
        .mock.calls.find(
          ([key, value]: any[]) => key === 'network' && value?.loaded === true
        );
      expect(call).toBeDefined();
      update = call![1];
    });
    return update;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockCheckAuth.mockReturnValue(true);
    mockGetUser.mockReturnValue({ id: 'user-1' });
    vi.mocked(OrganizationsService.getAll).mockResolvedValue([]);
    store.network.loaded = false;
    store.network.loading = false;
  });

  afterEach(() => cleanup());

  it.each([
    [{ is_admin: true, network_id: 'n', role: 'admin' }, 'admin', true],
    [{ is_admin: false, network_id: 'n', role: 'manager' }, 'manager', false],
    // Servers without the role field: admins only.
    [{ is_admin: true, network_id: 'n' }, 'admin', true],
    [{ is_admin: false, network_id: null }, undefined, false],
  ])('stores the role from %o', async (status, role, isAdmin) => {
    vi.mocked(NetworkService.checkAdminStatus).mockResolvedValue(status as any);

    const update = await networkUpdate();
    expect(update.role).toBe(role);
    expect(update.isAdmin).toBe(isAdmin);
  });
});

describe('ProtectedRoute organization loading', () => {
  const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => (resolve = res));
    return { promise, resolve };
  };
  const org = (id: string) => ({ id, name: `Org ${id}` }) as any;
  const appliedLists = () =>
    vi
      .mocked(setStore)
      .mock.calls.filter(
        ([key, value]: any[]) =>
          key === 'organizations' && value?.loaded === true
      )
      .map(([, value]: any[]) => value.data.map((o: any) => o.id));

  beforeEach(() => {
    vi.clearAllMocks();
    mockCheckAuth.mockReturnValue(true);
    mockGetUser.mockReturnValue({ id: 'user-1' });
    mockParams.orgId = 'org-1';
    mockLocation.pathname = '/org/org-1/devices';
  });

  afterEach(() => cleanup());

  it('does not restore an organization dropped while loading', async () => {
    const stale = deferred<any[]>();
    vi.mocked(OrganizationsService.getAll)
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce([org('org-1')]);

    render(() => ProtectedRoute({ children: (_addons) => <></> }));
    await waitFor(() =>
      expect(OrganizationsService.getAll).toHaveBeenCalledTimes(1)
    );

    // Access to org-c ends before the list fetched earlier arrives.
    dropOrganization('org-c');
    stale.resolve([org('org-1'), org('org-c')]);

    await waitFor(() =>
      expect(OrganizationsService.getAll).toHaveBeenCalledTimes(2)
    );
    await waitFor(() => expect(appliedLists()).toEqual([['org-1']]));
  });

  it('does not apply organizations answered after the session ended', async () => {
    const pending = deferred<any[]>();
    vi.mocked(OrganizationsService.getAll).mockReturnValueOnce(pending.promise);

    render(() => ProtectedRoute({ children: (_addons) => <></> }));
    await waitFor(() =>
      expect(OrganizationsService.getAll).toHaveBeenCalledTimes(1)
    );

    startAuthSession();
    pending.resolve([org('org-1')]);
    await pending.promise;
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(appliedLists()).toEqual([]);
    expect(NetworkService.checkAdminStatus).not.toHaveBeenCalled();
  });
});

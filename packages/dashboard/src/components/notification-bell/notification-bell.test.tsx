import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, fireEvent, waitFor } from '@solidjs/testing-library';
import NotificationBell from './notification-bell';
import { authFetch } from '../auth';
import { I18nProvider } from '../../i18n';

// Mock the auth module
vi.mock('../auth', () => ({
  getUser: vi.fn(() => ({ id: 'user-123', email: 'test@example.com' })),
  authFetch: vi.fn(() =>
    Promise.resolve({ ok: true, json: () => Promise.resolve({ count: 0 }) })
  ),
}));

// Mock the router
vi.mock('@solidjs/router', () => ({
  useNavigate: () => vi.fn(),
}));

const { mockStore } = vi.hoisted(() => ({
  mockStore: {
    socket: undefined as any,
    organizations: { selectedId: 'org-1' },
  },
}));

vi.mock('../../store', () => ({ store: mockStore }));

const membership = vi.hoisted(() => ({
  dropOrganization: vi.fn(),
  refreshOrganizationAccess: vi.fn(() => Promise.resolve()),
  reloadOrganizations: vi.fn(() => Promise.resolve()),
}));
vi.mock('../../utils/organization-membership', () => membership);

const networkStaff = vi.hoisted(() => ({
  loadNetworkStatus: vi.fn(() => Promise.resolve()),
}));
vi.mock('../../utils/network-staff', () => networkStaff);

describe('NotificationBell Component', () => {
  const renderWithI18n = (component: () => any) => {
    return render(() => <I18nProvider>{component()}</I18nProvider>);
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockStore.socket = undefined;
  });

  it('ignores an initial unread count older than a live update', async () => {
    let respond: (value: any) => void = () => {};
    vi.mocked(authFetch).mockReturnValueOnce(
      new Promise((resolve) => (respond = resolve)) as any
    );
    const handlers: Record<string, (payload: any) => void> = {};
    const push = { receive: () => push };
    mockStore.socket = {
      channel: () => ({
        join: () => push,
        on: (event: string, handler: (payload: any) => void) => {
          handlers[event] = handler;
        },
        leave: vi.fn(),
      }),
    };

    const { container } = renderWithI18n(() => <NotificationBell />);
    const badge = () => container.querySelector('.notification-badge');

    await waitFor(() => expect(handlers.notifications_deleted).toBeDefined());
    handlers.notifications_deleted({ ids: [1], unread_count: 3 });
    await waitFor(() => expect(badge()?.textContent).toBe('3'));

    // The initial request was answered before the deletion.
    respond({ ok: true, json: () => Promise.resolve({ count: 5 }) });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(badge()?.textContent).toBe('3');
  });

  it('updates the unread count when notifications are deleted', async () => {
    const handlers: Record<string, (payload: any) => void> = {};
    const push = { receive: () => push };
    mockStore.socket = {
      channel: () => ({
        join: () => push,
        on: (event: string, handler: (payload: any) => void) => {
          handlers[event] = handler;
        },
        leave: vi.fn(),
      }),
    };

    const { container } = renderWithI18n(() => <NotificationBell />);
    const badge = () => container.querySelector('.notification-badge');

    await waitFor(() => expect(handlers.notifications_deleted).toBeDefined());
    // Let the initial unread count request finish first.
    await waitFor(() => expect(authFetch).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));

    handlers.new_notification({ notification: { id: 1 }, unread_count: 2 });
    await waitFor(() => expect(badge()?.textContent).toBe('2'));

    // The dialog is closed, so only the bell can update the count.
    handlers.notifications_deleted({ ids: [1], unread_count: 1 });
    await waitFor(() => expect(badge()?.textContent).toBe('1'));

    handlers.notifications_deleted({ ids: [2], unread_count: 0 });
    await waitFor(() => expect(badge()).toBeNull());
  });

  it('should render the bell icon', () => {
    const { container } = renderWithI18n(() => <NotificationBell />);

    const bell = container.querySelector('.notification-bell');
    expect(bell).toBeTruthy();
  });

  it('should render without badge when unread count is zero', () => {
    const { container } = renderWithI18n(() => <NotificationBell />);

    const badge = container.querySelector('.notification-badge');
    expect(badge).toBeFalsy();
  });

  it('should handle click events', () => {
    const { container } = renderWithI18n(() => <NotificationBell />);

    const bell = container.querySelector('.notification-bell');
    expect(bell).toBeTruthy();

    // Should not throw when clicked
    fireEvent.click(bell!);
  });

  it('should be accessible', () => {
    const { container } = renderWithI18n(() => <NotificationBell />);

    const bell = container.querySelector('.notification-bell');
    expect(bell).toBeTruthy();

    // Check if it's focusable (for keyboard navigation)
    expect(bell).toBeInstanceOf(HTMLElement);
  });

  it('updates the organizations when a membership ends or starts', async () => {
    const handlers: Record<string, (payload: any) => void> = {};
    const push = { receive: () => push };
    mockStore.socket = {
      channel: () => ({
        join: () => push,
        on: (event: string, handler: (payload: any) => void) => {
          handlers[event] = handler;
        },
        leave: vi.fn(),
      }),
    };

    renderWithI18n(() => <NotificationBell />);
    await waitFor(() => expect(handlers.membership_ended).toBeDefined());

    handlers.membership_ended({ organization_id: 'org-1' });
    expect(membership.dropOrganization).toHaveBeenCalledWith('org-1');

    handlers.membership_started({ organization_id: 'org-2' });
    expect(membership.reloadOrganizations).toHaveBeenCalled();
  });

  it('refreshes the organization access on support access notifications', async () => {
    const handlers: Record<string, (payload: any) => void> = {};
    const push = { receive: () => push };
    mockStore.socket = {
      channel: () => ({
        join: () => push,
        on: (event: string, handler: (payload: any) => void) => {
          handlers[event] = handler;
        },
        leave: vi.fn(),
      }),
    };

    renderWithI18n(() => <NotificationBell />);
    await waitFor(() => expect(handlers.new_notification).toBeDefined());

    for (const type of ['support_access_extended', 'support_access_ended']) {
      handlers.new_notification({
        notification: { id: 1, type, metadata: { organization_id: 'org-1' } },
        unread_count: 1,
      });
    }
    expect(membership.refreshOrganizationAccess).toHaveBeenCalledTimes(2);
    expect(membership.refreshOrganizationAccess).toHaveBeenCalledWith('org-1');

    // Other notifications leave the organization's access alone.
    handlers.new_notification({
      notification: {
        id: 2,
        type: 'device_offline',
        metadata: { organization_id: 'org-1' },
      },
      unread_count: 2,
    });
    expect(membership.refreshOrganizationAccess).toHaveBeenCalledTimes(2);
  });

  it('refreshes the organization access when a membership changes', async () => {
    const handlers: Record<string, (payload: any) => void> = {};
    const push = { receive: () => push };
    mockStore.socket = {
      channel: () => ({
        join: () => push,
        on: (event: string, handler: (payload: any) => void) => {
          handlers[event] = handler;
        },
        leave: vi.fn(),
      }),
    };

    renderWithI18n(() => <NotificationBell />);
    await waitFor(() => expect(handlers.membership_changed).toBeDefined());

    handlers.membership_changed({ organization_id: 'org-1' });
    expect(membership.refreshOrganizationAccess).toHaveBeenCalledWith('org-1');
  });

  it('reloads organizations and permissions on every channel join', async () => {
    // Events sent before the first join are lost, and Phoenix calls the join
    // hooks again on every rejoin after a reconnect.
    let onJoined: (resp: any) => void = () => {};
    const push = {
      receive: (status: string, callback: (resp: any) => void) => {
        if (status === 'ok') onJoined = callback;
        return push;
      },
    };
    mockStore.socket = {
      channel: () => ({ join: () => push, on: vi.fn(), leave: vi.fn() }),
    };

    renderWithI18n(() => <NotificationBell />);
    await waitFor(() => expect(mockStore.socket).toBeDefined());

    expect(membership.refreshOrganizationAccess).not.toHaveBeenCalled();
    expect(networkStaff.loadNetworkStatus).not.toHaveBeenCalled();

    // First join: access may have changed while the dashboard loaded it.
    onJoined({ unread_count: 0 });
    expect(membership.refreshOrganizationAccess).toHaveBeenCalledTimes(1);
    expect(membership.refreshOrganizationAccess).toHaveBeenCalledWith(
      undefined
    );
    expect(networkStaff.loadNetworkStatus).toHaveBeenCalledTimes(1);
    expect(networkStaff.loadNetworkStatus).toHaveBeenCalledWith({
      refresh: true,
    });

    // Rejoin after a reconnect: changes sent while disconnected are lost.
    onJoined({ unread_count: 0 });
    expect(membership.refreshOrganizationAccess).toHaveBeenCalledTimes(2);
    expect(networkStaff.loadNetworkStatus).toHaveBeenCalledTimes(2);
  });

  it('reloads the network role when it changes', async () => {
    const handlers: Record<string, (payload: any) => void> = {};
    const push = { receive: () => push };
    mockStore.socket = {
      channel: () => ({
        join: () => push,
        on: (event: string, handler: (payload: any) => void) => {
          handlers[event] = handler;
        },
        leave: vi.fn(),
      }),
    };

    renderWithI18n(() => <NotificationBell />);
    await waitFor(() => expect(handlers.network_role_changed).toBeDefined());

    handlers.network_role_changed({ network_id: 'net-1' });
    expect(networkStaff.loadNetworkStatus).toHaveBeenCalledWith({
      refresh: true,
    });
  });
});

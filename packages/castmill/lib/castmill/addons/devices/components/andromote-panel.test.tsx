import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@solidjs/testing-library';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ANDROMOTE_POLL_MS,
  AndromotePanel,
  andromoteDisplayStatus,
} from './andromote-panel';
import { DevicesService } from '../services/devices.service';
import type { AndromoteStatus } from '../interfaces/andromote.interface';

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));

vi.mock('@castmill/ui-common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@castmill/ui-common')>()),
  useToast: () => toast,
}));

vi.mock('../services/devices.service', () => ({
  DevicesService: {
    getAndromote: vi.fn(),
    approveAndromote: vi.fn(),
    revokeAndromote: vi.fn(),
    endAndromoteSession: vi.fn(),
    listAndromoteEvents: vi.fn(),
    listAndromoteConnections: vi.fn(),
    updateAndromote: vi.fn(),
  },
}));

const service = DevicesService as unknown as Record<
  string,
  ReturnType<typeof vi.fn>
>;

const t = (key: string, params?: Record<string, any>) =>
  params ? `${key} ${JSON.stringify(params)}` : key;

const installation = (overrides: Record<string, any> = {}) => ({
  status: 'active',
  online: true,
  last_seen_at: '2026-01-02T10:00:00Z',
  app_version: '1.2.0',
  android_version: '9',
  sdk_int: 28,
  model: 'Box X',
  root_mode: 'su',
  ...overrides,
});

const statusWith = (
  overrides: Record<string, any> | null = {},
  session: AndromoteStatus['session'] = null
): AndromoteStatus => ({
  installation: overrides ? (installation(overrides) as any) : null,
  session,
});

const createChannel = (topic = 'device_updates:device-1') => {
  const handlers = new Map<string, (payload: any) => void>();
  return {
    topic,
    on: vi.fn((event: string, callback: (payload: any) => void) => {
      handlers.set(event, callback);
      return 7;
    }),
    off: vi.fn(),
    push: (event: string, payload: any) => handlers.get(event)?.(payload),
  };
};

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

describe('andromoteDisplayStatus', () => {
  it('derives the display state', () => {
    expect(andromoteDisplayStatus(null)).toBe('not_installed');
    expect(andromoteDisplayStatus(statusWith(null))).toBe('not_installed');
    expect(andromoteDisplayStatus(statusWith({ status: 'pending' }))).toBe(
      'pending'
    );
    expect(andromoteDisplayStatus(statusWith({ status: 'revoked' }))).toBe(
      'revoked'
    );
    expect(andromoteDisplayStatus(statusWith({ online: false }))).toBe(
      'offline'
    );
    expect(andromoteDisplayStatus(statusWith())).toBe('online');
  });
});

describe('AndromotePanel', () => {
  let openWindow: ReturnType<typeof vi.fn>;

  const renderPanel = (
    props: Partial<Parameters<typeof AndromotePanel>[0]> = {}
  ) =>
    render(() => (
      <AndromotePanel
        baseUrl="/api"
        organizationId="org 1"
        deviceId="device-1"
        canRemoteAccess
        supported
        openWindow={openWindow}
        formatDate={(date) => `D(${date.toISOString()})`}
        t={t}
        {...props}
      />
    ));

  beforeEach(() => {
    vi.clearAllMocks();
    openWindow = vi.fn();
    service.getAndromote.mockResolvedValue(statusWith());
    service.approveAndromote.mockResolvedValue(undefined);
    service.revokeAndromote.mockResolvedValue(undefined);
    service.endAndromoteSession.mockResolvedValue(undefined);
    service.listAndromoteEvents.mockResolvedValue({ data: [], count: 0 });
    service.listAndromoteConnections.mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('shows the online installation and opens the remote window', async () => {
    renderPanel();
    expect(screen.getByRole('status')).toHaveTextContent('common.loading');
    expect(await screen.findByTestId('andromote-status')).toHaveTextContent(
      'devices.andromote.status.online'
    );
    expect(screen.getByText('1.2.0')).toBeInTheDocument();
    expect(screen.getByText('Box X')).toBeInTheDocument();
    expect(screen.getByText('su')).toBeInTheDocument();
    expect(
      screen.getByText(/devices.andromote.androidWithSdk.*"sdk":28/)
    ).toBeInTheDocument();
    expect(screen.getByText('D(2026-01-02T10:00:00.000Z)')).toBeInTheDocument();
    expect(service.getAndromote).toHaveBeenCalledWith('/api', 'device-1');

    fireEvent.click(screen.getByText('devices.andromote.open'));
    expect(openWindow).toHaveBeenCalledWith(
      `${window.location.origin}/org/org%201/devices/device-1/andromote`
    );
    expect(screen.queryByText('devices.andromote.approve')).toBeNull();
  });

  it('uses window.open and reports blocked popups', async () => {
    const opened = { opener: 'x' } as any;
    const open = vi
      .spyOn(window, 'open')
      .mockReturnValueOnce(opened)
      .mockReturnValueOnce(null);
    openWindow = undefined as any;
    renderPanel();
    const button = await screen.findByText('devices.andromote.open');
    fireEvent.click(button);
    expect(open).toHaveBeenCalledWith(
      expect.stringContaining('/andromote'),
      '_blank'
    );
    expect(opened.opener).toBeNull();
    fireEvent.click(button);
    expect(toast.error).toHaveBeenCalledWith('devices.andromote.popupBlocked');
    open.mockRestore();
  });

  it('shows the not installed state', async () => {
    service.getAndromote.mockResolvedValue(statusWith(null));
    renderPanel();
    expect(
      await screen.findByText('devices.andromote.notInstalledHint')
    ).toBeInTheDocument();
    expect(screen.queryByText('devices.andromote.open')).toBeNull();
  });

  it('renders nothing on unsupported devices without an installation', async () => {
    service.getAndromote.mockResolvedValue(statusWith(null));
    const view = renderPanel({ supported: false });
    await waitFor(() => expect(service.getAndromote).toHaveBeenCalled());
    await Promise.resolve();
    expect(view.container).toBeEmptyDOMElement();
  });

  it('shows existing installations on devices without the capability', async () => {
    renderPanel({ supported: undefined });
    expect(
      await screen.findByText('devices.andromote.status.online')
    ).toBeInTheDocument();
  });

  it('lists recent connections', async () => {
    service.listAndromoteConnections.mockResolvedValue([
      {
        id: 'c1',
        status: 'active',
        started_at: '2026-01-02T10:00:00Z',
        user_name: 'Ada',
        client_ip: '10.0.0.1',
      },
      {
        id: 'c2',
        status: 'ended',
        end_reason: 'stopped',
        started_at: '2026-01-02T08:00:00Z',
        ended_at: '2026-01-02T08:05:00Z',
        user_email: 'bob@example.com',
      },
      {
        id: 'c3',
        status: 'ended',
        end_reason: 'custom',
        started_at: '2026-01-02T07:00:00Z',
        ended_at: '2026-01-02T07:00:20Z',
      },
    ]);
    renderPanel();
    const list = await screen.findByTestId('andromote-connections');
    await waitFor(() => expect(list.querySelectorAll('li')).toHaveLength(3));
    expect(service.listAndromoteConnections).toHaveBeenCalledWith(
      '/api',
      'device-1'
    );
    const [active, stopped, other] = Array.from(list.querySelectorAll('li'));
    expect(active).toHaveTextContent('Ada');
    expect(active).toHaveTextContent(
      'devices.andromote.connectionInProgress · 10.0.0.1'
    );
    expect(stopped).toHaveTextContent('bob@example.com');
    expect(stopped).toHaveTextContent(
      'devices.andromote.duration {"minutes":5} · devices.andromote.endReasons.stopped'
    );
    expect(other).toHaveTextContent('devices.andromote.unknownUser');
    expect(other).toHaveTextContent(
      'devices.andromote.durationUnderMinute · devices.andromote.reason {"reason":"custom"}'
    );
  });

  it('shows failed and empty connection states', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    service.listAndromoteConnections.mockRejectedValueOnce(new Error('x'));
    renderPanel();
    expect(
      await screen.findByText('devices.andromote.connectionsFailed')
    ).toBeInTheDocument();
    cleanup();
    renderPanel();
    expect(
      await screen.findByText('devices.andromote.noConnections')
    ).toBeInTheDocument();
  });

  it('shows minimal installations with placeholders', async () => {
    service.getAndromote.mockResolvedValue(
      statusWith({
        online: false,
        last_seen_at: null,
        app_version: null,
        android_version: '7',
        sdk_int: null,
        model: null,
        root_mode: null,
      })
    );
    renderPanel();
    expect(
      await screen.findByText('devices.andromote.offlineHint')
    ).toBeInTheDocument();
    expect(screen.getByText('7')).toBeInTheDocument();
    expect(screen.getByText('devices.andromote.never')).toBeInTheDocument();
    expect(
      screen.getByText('devices.andromote.open').closest('button')
    ).toBeDisabled();
  });

  it('approves pending installations', async () => {
    service.getAndromote.mockResolvedValueOnce(
      statusWith({ status: 'pending' })
    );
    renderPanel();
    expect(
      await screen.findByText('devices.andromote.pendingHint')
    ).toBeInTheDocument();
    expect(
      screen.getByText('devices.andromote.approveFirst')
    ).toBeInTheDocument();
    expect(
      screen.getByText('devices.andromote.open').closest('button')
    ).toBeDisabled();
    fireEvent.click(screen.getByText('devices.andromote.approve'));
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('devices.andromote.approved')
    );
    expect(service.approveAndromote).toHaveBeenCalledWith('/api', 'device-1');
    expect(service.getAndromote).toHaveBeenCalledTimes(2);
    expect(
      await screen.findByText('devices.andromote.status.online')
    ).toBeInTheDocument();
  });

  it('reports failed actions', async () => {
    service.getAndromote.mockResolvedValue(statusWith({ status: 'pending' }));
    service.approveAndromote.mockRejectedValueOnce(new Error('nope'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    renderPanel();
    fireEvent.click(await screen.findByText('devices.andromote.approve'));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'devices.andromote.approveFailed'
      )
    );
  });

  it('revokes after confirmation', async () => {
    renderPanel();
    fireEvent.click(await screen.findByText('devices.andromote.revoke'));
    expect(
      await screen.findByText('devices.andromote.revokeMessage')
    ).toBeInTheDocument();
    let buttons: HTMLElement[] = [];
    await waitFor(() => {
      buttons = screen.getAllByRole('button', {
        name: 'devices.andromote.revoke',
      });
      expect(buttons.length).toBe(2);
    });
    fireEvent.click(buttons[1]);
    await waitFor(() =>
      expect(service.revokeAndromote).toHaveBeenCalledWith('/api', 'device-1')
    );
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('devices.andromote.revoked')
    );
  });

  it('re-approves revoked installations', async () => {
    service.getAndromote.mockResolvedValue(statusWith({ status: 'revoked' }));
    renderPanel();
    expect(
      await screen.findByText('devices.andromote.revokedHint')
    ).toBeInTheDocument();
    expect(screen.queryByText('devices.andromote.revoke')).toBeNull();
    fireEvent.click(screen.getByText('devices.andromote.approve'));
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('devices.andromote.approved')
    );
    expect(service.approveAndromote).toHaveBeenCalledWith('/api', 'device-1');
  });

  it('removes revoked installations after confirmation', async () => {
    service.getAndromote.mockResolvedValue(statusWith({ status: 'revoked' }));
    renderPanel();
    fireEvent.click(await screen.findByText('devices.andromote.remove'));
    expect(
      await screen.findByText('devices.andromote.removeMessage')
    ).toBeInTheDocument();
    let buttons: HTMLElement[] = [];
    await waitFor(() => {
      buttons = screen.getAllByRole('button', {
        name: 'devices.andromote.remove',
      });
      expect(buttons.length).toBe(2);
    });
    fireEvent.click(buttons[1]);
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('devices.andromote.removed')
    );
    expect(service.revokeAndromote).toHaveBeenCalledWith('/api', 'device-1');
  });

  it('shows and ends an active session', async () => {
    service.getAndromote.mockResolvedValue(
      statusWith(
        {},
        {
          id: 's1',
          status: 'active',
          user_id: 'u1',
          inserted_at: '2026-01-02T11:00:00Z',
        }
      )
    );
    renderPanel();
    const session = await screen.findByTestId('andromote-session');
    expect(session).toHaveTextContent('devices.andromote.unknownUser');
    expect(session).toHaveTextContent('D(2026-01-02T11:00:00.000Z)');
    fireEvent.click(screen.getByText('devices.andromote.endSession'));
    await waitFor(() =>
      expect(service.endAndromoteSession).toHaveBeenCalledWith(
        '/api',
        'device-1',
        's1'
      )
    );
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        'devices.andromote.sessionEnded'
      )
    );
  });

  it('uses the session user name when available and hides ended sessions', async () => {
    service.getAndromote.mockResolvedValueOnce(
      statusWith(
        {},
        {
          id: 's1',
          status: 'requested',
          user_id: 'u1',
          user_name: 'Ada',
          inserted_at: 'not a date',
        }
      )
    );
    renderPanel();
    const session = await screen.findByTestId('andromote-session');
    expect(session).toHaveTextContent('"user":"Ada"');
    expect(session).toHaveTextContent('not a date');
  });

  describe('self-update', () => {
    const updatable = (overrides: Record<string, any> = {}) =>
      statusWith({
        capabilities: { self_update: true },
        update: { current: '1.2.0', latest: '1.3.0', available: true },
        ...overrides,
      });

    const updateButton = () =>
      screen.findByRole('button', { name: 'devices.andromote.update.button' });

    const confirmUpdate = async () => {
      let buttons: HTMLElement[] = [];
      await waitFor(() => {
        buttons = screen.getAllByRole('button', {
          name: 'devices.andromote.update.button',
        });
        expect(buttons.length).toBe(2);
      });
      fireEvent.click(buttons[1]);
    };

    it('updates after confirmation and shows the progress', async () => {
      service.getAndromote.mockResolvedValue(updatable());
      service.updateAndromote.mockResolvedValue(
        updatable({
          app_update: { state: 'requested', version: '1.3.0' },
        })
      );
      renderPanel();
      expect(
        await screen.findByText(
          'devices.andromote.update.available {"version":"1.3.0"}'
        )
      ).toBeInTheDocument();
      fireEvent.click(await updateButton());
      expect(
        await screen.findByText('devices.andromote.update.confirmMessage')
      ).toBeInTheDocument();
      await confirmUpdate();
      await waitFor(() =>
        expect(service.updateAndromote).toHaveBeenCalledWith('/api', 'device-1')
      );
      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith(
          'devices.andromote.update.requested'
        )
      );
      expect(
        await screen.findByText(
          'devices.andromote.update.inProgress {"version":"1.3.0","step":"devices.andromote.update.states.requested"}'
        )
      ).toBeInTheDocument();
      expect(
        screen.queryByRole('button', {
          name: 'devices.andromote.update.button',
        })
      ).not.toBeInTheDocument();
      // No remote sessions while the agent restarts.
      expect(
        screen.getByRole('button', { name: 'devices.andromote.open' })
      ).toBeDisabled();
    });

    it('explains why the update cannot start', async () => {
      service.getAndromote.mockResolvedValue({
        ...updatable(),
        session: {
          id: 's1',
          status: 'active',
          user_id: 'u1',
          inserted_at: '2026-01-02T10:00:00Z',
        },
      });
      renderPanel();
      const button = await updateButton();
      expect(button).toBeDisabled();
      expect(button).toHaveAttribute(
        'title',
        'devices.andromote.update.blocked.sessionOpen'
      );
    });

    it('asks for a manual install on agents that cannot update themselves', async () => {
      service.getAndromote.mockResolvedValue(updatable({ capabilities: {} }));
      renderPanel();
      expect(
        await screen.findByText('devices.andromote.update.manual')
      ).toBeInTheDocument();
      expect(
        screen.queryByRole('button', {
          name: 'devices.andromote.update.button',
        })
      ).not.toBeInTheDocument();
    });

    it('shows up to date agents and recent results', async () => {
      service.getAndromote.mockResolvedValue(
        updatable({
          update: { current: '1.3.0', latest: '1.3.0', available: false },
        })
      );
      renderPanel();
      expect(
        await screen.findByText('devices.andromote.update.upToDate')
      ).toBeInTheDocument();
      cleanup();

      service.getAndromote.mockResolvedValue(
        updatable({
          app_update: {
            state: 'rolled_back',
            version: '1.3.0',
            from_version: '1.2.0',
            error: null,
            updated_at: new Date().toISOString(),
          },
        })
      );
      renderPanel();
      expect(
        await screen.findByText(
          'devices.andromote.update.rolledBack {"version":"1.3.0","from":"1.2.0","error":""}'
        )
      ).toBeInTheDocument();
      // A newer version can still be tried.
      expect(await updateButton()).toBeEnabled();
    });

    it('reports why a request was refused', async () => {
      service.getAndromote.mockResolvedValue(updatable());
      service.updateAndromote.mockRejectedValue(new Error('session_open'));
      renderPanel();
      fireEvent.click(await updateButton());
      await confirmUpdate();
      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(
          'devices.andromote.update.errors.session_open'
        )
      );
    });

    it('describes update events in the audit log', async () => {
      service.listAndromoteEvents.mockResolvedValue({
        data: [
          {
            id: 1,
            event_type: 'update_failed',
            inserted_at: '2026-01-02T10:00:00Z',
            metadata: {
              from: '1.2.0',
              to: '1.3.0',
              error: 'preflight: timed out',
            },
          },
        ],
        count: 1,
      });
      const { container } = renderPanel();
      await screen.findByTestId('andromote-status');
      const details = container.querySelector('details')!;
      details.open = true;
      fireEvent(details, new Event('toggle'));
      expect(
        await screen.findByText('devices.andromote.events.update_failed')
      ).toBeInTheDocument();
      expect(
        screen.getByText('1.2.0 → 1.3.0 · preflight: timed out')
      ).toBeInTheDocument();
    });
  });

  it('hides mutating actions without remote access', async () => {
    service.getAndromote.mockResolvedValue(
      statusWith(
        { status: 'pending' },
        { id: 's1', status: 'active', user_id: null, inserted_at: '' }
      )
    );
    renderPanel({ canRemoteAccess: false });
    expect(
      await screen.findByText('devices.andromote.noPermission')
    ).toBeInTheDocument();
    expect(screen.queryByText('devices.andromote.approve')).toBeNull();
    expect(screen.queryByText('devices.andromote.revoke')).toBeNull();
    expect(screen.queryByText('devices.andromote.endSession')).toBeNull();
    expect(
      screen.getByText('devices.andromote.open').closest('button')
    ).toBeDisabled();
    expect(screen.queryByTestId('andromote-connections')).toBeNull();
    expect(service.listAndromoteConnections).not.toHaveBeenCalled();
  });

  it('shows load errors and retries', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    service.getAndromote.mockRejectedValueOnce(new Error('down'));
    renderPanel();
    expect(
      await screen.findByText('devices.andromote.loadFailed')
    ).toBeInTheDocument();
    fireEvent.click(screen.getByText('devices.andromote.retry'));
    expect(await screen.findByTestId('andromote-status')).toBeInTheDocument();
  });

  it('loads recent activity when expanded', async () => {
    service.listAndromoteEvents.mockResolvedValueOnce({
      data: [
        {
          id: 1,
          event_type: 'file_upload',
          inserted_at: '2026-01-02T12:00:00Z',
          user_name: 'Ada',
          ip: '10.0.0.1',
          metadata: { path: '/sdcard/a.txt', size: 2048 },
        },
        {
          id: 2,
          event_type: 'file_rename',
          inserted_at: '2026-01-02T12:01:00Z',
          user_email: 'ada@example.com',
          metadata: { from: '/sdcard/a', to: '/sdcard/b' },
        },
        {
          id: 3,
          event_type: 'session_ended',
          inserted_at: '2026-01-02T12:02:00Z',
          metadata: { reason: 'stopped', duration_s: 300 },
        },
        {
          id: 4,
          event_type: 'brand_new',
          inserted_at: '2026-01-02T12:03:00Z',
          metadata: null,
        },
      ],
      count: 4,
    });
    renderPanel();
    await screen.findByTestId('andromote-status');
    const details = document.querySelector('details')!;
    details.open = true;
    fireEvent(details, new Event('toggle'));
    expect(
      await screen.findByText('devices.andromote.events.file_upload')
    ).toBeInTheDocument();
    expect(service.listAndromoteEvents).toHaveBeenCalledWith(
      '/api',
      'device-1',
      1,
      20
    );
    expect(screen.getByText('Ada · 10.0.0.1')).toBeInTheDocument();
    expect(screen.getByText('/sdcard/a.txt · 2 KB')).toBeInTheDocument();
    expect(screen.getByText('ada@example.com')).toBeInTheDocument();
    expect(
      screen.getByText(/\/sdcard\/a · devices.andromote.renamedTo/)
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /devices.andromote.reason.*devices.andromote.duration {"minutes":5}/
      )
    ).toBeInTheDocument();
    expect(
      screen.getByText('devices.andromote.events.other {"type":"brand_new"}')
    ).toBeInTheDocument();
  });

  it('shows failed and empty activity states', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    service.getAndromote.mockResolvedValue(statusWith({ status: 'pending' }));
    service.listAndromoteEvents.mockRejectedValueOnce(new Error('down'));
    renderPanel();
    await screen.findByTestId('andromote-status');
    const details = document.querySelector('details')!;
    details.open = true;
    fireEvent(details, new Event('toggle'));
    expect(
      await screen.findByText('devices.andromote.eventsFailed')
    ).toBeInTheDocument();

    // Actions reload the open activity list.
    fireEvent.click(screen.getByText('devices.andromote.approve'));
    expect(
      await screen.findByText('devices.andromote.noEvents')
    ).toBeInTheDocument();
  });

  it('polls the status while mounted', async () => {
    vi.useFakeTimers();
    const view = renderPanel();
    await vi.advanceTimersByTimeAsync(0);
    expect(service.getAndromote).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(ANDROMOTE_POLL_MS);
    expect(service.getAndromote).toHaveBeenCalledTimes(2);
    view.unmount();
    await vi.advanceTimersByTimeAsync(ANDROMOTE_POLL_MS * 2);
    expect(service.getAndromote).toHaveBeenCalledTimes(2);
  });

  it('applies pushed status from the joined device channel', async () => {
    const channel = createChannel();
    const other = createChannel('device_updates:other');
    const view = renderPanel({ socket: { channels: [other, channel] } });
    await screen.findByTestId('andromote-status');
    expect(channel.on).toHaveBeenCalledWith(
      'andromote:status',
      expect.any(Function)
    );
    expect(other.on).not.toHaveBeenCalled();

    channel.push('andromote:status', { bogus: true });
    channel.push('andromote:status', statusWith({ online: false }));
    expect(
      await screen.findByText('devices.andromote.status.offline')
    ).toBeInTheDocument();

    const details = document.querySelector('details')!;
    details.open = true;
    fireEvent(details, new Event('toggle'));
    await waitFor(() =>
      expect(service.listAndromoteEvents).toHaveBeenCalledTimes(1)
    );
    const connectionLoads = service.listAndromoteConnections.mock.calls.length;
    channel.push('andromote:status', statusWith());
    await waitFor(() =>
      expect(service.listAndromoteEvents).toHaveBeenCalledTimes(2)
    );
    expect(service.listAndromoteConnections.mock.calls.length).toBe(
      connectionLoads + 1
    );

    view.unmount();
    expect(channel.off).toHaveBeenCalledWith('andromote:status', 7);
  });
});

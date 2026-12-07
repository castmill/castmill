import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@solidjs/testing-library';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AndromoteShortcut } from './andromote-shortcut';
import { createAndromoteController } from './andromote-controller';
import { DevicesService } from '../services/devices.service';

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));

vi.mock('@castmill/ui-common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@castmill/ui-common')>()),
  useToast: () => toast,
}));

vi.mock('../services/devices.service', () => ({
  DevicesService: {
    getAndromote: vi.fn(),
    approveAndromote: vi.fn(),
    endAndromoteSession: vi.fn(),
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
  ...overrides,
});

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

describe('AndromoteShortcut', () => {
  let openWindow: ReturnType<typeof vi.fn>;
  let onManage: ReturnType<typeof vi.fn>;

  const renderShortcut = (
    options: { canRemoteAccess?: boolean; supported?: boolean } = {}
  ) =>
    render(() => {
      const controller = createAndromoteController({
        baseUrl: '/api',
        organizationId: 'org-1',
        deviceId: 'device-1',
        canRemoteAccess: options.canRemoteAccess ?? true,
        openWindow,
        t,
      });
      return (
        <AndromoteShortcut
          controller={controller}
          supported={options.supported ?? true}
          onManage={onManage}
          t={t}
        />
      );
    });

  beforeEach(() => {
    vi.clearAllMocks();
    openWindow = vi.fn();
    onManage = vi.fn();
    service.getAndromote.mockResolvedValue({
      installation: installation(),
      session: null,
    });
    service.approveAndromote.mockResolvedValue(undefined);
    service.endAndromoteSession.mockResolvedValue(undefined);
  });

  afterEach(cleanup);

  it('opens a session on online devices and links to the Remote tab', async () => {
    renderShortcut();
    expect(await screen.findByTestId('andromote-status')).toHaveTextContent(
      'devices.andromote.status.online'
    );
    fireEvent.click(
      screen.getByRole('button', { name: 'devices.andromote.open' })
    );
    expect(openWindow).toHaveBeenCalledWith(
      `${window.location.origin}/org/org-1/devices/device-1/andromote`
    );
    fireEvent.click(
      screen.getByRole('button', { name: 'devices.andromote.manage' })
    );
    expect(onManage).toHaveBeenCalledTimes(1);
  });

  it('disables Open while the device is offline', async () => {
    service.getAndromote.mockResolvedValue({
      installation: installation({ online: false }),
      session: null,
    });
    renderShortcut();
    expect(
      await screen.findByRole('button', { name: 'devices.andromote.open' })
    ).toBeDisabled();
  });

  it('approves pending installations', async () => {
    service.getAndromote.mockResolvedValue({
      installation: installation({ status: 'pending' }),
      session: null,
    });
    renderShortcut();
    fireEvent.click(
      await screen.findByRole('button', { name: 'devices.andromote.approve' })
    );
    await waitFor(() =>
      expect(service.approveAndromote).toHaveBeenCalledWith('/api', 'device-1')
    );
    expect(
      screen.queryByRole('button', { name: 'devices.andromote.open' })
    ).toBeNull();
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('devices.andromote.approved')
    );
  });

  it('shows and ends an active session', async () => {
    service.getAndromote.mockResolvedValue({
      installation: installation(),
      session: { id: 'session-1', status: 'active', user_name: 'Ada' },
    });
    renderShortcut();
    expect(
      await screen.findByText('devices.andromote.inUseBy {"user":"Ada"}')
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole('button', { name: 'devices.andromote.endSession' })
    );
    await waitFor(() =>
      expect(service.endAndromoteSession).toHaveBeenCalledWith(
        '/api',
        'device-1',
        'session-1'
      )
    );
  });

  it('only links to the Remote tab without remote access', async () => {
    service.getAndromote.mockResolvedValue({
      installation: installation({ status: 'pending' }),
      session: { id: 'session-1', status: 'active' },
    });
    renderShortcut({ canRemoteAccess: false });
    await screen.findByTestId('andromote-status');
    expect(
      screen.getAllByRole('button').map((button) => button.textContent)
    ).toEqual(['devices.andromote.manage']);
  });

  it('reports load failures', async () => {
    service.getAndromote.mockRejectedValue(new Error('down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    renderShortcut();
    expect(
      await screen.findByText('devices.andromote.loadFailed')
    ).toBeInTheDocument();
    expect(screen.queryByTestId('andromote-status')).toBeNull();
  });

  it('renders nothing on unsupported devices without an installation', async () => {
    service.getAndromote.mockResolvedValue({
      installation: null,
      session: null,
    });
    renderShortcut({ supported: false });
    await waitFor(() => expect(service.getAndromote).toHaveBeenCalled());
    await Promise.resolve();
    expect(screen.queryByText('devices.andromote.title')).toBeNull();
  });
});

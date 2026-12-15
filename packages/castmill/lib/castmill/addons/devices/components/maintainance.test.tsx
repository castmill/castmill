import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@solidjs/testing-library';
import { createSignal } from 'solid-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Maintainance } from './maintainance';
import { createAndromoteController } from './andromote-controller';
import { DevicesService } from '../services/devices.service';

vi.mock('@castmill/ui-common', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@castmill/ui-common')>();
  return {
    SectionCard: actual.SectionCard,
    ConfirmDialog: actual.ConfirmDialog,
    Notice: actual.Notice,
    formatBytes: actual.formatBytes,
    useToast: () => ({ error: vi.fn(), success: vi.fn() }),
  };
});

vi.mock('../services/devices.service', () => ({
  DevicesService: {
    sendCommand: vi.fn().mockResolvedValue(undefined),
    getPlayerUpdates: vi
      .fn()
      .mockResolvedValue({ configured: false, app: null, firmware: null }),
    updateDevice: vi.fn().mockResolvedValue(undefined),
    openRecoveryWindow: vi.fn(),
    closeRecoveryWindow: vi.fn().mockResolvedValue({ autorecover_until: null }),
    getAndromote: vi
      .fn()
      .mockResolvedValue({ installation: null, session: null }),
  },
}));

const t = (key: string, params?: Record<string, any>) =>
  (params?.version ? `${key} ${params.version}` : undefined) ||
  (params?.minutes !== undefined ? `${key} ${params.minutes}` : undefined) ||
  (params?.hours !== undefined ? `${key} ${params.hours}` : undefined) ||
  (
    {
      'devices.maintenance.run': 'Run',
      'devices.maintenance.edit': 'Edit',
      'devices.maintenance.enableForOneHour': 'Allow for 1 hour',
      'devices.maintenance.enableForOneDay': 'Allow for 24 hours',
      'devices.maintenance.disable': 'Close',
      'devices.maintenance.disabled': 'Not allowed',
      'devices.maintenance.recoverLostSettingsLabel': 'Allow recovery',
      'devices.maintenance.recoveryNotPermitted':
        'Only organization admins and device managers can allow recovery.',
      'devices.maintenance.refresh': 'Refresh',
      'devices.maintenance.clearCache': 'Clear cache',
      'devices.maintenance.restartApp': 'Restart app',
      'devices.maintenance.restartDevice': 'Restart device',
      'devices.maintenance.checkUpdates': 'Check updates',
      'devices.maintenance.updateFirmware': 'Update firmware',
      'devices.maintenance.actionNotSupported': 'Not supported.',
      'devices.maintenance.refreshDescription': 'Refresh description',
      'devices.maintenance.clearCacheDescription': 'Clear cache description',
      'devices.maintenance.restartAppDescription': 'Restart app description',
      'devices.maintenance.restartDeviceDescription':
        'Restart device description',
      'devices.maintenance.checkUpdatesDescription':
        'Check updates description',
      'devices.maintenance.updateFirmwareDescription':
        'Update firmware description',
    } as Record<string, string>
  )[key] ||
  key;

const renderMaintenance = (
  capabilities?: {
    restart?: boolean;
    reboot?: boolean;
    update?: boolean;
    updateFirmware?: boolean;
    remote_management?: boolean;
  },
  onManageRemote?: () => void
) =>
  render(() => {
    const andromote = createAndromoteController({
      baseUrl: '/api',
      organizationId: 'organization-1',
      deviceId: 'device-1',
      canRemoteAccess: true,
      t,
    });
    return (
      <Maintainance
        baseUrl="/api"
        organizationId="organization-1"
        device={
          {
            id: 'device-1',
            online: true,
            info: capabilities ? { capabilities } : undefined,
          } as any
        }
        andromote={andromote}
        onManageRemote={onManageRemote}
        t={t}
      />
    );
  });

describe('Maintainance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows a remote management shortcut after the action groups', async () => {
    const onManageRemote = vi.fn();
    renderMaintenance({ remote_management: true }, onManageRemote);
    expect(await screen.findByTestId('andromote-status')).toHaveTextContent(
      'devices.andromote.status.not_installed'
    );
    expect(screen.queryByText('devices.andromote.notInstalledHint')).toBeNull();
    const titles = screen
      .getAllByRole('heading', { level: 3 })
      .map((heading) => heading.textContent);
    expect(titles.indexOf('devices.andromote.title')).toBeGreaterThan(
      titles.indexOf('devices.maintenance.systemGroup')
    );
    fireEvent.click(
      screen.getByRole('button', { name: 'devices.andromote.manage' })
    );
    expect(onManageRemote).toHaveBeenCalledTimes(1);
    cleanup();

    renderMaintenance({ reboot: true });
    await waitFor(() =>
      expect(DevicesService.getAndromote).toHaveBeenCalledTimes(2)
    );
    await Promise.resolve();
    expect(screen.queryByText('devices.andromote.title')).toBeNull();
  });

  it('disables optional actions until the player reports support', () => {
    renderMaintenance();

    expect(screen.getByRole('button', { name: 'Run Refresh' })).toBeEnabled();
    expect(
      screen.getByRole('button', { name: 'Run Clear cache' })
    ).toBeEnabled();
    expect(
      screen.getByRole('button', { name: 'Run Restart app' })
    ).toBeDisabled();
    expect(
      screen.getByRole('button', { name: 'Run Restart device' })
    ).toBeDisabled();
    expect(
      screen.getByRole('button', { name: 'Run Check updates' })
    ).toBeDisabled();
    expect(
      screen.getByRole('button', { name: 'Run Update firmware' })
    ).toBeDisabled();
    expect(screen.getAllByText('Not supported.')).toHaveLength(4);
  });

  it('enables and sends each optional action the player supports', async () => {
    renderMaintenance({
      restart: true,
      reboot: true,
      update: true,
      updateFirmware: true,
    });

    const firmwareButton = screen.getByRole('button', {
      name: 'Run Update firmware',
    });
    expect(
      screen.getByRole('button', { name: 'Run Restart app' })
    ).toBeEnabled();
    expect(
      screen.getByRole('button', { name: 'Run Restart device' })
    ).toBeEnabled();
    expect(
      screen.getByRole('button', { name: 'Run Check updates' })
    ).toBeEnabled();
    expect(firmwareButton).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Run Restart app' }));
    await vi.waitFor(() => {
      expect(DevicesService.sendCommand).toHaveBeenCalledWith(
        '/api',
        'device-1',
        'restart_app'
      );
    });
    await vi.waitFor(() => {
      expect(
        screen.getByRole('button', { name: 'Run Restart device' })
      ).toBeEnabled();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Run Restart device' }));
    await vi.waitFor(() => {
      expect(DevicesService.sendCommand).toHaveBeenCalledWith(
        '/api',
        'device-1',
        'restart_device'
      );
    });
    await vi.waitFor(() => {
      expect(firmwareButton).toBeEnabled();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Run Check updates' }));
    await vi.waitFor(() => {
      expect(DevicesService.sendCommand).toHaveBeenCalledWith(
        '/api',
        'device-1',
        'update_app'
      );
    });
    await vi.waitFor(() => {
      expect(firmwareButton).toBeEnabled();
    });

    fireEvent.click(firmwareButton);
    await vi.waitFor(() => {
      expect(DevicesService.sendCommand).toHaveBeenCalledWith(
        '/api',
        'device-1',
        'update_firmware'
      );
    });
  });

  it('shows whether newer app and firmware versions are available', async () => {
    vi.mocked(DevicesService.getPlayerUpdates).mockResolvedValueOnce({
      configured: true,
      app: { current: '1.2.0', latest: '1.3.0', available: true },
      firmware: { current: '03.30.85', latest: '03.30.85', available: false },
    });
    renderMaintenance({ update: true, updateFirmware: true });

    const app = await screen.findByTestId(
      'maintenance-device-1-update_app-update'
    );
    expect(app.textContent).toBe('devices.maintenance.updateAvailable 1.3.0');
    expect(app.classList.contains('available')).toBe(true);
    expect(
      screen.getByTestId('maintenance-device-1-update_firmware-update')
        .textContent
    ).toBe('devices.maintenance.upToDate 03.30.85');
    expect(DevicesService.getPlayerUpdates).toHaveBeenCalledWith(
      '/api',
      'device-1'
    );
  });

  it('does not look for updates the player cannot install', () => {
    renderMaintenance({ restart: true });

    expect(DevicesService.getPlayerUpdates).not.toHaveBeenCalled();
  });

  it('keeps supported actions disabled while the device is offline', () => {
    render(() => (
      <Maintainance
        baseUrl="/api"
        organizationId="organization-1"
        device={
          {
            id: 'device-1',
            online: false,
            info: { capabilities: { update: true, updateFirmware: true } },
          } as any
        }
        t={t}
      />
    ));

    expect(
      screen.getByRole('button', { name: 'Run Update firmware' })
    ).toBeDisabled();
    expect(
      screen.getByRole('button', { name: 'Run Check updates' })
    ).toBeDisabled();
  });

  const renderRecovery = (
    device: Record<string, unknown> = {},
    canRecover = true,
    onDeviceUpdated = vi.fn()
  ) =>
    render(() => (
      <Maintainance
        baseUrl="/api"
        organizationId="organization-1"
        device={{ id: 'device-1', online: true, ...device } as any}
        onDeviceUpdated={onDeviceUpdated}
        canRecover={canRecover}
        t={t}
      />
    ));

  const inMinutes = (minutes: number) =>
    new Date(Date.now() + minutes * 60 * 1000 - 1000).toISOString();

  it('offers recovery for 1 or 24 hours, never forever', async () => {
    const onDeviceUpdated = vi.fn();
    const until = inMinutes(60);
    vi.mocked(DevicesService.openRecoveryWindow).mockResolvedValue({
      autorecover_until: until,
    });
    renderRecovery({}, true, onDeviceUpdated);

    expect(screen.queryByText(/forever/i)).not.toBeInTheDocument();
    expect(screen.getByText('Not allowed')).toBeInTheDocument();
    // Nothing to close.
    expect(screen.getByRole('button', { name: 'Close' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Allow for 1 hour' }));
    await vi.waitFor(() =>
      expect(onDeviceUpdated).toHaveBeenCalledWith({ autorecover_until: until })
    );
    expect(DevicesService.openRecoveryWindow).toHaveBeenCalledWith(
      '/api',
      'device-1',
      60
    );
    expect(DevicesService.updateDevice).not.toHaveBeenCalled();
    expect(
      screen.getByText('devices.maintenance.enabledMinutesRemaining 60')
    ).toBeInTheDocument();

    vi.mocked(DevicesService.openRecoveryWindow).mockResolvedValue({
      autorecover_until: inMinutes(24 * 60),
    });
    fireEvent.click(screen.getByRole('button', { name: 'Allow for 24 hours' }));
    await vi.waitFor(() =>
      expect(
        screen.getByText('devices.maintenance.enabledHoursRemaining 24')
      ).toBeInTheDocument()
    );
    expect(DevicesService.openRecoveryWindow).toHaveBeenLastCalledWith(
      '/api',
      'device-1',
      1440
    );
  });

  it('closes an open recovery window', async () => {
    const onDeviceUpdated = vi.fn();
    renderRecovery(
      { autorecover_until: inMinutes(300) },
      true,
      onDeviceUpdated
    );

    expect(
      screen.getByText('devices.maintenance.enabledHoursRemaining 5')
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await vi.waitFor(() =>
      expect(onDeviceUpdated).toHaveBeenCalledWith({ autorecover_until: null })
    );
    expect(DevicesService.closeRecoveryWindow).toHaveBeenCalledWith(
      '/api',
      'device-1'
    );
    expect(screen.getByText('Not allowed')).toBeInTheDocument();
  });

  it('shows minutes during the last two hours', () => {
    renderRecovery({ autorecover_until: inMinutes(119) });
    expect(
      screen.getByText('devices.maintenance.enabledMinutesRemaining 119')
    ).toBeInTheDocument();
  });

  it('shows the window as closed once it ended, without a reload', () => {
    vi.useFakeTimers();
    try {
      renderRecovery({ autorecover_until: inMinutes(1) });
      expect(
        screen.getByText('devices.maintenance.enabledMinutesRemaining 1')
      ).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Close' })).toBeEnabled();

      vi.advanceTimersByTime(90 * 1000);

      expect(screen.getByText('Not allowed')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Close' })).toBeDisabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows the window as closed when the server closes it', () => {
    const [device, setDevice] = createSignal<Record<string, unknown>>({
      id: 'device-1',
      online: true,
      autorecover_until: inMinutes(60),
    });
    render(() => (
      <Maintainance
        baseUrl="/api"
        organizationId="organization-1"
        device={device() as any}
        canRecover
        t={t}
      />
    ));
    expect(
      screen.getByText('devices.maintenance.enabledMinutesRemaining 60')
    ).toBeInTheDocument();

    // A device:status update after a recovery or the sweep.
    setDevice({ ...device(), autorecover_until: null });
    expect(screen.getByText('Not allowed')).toBeInTheDocument();
  });

  it('only admins and device managers may allow recovery', () => {
    renderRecovery({ autorecover_until: inMinutes(30) }, false);

    for (const name of ['Allow for 1 hour', 'Allow for 24 hours', 'Close']) {
      expect(screen.getByRole('button', { name })).toBeDisabled();
    }
    expect(
      screen.getByText(
        'Only organization admins and device managers can allow recovery.'
      )
    ).toBeInTheDocument();
  });
});

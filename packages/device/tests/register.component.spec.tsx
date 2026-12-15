import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSignal } from 'solid-js';
import { EventEmitter } from 'eventemitter3';
import { cleanup, render, screen, waitFor } from '@solidjs/testing-library';
import * as QRCode from 'qrcode';
import { Device, remoteOrigin } from '../src/classes';
import { RegisterComponent } from '../src/components/register.component';
import { DeviceComponent } from '../src/components/device.component';
import { Status } from '../src/classes/device';
import { withDefaultServer } from '../src/classes/servers';

vi.mock('qrcode', () => ({
  toDataURL: vi.fn().mockResolvedValue('data:image/png;base64,test'),
}));

const deviceWithDashboard = (url: string | undefined) =>
  ({ getRegistrationDashboardUrl: () => url }) as unknown as Device;

describe('registration QR code', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('VITE_DASHBOARD_URL', '');
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
  });

  it('links to the current dashboard with the registration code', async () => {
    const { getByAltText } = render(() => (
      <RegisterComponent
        device={deviceWithDashboard('http://localhost:3000')}
        pincode="XUFUG53BKL"
      />
    ));

    await waitFor(() => {
      expect(QRCode.toDataURL).toHaveBeenCalledWith(
        'http://localhost:3000/?registrationCode=XUFUG53BKL',
        expect.any(Object)
      );
      expect(
        getByAltText('QR Code for device registration').getAttribute('src')
      ).toBe('data:image/png;base64,test');
    });
  });

  it.each(['https://signage.example.com', 'https://signage.example.com/'])(
    'supports a configured dashboard URL: %s',
    async (url) => {
      render(() => (
        <RegisterComponent
          device={deviceWithDashboard(url)}
          pincode="code&other=value"
        />
      ));

      await waitFor(() =>
        expect(QRCode.toDataURL).toHaveBeenCalledWith(
          'https://signage.example.com/?registrationCode=code%26other%3Dvalue',
          expect.any(Object)
        )
      );
    }
  );

  it('shows only the pincode when the dashboard is unknown', async () => {
    render(() => (
      <RegisterComponent device={deviceWithDashboard(undefined)} pincode="X" />
    ));

    await waitFor(() =>
      expect(
        screen.getByText(
          'Enter this code on the Castmill dashboard to register your device.'
        )
      ).toBeTruthy()
    );
    expect(QRCode.toDataURL).not.toHaveBeenCalled();
    expect(screen.queryByText('Scan to Register')).toBeNull();
  });
});

describe('renewed registration pincode', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => cleanup());

  it('shows the new pincode and links the QR code to it', async () => {
    const [pincode, setPincode] = createSignal('OLDCODE111');
    render(() => (
      <RegisterComponent
        device={deviceWithDashboard('https://app.example.com')}
        pincode={pincode()}
      />
    ));
    await waitFor(() =>
      expect(QRCode.toDataURL).toHaveBeenLastCalledWith(
        'https://app.example.com/?registrationCode=OLDCODE111',
        expect.any(Object)
      )
    );

    setPincode('NEWCODE222');

    expect(screen.getByText('NEWCODE222')).toBeTruthy();
    await waitFor(() =>
      expect(QRCode.toDataURL).toHaveBeenLastCalledWith(
        'https://app.example.com/?registrationCode=NEWCODE222',
        expect.any(Object)
      )
    );
  });

  it('never shows the QR code of the previous pincode', async () => {
    const [pincode, setPincode] = createSignal('OLDCODE111');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(() => (
      <RegisterComponent
        device={deviceWithDashboard('https://app.example.com')}
        pincode={pincode()}
      />
    ));
    await waitFor(() =>
      expect(
        screen.queryByAltText('QR Code for device registration')
      ).toBeTruthy()
    );

    vi.mocked(QRCode.toDataURL).mockRejectedValueOnce(new Error('failed'));
    setPincode('NEWCODE222');

    expect(screen.queryByAltText('QR Code for device registration')).toBeNull();
    await waitFor(() => expect(console.error).toHaveBeenCalled());
    expect(screen.queryByAltText('QR Code for device registration')).toBeNull();
  });

  it('draws the QR code again only when its size changes', async () => {
    render(() => (
      <RegisterComponent
        device={deviceWithDashboard('https://app.example.com')}
        pincode="XUFUG53BKL"
      />
    ));
    await waitFor(() => expect(QRCode.toDataURL).toHaveBeenCalledOnce());
    const width = window.innerWidth;

    try {
      window.innerWidth = width >= 768 ? width + 1 : 1024;
      window.dispatchEvent(new Event('resize'));
      window.innerWidth = width >= 768 ? width + 2 : 1025;
      window.dispatchEvent(new Event('resize'));
      const calls = width >= 768 ? 1 : 2;
      await waitFor(() =>
        expect(QRCode.toDataURL).toHaveBeenCalledTimes(calls)
      );

      window.innerWidth = 400;
      window.dispatchEvent(new Event('resize'));
      await waitFor(() =>
        expect(QRCode.toDataURL).toHaveBeenLastCalledWith(
          expect.any(String),
          expect.objectContaining({ width: 150 })
        )
      );
      expect(QRCode.toDataURL).toHaveBeenCalledTimes(calls + 1);
    } finally {
      window.innerWidth = width;
    }
  });

  it('shows the pincode the device renewed', async () => {
    const device = Object.assign(new EventEmitter(), {
      loginOrRegister: vi.fn().mockResolvedValue({
        status: Status.Registering,
        pincode: 'OLDCODE111',
      }),
      getRegistrationDashboardUrl: () => undefined,
    });
    render(() => <DeviceComponent device={device as any} />);
    expect(await screen.findByText('OLDCODE111')).toBeTruthy();

    device.emit('pincode', 'NEWCODE222');

    expect(await screen.findByText('NEWCODE222')).toBeTruthy();
    expect(screen.queryByText('OLDCODE111')).toBeNull();
  });
});

describe('Device.getRegistrationDashboardUrl', () => {
  const create = (
    baseUrl: string,
    servers?: { name: string; url: string; dashboardUrl?: string }[]
  ) => {
    const device = new Device({} as any, {} as any, { servers } as any);
    (device as any).baseUrl = baseUrl;
    return device;
  };

  afterEach(() => vi.unstubAllEnvs());

  it('uses the configured dashboard for the default server', () => {
    vi.stubEnv('VITE_DASHBOARD_URL', 'https://app.example.com');
    // Tests build no servers: the default is the local one.
    expect(create('http://localhost:4000').getRegistrationDashboardUrl()).toBe(
      'https://app.example.com'
    );
  });

  it('uses the dashboard of a listed server', () => {
    const device = create('https://castmill.dev/', [
      { name: 'Production', url: 'https://castmill.net' },
      {
        name: 'Development',
        url: 'https://castmill.dev',
        dashboardUrl: 'https://app.castmill.dev',
      },
    ]);
    expect(device.getRegistrationDashboardUrl()).toBe(
      'https://app.castmill.dev'
    );
  });

  it('knows no dashboard for other servers', () => {
    expect(
      create('https://castmill.dev').getRegistrationDashboardUrl()
    ).toBeUndefined();
    expect(
      create('http://192.168.1.10:4000').getRegistrationDashboardUrl()
    ).toBeUndefined();
  });

  it('does not use the build dashboard for a runtime default server', () => {
    vi.stubEnv('VITE_DASHBOARD_URL', 'https://app.example.com');
    const servers = [{ name: 'Default', url: 'https://hosted.example.com' }];
    expect(
      create(
        'https://hosted.example.com',
        servers
      ).getRegistrationDashboardUrl()
    ).toBeUndefined();
    expect(
      create('https://hosted.example.com', [
        { ...servers[0], dashboardUrl: 'https://app.hosted.example.com' },
      ]).getRegistrationDashboardUrl()
    ).toBe('https://app.hosted.example.com');
  });

  it('uses no build dashboard for a fixed server the player listed', () => {
    vi.stubEnv('VITE_DASHBOARD_URL', 'https://app.example.com');
    const servers = [{ name: 'Default', url: 'https://hosted.example.com' }];
    const device = create('https://hosted.example.com', servers);
    (device as any).fixedServer = true;
    expect(device.getRegistrationDashboardUrl()).toBeUndefined();

    const configured = create('https://hosted.example.com', [
      { ...servers[0], dashboardUrl: 'https://app.hosted.example.com' },
    ]);
    (configured as any).fixedServer = true;
    expect(configured.getRegistrationDashboardUrl()).toBe(
      'https://app.hosted.example.com'
    );

    // The legacy adapter lists no servers: its build dashboard applies.
    const legacy = create('https://hosted.example.com');
    (legacy as any).fixedServer = true;
    expect(legacy.getRegistrationDashboardUrl()).toBe(
      'https://app.example.com'
    );
  });

  it('uses the dashboard the server gives its hosted player', async () => {
    // As packages/castmill/assets/js/device.js does with data-dashboard-url.
    const hosted = (dashboardUrl?: string) => {
      const device = new Device(
        {
          getSetting: vi.fn().mockResolvedValue(undefined),
          setSetting: vi.fn().mockResolvedValue(undefined),
          removeCredentials: vi.fn().mockResolvedValue(undefined),
        } as any,
        {} as any,
        {
          servers: withDefaultServer(
            [],
            'https://hosted.example.com',
            dashboardUrl
          ),
        } as any
      );
      (device as any).orientationManager = { restore: vi.fn() };
      return device;
    };

    const configured = hosted('https://app.hosted.example.com');
    await configured.init('https://hosted.example.com');
    expect(configured.getRegistrationDashboardUrl()).toBe(
      'https://app.hosted.example.com'
    );

    const unconfigured = hosted();
    await unconfigured.init('https://hosted.example.com');
    expect(unconfigured.getRegistrationDashboardUrl()).toBeUndefined();
  });

  it('uses no player origin on the device itself for a fixed server', () => {
    vi.stubEnv('VITE_DASHBOARD_URL', '');
    const device = create('');
    (device as any).fixedServer = true;
    (device as any).baseUrl = 'https://signage.example.com';
    // The test page is served from localhost, like the Android player.
    expect(window.location.hostname).toBe('localhost');
    expect(device.getRegistrationDashboardUrl()).toBeUndefined();
  });
});

describe('remoteOrigin', () => {
  it.each([
    ['https://signage.example.com', 'https://signage.example.com'],
    ['http://192.168.1.10:4000', 'http://192.168.1.10:4000'],
    ['https://localhost', undefined],
    ['http://localhost:3000', undefined],
    ['http://127.0.0.1:4000', undefined],
    ['http://[::1]:4000', undefined],
    ['null', undefined],
    ['file://', undefined],
  ])('%s -> %s', (origin, expected) => {
    expect(remoteOrigin(origin)).toBe(expected);
  });
});

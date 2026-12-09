import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@solidjs/testing-library';
import * as QRCode from 'qrcode';
import { Device, remoteOrigin } from '../src/classes';
import { RegisterComponent } from '../src/components/register.component';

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

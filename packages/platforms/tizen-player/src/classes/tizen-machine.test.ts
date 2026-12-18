import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256 } from 'js-sha256';
import { version } from '../../package.json';
import {
  normalizeMac,
  TELEMETRY_BUDGET_MS,
  TizenMachine,
} from './tizen-machine';
import { FakeTizen } from '../test-utils/fake-tizen';

const servers = [
  {
    name: 'Production',
    url: 'https://castmill.example',
    default: true,
    updateUrl: 'https://update.castmill.example',
  },
  { name: 'Development', url: 'https://castmill.test' },
];
const appTarget = {
  version: '1.3.0',
  url: 'https://update.castmill.example/tizen/app/1.3.0/sssp_config.xml',
};
const TIZEN_UA =
  'Mozilla/5.0 (SMART-TV; LINUX; Tizen 4.0) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 TV Safari/537.36 Chrome/56.0.2924.0';

const succeed = (...args: unknown[]) =>
  (args.find((arg) => typeof arg === 'function') as (v?: unknown) => void)();

describe('TizenMachine', () => {
  let machine: TizenMachine;
  let control: Record<string, ReturnType<typeof vi.fn>>;
  let product: Record<string, ReturnType<typeof vi.fn>>;
  let net: Record<string, ReturnType<typeof vi.fn>>;
  let fake: FakeTizen;

  beforeEach(() => {
    localStorage.clear();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    control = {
      getMACAddress: vi.fn(() => 'A0-B1-C2-D3-E4-F5'),
      getFirmwareVersion: vi.fn(() => 'T-KTSU2AKUC-1210.4'),
      getCurrentTemperature: vi.fn(() => '41'),
      getSystemUpTime: vi.fn(() => 3600),
      rebootDevice: vi.fn(succeed),
      setPowerOff: vi.fn(succeed),
      setURLLauncherAddress: vi.fn((_address: string, ok: () => void) => ok()),
    };
    product = {
      getRealModel: vi.fn(() => 'OM55N-S'),
      getModel: vi.fn(() => '18_KANTM2_SBB'),
      getFirmware: vi.fn(() => 'T-KTM2'),
    };
    net = {
      getActiveConnectionType: vi.fn(() => 3),
      getIp: vi.fn(() => '10.0.0.5'),
      getMac: vi.fn(() => 'ff:ee:dd:cc:bb:aa'),
      getWiFiSsid: vi.fn(() => 'Signage'),
      getWiFiSignalStrengthLevel: vi.fn(() => 4),
    };
    fake = new FakeTizen();
    vi.stubGlobal('b2bapis', { b2bcontrol: control });
    vi.stubGlobal('webapis', { productinfo: product, network: net });
    vi.stubGlobal('tizen', fake.api());
    machine = new TizenMachine(servers);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('normalizes MAC addresses', () => {
    expect(normalizeMac('A0-B1-C2-D3-E4-F5')).toBe('a0:b1:c2:d3:e4:f5');
    expect(normalizeMac('a0b1c2d3e4f5')).toBe('a0:b1:c2:d3:e4:f5');
    expect(normalizeMac('00:00:00:00:00:00')).toBeUndefined();
    expect(normalizeMac('a0:b1')).toBeUndefined();
    expect(normalizeMac(undefined)).toBeUndefined();
  });

  it('derives the GUID from the wired MAC address', async () => {
    expect(await machine.getMachineGUID()).toBe(sha256('a0:b1:c2:d3:e4:f5'));
  });

  it('falls back to the network MAC address', async () => {
    control.getMACAddress.mockImplementation(() => {
      throw new Error('denied');
    });
    expect(await machine.getMachineGUID()).toBe(sha256('ff:ee:dd:cc:bb:aa'));
  });

  it('fails without a MAC address', async () => {
    vi.stubGlobal('b2bapis', undefined);
    vi.stubGlobal('webapis', undefined);
    await expect(machine.getMachineGUID()).rejects.toThrow(
      'No mac address found'
    );
  });

  it('stores settings and credentials in localStorage', async () => {
    await machine.setSetting('BASE_URL', 'https://castmill.example');
    expect(await machine.getSetting('BASE_URL')).toBe(
      'https://castmill.example'
    );
    expect(localStorage.getItem('castmill-tizen-BASE_URL')).toBe(
      'https://castmill.example'
    );
    expect(await machine.getCredentials()).toBeNull();
    await machine.storeCredentials('{"token":"x"}');
    expect(await machine.getCredentials()).toBe('{"token":"x"}');
    await machine.removeCredentials();
    expect(await machine.getCredentials()).toBeNull();
  });

  it('reports no location for registration', async () => {
    await expect(machine.getLocation()).resolves.toBeUndefined();
  });

  it('reports the timezone and decoder budget', async () => {
    expect(typeof (await machine.getTimezone())).toBe('string');
    vi.spyOn(Intl, 'DateTimeFormat').mockReturnValue({
      resolvedOptions: () => ({ timeZone: '' }),
    } as Intl.DateTimeFormat);
    expect(await machine.getTimezone()).toBe('UTC');
    expect(await machine.getHardwareCapabilities()).toMatchObject({
      max_videos: 2,
    });
  });

  it('reports device info from the Samsung APIs', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(TIZEN_UA);
    expect(await machine.getDeviceInfo()).toMatchObject({
      appType: 'Samsung Tizen',
      appVersion: version,
      os: 'Samsung Tizen 4.0',
      hardware: 'OM55N-S',
      environmentVersion: 'T-KTSU2AKUC-1210.4',
      chromiumVersion: '56.0.2924.0',
      userAgent: TIZEN_UA,
    });
  });

  it('falls back when device info is unavailable', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0');
    product.getRealModel.mockReturnValue('');
    control.getFirmwareVersion.mockReturnValue('');
    expect(await machine.getDeviceInfo()).toMatchObject({
      os: 'Samsung Tizen',
      hardware: '18_KANTM2_SBB',
      environmentVersion: 'T-KTM2',
      chromiumVersion: undefined,
    });
    vi.stubGlobal('b2bapis', undefined);
    vi.stubGlobal('webapis', undefined);
    expect(await machine.getDeviceInfo()).toMatchObject({
      hardware: 'Samsung Tizen',
      environmentVersion: '',
    });
  });

  it('reloads the page on restart', async () => {
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    await machine.restart();
    expect(reload).toHaveBeenCalled();
  });

  it('reboots and powers off the display', async () => {
    await machine.reboot();
    expect(control.rebootDevice).toHaveBeenCalled();
    await machine.shutdown();
    expect(control.setPowerOff).toHaveBeenCalled();
  });

  it('rejects power actions the display does not support or fails', async () => {
    control.rebootDevice.mockImplementation((_ok, fail) =>
      fail({ message: 'not allowed' })
    );
    await expect(machine.reboot()).rejects.toThrow(
      'rebootDevice failed: not allowed'
    );
    vi.stubGlobal('b2bapis', { b2bcontrol: {} });
    await expect(machine.reboot()).rejects.toThrow(
      'Reboot is not supported by this display'
    );
    await expect(machine.shutdown()).rejects.toThrow(
      'Shutdown is not supported by this display'
    );
  });

  describe('update', () => {
    it('points the URL Launcher at the version folder and reboots', async () => {
      await machine.update(appTarget);
      expect(control.setURLLauncherAddress).toHaveBeenCalledWith(
        'https://update.castmill.example/tizen/app/1.3.0/',
        expect.any(Function),
        expect.any(Function)
      );
      expect(control.rebootDevice).toHaveBeenCalled();
    });

    it.each([
      [undefined, /No update is available/],
      [
        {
          version: '1',
          url: 'https://evil.example/tizen/app/1/sssp_config.xml',
        },
        /not on the update server/,
      ],
      [
        {
          version: '1',
          url: 'https://update.castmill.example/webos/app/1/player.ipk',
        },
        /not an SSSP package/,
      ],
    ])('refuses to update to %o', async (target, error) => {
      await expect(machine.update(target)).rejects.toThrow(error);
      expect(control.setURLLauncherAddress).not.toHaveBeenCalled();
    });

    it('does not update from a server without an update host', async () => {
      await machine.setSetting('BASE_URL', 'https://castmill.test');
      await expect(machine.update(appTarget)).rejects.toThrow(
        /No update server/
      );
    });

    it('requires the URL Launcher API', async () => {
      vi.stubGlobal('b2bapis', { b2bcontrol: { rebootDevice: vi.fn() } });
      await expect(machine.update(appTarget)).rejects.toThrow(
        'App updates are not supported by this display'
      );
    });

    it('does not reboot when the URL Launcher address is refused', async () => {
      control.setURLLauncherAddress.mockImplementation((_address, _ok, fail) =>
        fail({ name: 'SecurityError' })
      );
      await expect(machine.update(appTarget)).rejects.toThrow(
        'setURLLauncherAddress failed: SecurityError'
      );
      expect(control.rebootDevice).not.toHaveBeenCalled();
    });
  });

  describe('telemetry', () => {
    it('collects Ethernet telemetry', async () => {
      expect(await machine.getTelemetry()).toEqual({
        temperatures: [{ label: 'Panel', celsius: 41 }],
        uptimeSeconds: 3600,
        memory: { totalBytes: 4000, usedBytes: 2500 },
        network: { type: 'ethernet', ipAddress: '10.0.0.5' },
        storage: { totalBytes: 8000, usedBytes: 2000 },
        cpuUsagePercent: 25,
      });
    });

    it('collects Wi-Fi telemetry', async () => {
      net.getActiveConnectionType.mockReturnValue(1);
      expect((await machine.getTelemetry()).network).toEqual({
        type: 'wifi',
        ipAddress: '10.0.0.5',
        ssid: 'Signage',
        wifiSignalStrengthPercent: 80,
      });
      net.getWiFiSsid.mockReturnValue('');
      net.getWiFiSignalStrengthLevel.mockReturnValue(Number.NaN);
      net.getIp.mockReturnValue('');
      expect((await machine.getTelemetry()).network).toEqual({
        type: 'wifi',
        ipAddress: undefined,
      });
    });

    it('omits unavailable sections', async () => {
      net.getActiveConnectionType.mockReturnValue(0);
      control.getCurrentTemperature.mockReturnValue('n/a');
      control.getSystemUpTime.mockReturnValue(-1);
      fake.storage = { units: [{ type: 'INTERNAL', capacity: 0 }] };
      fake.cpu = {};
      expect(await machine.getTelemetry()).toEqual({
        memory: { totalBytes: 4000, usedBytes: 2500 },
      });
      fake.storage = {};
      vi.stubGlobal('tizen', { systeminfo: { getPropertyValue: vi.fn() } });
      vi.useFakeTimers();
      const telemetry = machine.getTelemetry();
      await vi.advanceTimersByTimeAsync(TELEMETRY_BUDGET_MS);
      expect(await telemetry).toEqual({});
    });

    it('uses the first storage unit and logs failures', async () => {
      fake.storage = { units: [{ capacity: 100, availableCapacity: 40 }] };
      expect((await machine.getTelemetry()).storage).toEqual({
        totalBytes: 100,
        usedBytes: 60,
      });
      fake.failures.systeminfo = { name: 'NotSupportedError' };
      const telemetry = await machine.getTelemetry();
      expect(telemetry.storage).toBeUndefined();
      expect(telemetry.cpuUsagePercent).toBeUndefined();
      expect(console.error).toHaveBeenCalledWith(
        'Error getting storage info:',
        expect.any(Error)
      );
      expect(console.error).toHaveBeenCalledWith(
        'Error getting CPU load:',
        expect.any(Error)
      );
    });

    it('works without system info', async () => {
      vi.stubGlobal('tizen', undefined);
      const telemetry = await machine.getTelemetry();
      expect(telemetry.memory).toBeUndefined();
      expect(telemetry.storage).toBeUndefined();
    });
  });
});

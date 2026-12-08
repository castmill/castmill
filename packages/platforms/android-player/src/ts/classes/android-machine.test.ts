import { vi, describe, it, beforeEach, afterEach, expect } from 'vitest';
import { AndroidMachine, getWebglRenderer } from './android-machine';
import { Device } from '@capacitor/device';
import { App } from '@capacitor/app';
import { Preferences } from '@capacitor/preferences';
import { Castmill } from '../../plugins/castmill';

vi.mock('@capacitor/device', () => ({
  Device: {
    getId: vi.fn(),
    getInfo: vi.fn(),
    getBatteryInfo: vi.fn(),
  },
}));

vi.mock('@capacitor/app', () => ({
  App: {
    getInfo: vi.fn(),
  },
}));

vi.mock('@capacitor/preferences', () => ({
  Preferences: {
    set: vi.fn(),
    get: vi.fn(),
    remove: vi.fn(),
  },
}));

vi.mock('../../plugins/castmill', () => ({
  Castmill: {
    restart: vi.fn(),
    quit: vi.fn(),
    reboot: vi.fn(),
    shutdown: vi.fn(),
    getPrivileges: vi.fn(),
    installUpdate: vi.fn(),
    clearCache: vi.fn(),
    getTelemetry: vi.fn(),
    getHardwareInfo: vi.fn(),
    getHardwareCapabilities: vi.fn(),
  },
}));

describe('AndroidMachine', () => {
  let machine: AndroidMachine;

  beforeEach(() => {
    machine = new AndroidMachine();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it('supports remote management (Andromote)', () => {
    expect(machine.supportsRemoteManagement()).toBe(true);
  });

  it('should return machine GUID', async () => {
    const mockDeviceId = { identifier: '1234-5678-9012' };
    vi.mocked(Device.getId).mockResolvedValue(mockDeviceId);

    const guid = await machine.getMachineGUID();
    expect(guid).toBe('1234-5678-9012');
    expect(Device.getId).toHaveBeenCalled();
  });

  it('stores settings in the preferences', async () => {
    vi.mocked(Preferences.get).mockResolvedValue({ value: 'v' });

    await machine.setSetting('k' as never, 'v');

    expect(Preferences.set).toHaveBeenCalledWith({ key: 'k', value: 'v' });
    expect(await machine.getSetting('k' as never)).toBe('v');
  });

  it('should store credentials', async () => {
    const credentials = 'test-credentials';
    await machine.storeCredentials(credentials);

    expect(Preferences.set).toHaveBeenCalledWith({
      key: 'credentials',
      value: credentials,
    });
  });

  it('should retrieve stored credentials', async () => {
    const mockCredentials = { value: 'test-credentials' };
    vi.mocked(Preferences.get).mockResolvedValue(mockCredentials);

    const credentials = await machine.getCredentials();
    expect(credentials).toBe('test-credentials');
    expect(Preferences.get).toHaveBeenCalledWith({ key: 'credentials' });
  });

  it('should return null when credentials are not found', async () => {
    vi.mocked(Preferences.get).mockResolvedValue({ value: null });

    const credentials = await machine.getCredentials();
    expect(credentials).toBeNull();
  });

  it('should remove credentials', async () => {
    await machine.removeCredentials();
    expect(Preferences.remove).toHaveBeenCalledWith({ key: 'credentials' });
  });

  it('should return location when available', async () => {
    const mockLocation = {
      coords: { latitude: 51.509865, longitude: -0.118092 },
      timestamp: Date.now(),
      accuracy: 0,
      altitude: null,
      altitudeAccuracy: null,
      heading: null,
      speed: null,
    };

    vi.stubGlobal('navigator', {
      geolocation: {
        getCurrentPosition: vi.fn((success) => success(mockLocation)),
      },
    });

    const location = await machine.getLocation();
    expect(location).toEqual({
      latitude: 51.509865,
      longitude: -0.118092,
    });
  });

  it('should return undefined when location is unavailable', async () => {
    vi.stubGlobal('navigator', {
      geolocation: {
        getCurrentPosition: vi.fn((success, error) =>
          error(new Error('Location error'))
        ),
      },
    });

    const location = await machine.getLocation();
    expect(location).toBeUndefined();
  });

  it('stops waiting when geolocation never responds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const getCurrentPosition = vi.fn();
    vi.stubGlobal('navigator', { geolocation: { getCurrentPosition } });

    const location = machine.getLocation();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(5000);

    await expect(location).resolves.toBeUndefined();
    expect(getCurrentPosition.mock.calls[0][2]).toEqual({ timeout: 5000 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('should return the current timezone', async () => {
    const timezone = await machine.getTimezone();
    expect(timezone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });

  const deviceInfo = {
    platform: 'android' as const,
    operatingSystem: 'android' as const,
    model: 'Pixel',
    osVersion: '12',
    webViewVersion: '88.0',
    manufacturer: 'Google',
    isVirtual: false,
  };

  it('should return device information', async () => {
    vi.mocked(Device.getInfo).mockResolvedValue(deviceInfo);
    vi.mocked(App.getInfo).mockResolvedValue({
      version: '1.0.0',
      name: 'Test App',
      id: 'com.test.app',
      build: '1',
    });
    vi.mocked(Castmill.getHardwareInfo).mockResolvedValue({});

    const info = await machine.getDeviceInfo();
    expect(info).toEqual({
      appType: 'android',
      appVersion: '1.0.0',
      os: 'android',
      hardware: 'Pixel',
      environmentVersion: '12',
      chromiumVersion: '88.0',
      userAgent: navigator.userAgent,
    });
  });

  it('adds the native hardware details', async () => {
    vi.mocked(Device.getInfo).mockResolvedValue(deviceInfo);
    vi.mocked(App.getInfo).mockResolvedValue({
      version: '1.2.3',
      name: 'Test App',
      id: 'com.test.app',
      build: '10203',
    });
    vi.mocked(Castmill.getHardwareInfo).mockResolvedValue({
      cpu: 'ARMv7 Processor (4 cores)',
      memory: '2 GB',
      display: 'Built-in Screen, 1920 × 1080, 60 Hz',
      videoDecoding: ['H.264', 'VP9'],
      // Unknown fields are dropped.
      secret: 'x',
    } as never);

    const info = await machine.getDeviceInfo();
    expect(info).toMatchObject({
      appVersion: '1.2.3',
      cpu: 'ARMv7 Processor (4 cores)',
      memory: '2 GB',
      display: 'Built-in Screen, 1920 × 1080, 60 Hz',
      videoDecoding: ['H.264', 'VP9'],
    });
    expect(info).not.toHaveProperty('secret');
    // WebGL support says nothing about how the WebView composites.
    expect(info).not.toHaveProperty('graphicsAcceleration');
  });

  it('survives a failing hardware query', async () => {
    vi.mocked(Device.getInfo).mockResolvedValue(deviceInfo);
    vi.mocked(App.getInfo).mockResolvedValue({
      version: '1.0.0',
      name: 'Test App',
      id: 'com.test.app',
      build: '1',
    });
    vi.mocked(Castmill.getHardwareInfo).mockRejectedValue(new Error('nope'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const info = await machine.getDeviceInfo();
    expect(info.cpu).toBeUndefined();
  });

  it('should handle missing App plugin by using default app version', async () => {
    vi.mocked(Device.getInfo).mockResolvedValue(deviceInfo);
    vi.mocked(App.getInfo).mockRejectedValueOnce(
      new Error('App plugin not available')
    );
    vi.mocked(Castmill.getHardwareInfo).mockResolvedValue({});
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const info = await machine.getDeviceInfo();
    expect(info.appVersion).toBe('N/A');
  });

  it('restarts and quits through the native plugin without delay', async () => {
    vi.mocked(Castmill.restart).mockResolvedValue();
    vi.mocked(Castmill.quit).mockResolvedValue();

    await machine.restart();
    await machine.quit();

    expect(Castmill.restart).toHaveBeenCalledTimes(1);
    expect(Castmill.quit).toHaveBeenCalledTimes(1);
  });

  it('clears the WebView cache', async () => {
    await machine.clearCache();
    expect(Castmill.clearCache).toHaveBeenCalled();
  });

  it('offers no privileged actions without privileges', () => {
    const plain = new AndroidMachine({ updateUrl: 'https://u/m.json' });

    expect(plain.reboot).toBeUndefined();
    expect(plain.shutdown).toBeUndefined();
    expect(plain.update).toBeUndefined();
    expect(plain.restart).toBeTypeOf('function');
  });

  it('reboots and shuts down when privileged', async () => {
    const privileged = new AndroidMachine({ privileged: true });

    await privileged.reboot!();
    await privileged.shutdown!();

    expect(Castmill.reboot).toHaveBeenCalled();
    expect(Castmill.shutdown).toHaveBeenCalled();
    // Updates need a manifest URL.
    expect(privileged.update).toBeUndefined();
  });

  it('installs updates from the manifest when privileged', async () => {
    vi.mocked(Castmill.installUpdate).mockResolvedValue({ updated: false });
    vi.mocked(Preferences.get).mockResolvedValue({ value: null });
    const privileged = new AndroidMachine({
      privileged: true,
      updateUrl: 'https://updates.example.com/android.json',
    });

    await expect(privileged.update!()).resolves.toBeUndefined();
    expect(Castmill.installUpdate).toHaveBeenCalledWith({
      manifestUrl: 'https://updates.example.com/android.json',
    });
  });

  describe('updates from the server update host', () => {
    const servers = [
      {
        name: 'Production',
        url: 'https://castmill.example',
        default: true,
        updateUrl: 'https://update.castmill.example',
      },
      { name: 'Development', url: 'https://dev.castmill.example' },
    ];

    it('uses the update host of the selected server', async () => {
      vi.mocked(Castmill.installUpdate).mockResolvedValue({ updated: false });
      vi.mocked(Preferences.get).mockResolvedValue({ value: null });
      const privileged = new AndroidMachine({ privileged: true, servers });

      await privileged.update!();

      expect(Preferences.get).toHaveBeenCalledWith({ key: 'BASE_URL' });
      expect(Castmill.installUpdate).toHaveBeenCalledWith({
        manifestUrl: 'https://update.castmill.example/android/app/latest.json',
      });
    });

    it('fails for a server without an update host', async () => {
      vi.mocked(Preferences.get).mockResolvedValue({
        value: 'https://dev.castmill.example',
      });
      const privileged = new AndroidMachine({ privileged: true, servers });

      await expect(privileged.update!()).rejects.toThrow(/No update server/);
      expect(Castmill.installUpdate).not.toHaveBeenCalled();
    });

    it('falls back to the update manifest URL', async () => {
      vi.mocked(Castmill.installUpdate).mockResolvedValue({ updated: false });
      vi.mocked(Preferences.get).mockResolvedValue({
        value: 'http://10.0.0.5:4000',
      });
      const privileged = new AndroidMachine({
        privileged: true,
        servers,
        updateUrl: 'https://u/m.json',
      });

      await privileged.update!();

      expect(Castmill.installUpdate).toHaveBeenCalledWith({
        manifestUrl: 'https://u/m.json',
      });
    });
  });

  describe('create', () => {
    it('checks the privileges of the device', async () => {
      vi.mocked(Castmill.getPrivileges).mockResolvedValue({ privileged: true });

      const created = await AndroidMachine.create('https://u/m.json');

      expect(created.reboot).toBeTypeOf('function');
      expect(created.update).toBeTypeOf('function');
    });

    it('assumes no privileges when the check fails', async () => {
      vi.mocked(Castmill.getPrivileges).mockRejectedValue(new Error('x'));
      vi.spyOn(console, 'error').mockImplementation(() => undefined);

      const created = await AndroidMachine.create();

      expect(created.reboot).toBeUndefined();
    });

    it('offers the privileged actions once root is granted late', async () => {
      vi.mocked(Castmill.getPrivileges)
        .mockResolvedValueOnce({ privileged: false, pending: true })
        .mockResolvedValueOnce({ privileged: true, pending: false });

      const created = await AndroidMachine.create('https://u/m.json');
      expect(created.reboot).toBeUndefined();

      const changed = await new Promise<void>((resolve) =>
        created.onCapabilitiesChange(resolve)
      );

      expect(changed).toBeUndefined();
      expect(created.reboot).toBeTypeOf('function');
      expect(created.shutdown).toBeTypeOf('function');
      expect(created.update).toBeTypeOf('function');
    });

    it('stops waiting when the late check fails or is denied', async () => {
      // Only the retry delay: faking every timer API also catches runtime
      // timers that re-arm forever.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        vi.mocked(Castmill.getPrivileges)
          .mockResolvedValueOnce({ privileged: false, pending: true })
          .mockResolvedValueOnce({ privileged: false, pending: true })
          .mockResolvedValueOnce({ privileged: false, pending: false });
        const listener = vi.fn();

        const created = await AndroidMachine.create();
        const unsubscribe = created.onCapabilitiesChange(listener);
        // Two retries, then a few more delays to show the waiting stopped.
        await vi.advanceTimersByTimeAsync(5000);

        expect(Castmill.getPrivileges).toHaveBeenCalledTimes(3);
        expect(listener).not.toHaveBeenCalled();
        expect(created.reboot).toBeUndefined();
        unsubscribe();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('waits for the native adb retry before asking again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      vi.mocked(Castmill.getPrivileges)
        .mockResolvedValueOnce({
          privileged: false,
          pending: true,
          retryAfterMs: 30000,
        })
        .mockResolvedValueOnce({ privileged: true, pending: false });
      const listener = vi.fn();

      const created = await AndroidMachine.create();
      created.onCapabilitiesChange(listener);
      await vi.advanceTimersByTimeAsync(29000);
      expect(Castmill.getPrivileges).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1000);
      expect(Castmill.getPrivileges).toHaveBeenCalledTimes(2);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(created.reboot).toBeTypeOf('function');
    } finally {
      vi.useRealTimers();
    }
  });

  describe('getTelemetry', () => {
    it('combines native telemetry with the battery', async () => {
      vi.mocked(Castmill.getTelemetry).mockResolvedValue({
        memory: { totalBytes: 2000, usedBytes: 1000 },
        uptimeSeconds: 60,
      });
      vi.mocked(Device.getBatteryInfo).mockResolvedValue({
        batteryLevel: 0.456,
        isCharging: true,
      });

      expect(await machine.getTelemetry()).toEqual({
        memory: { totalBytes: 2000, usedBytes: 1000 },
        uptimeSeconds: 60,
        battery: { levelPercent: 46, isCharging: true },
      });
    });

    it('omits the battery when unknown or failing', async () => {
      vi.mocked(Castmill.getTelemetry).mockResolvedValue({ uptimeSeconds: 1 });
      vi.mocked(Device.getBatteryInfo).mockResolvedValueOnce({});
      expect(await machine.getTelemetry()).toEqual({ uptimeSeconds: 1 });

      vi.mocked(Castmill.getTelemetry).mockResolvedValue({ uptimeSeconds: 2 });
      vi.mocked(Device.getBatteryInfo).mockRejectedValueOnce(new Error('x'));
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      expect(await machine.getTelemetry()).toEqual({ uptimeSeconds: 2 });
    });

    it('falls back to the Capacitor readings without the plugin', async () => {
      vi.mocked(Castmill.getTelemetry).mockRejectedValue(new Error('web'));
      vi.mocked(Device.getInfo).mockResolvedValue({
        ...deviceInfo,
        realDiskTotal: 1000,
        realDiskFree: 400,
      });
      vi.mocked(Device.getBatteryInfo).mockResolvedValue({
        batteryLevel: 1,
      });
      vi.stubGlobal('navigator', { connection: { effectiveType: '4g' } });
      vi.spyOn(console, 'error').mockImplementation(() => undefined);

      expect(await machine.getTelemetry()).toEqual({
        storage: { totalBytes: 1000, usedBytes: 600 },
        network: { type: '4g' },
        battery: { levelPercent: 100, isCharging: false },
      });
    });

    it('uses the app disk readings and tolerates failures in the fallback', async () => {
      vi.mocked(Castmill.getTelemetry).mockRejectedValue(new Error('web'));
      vi.mocked(Device.getInfo).mockResolvedValueOnce({
        ...deviceInfo,
        diskTotal: 500,
        diskFree: 100,
      });
      vi.mocked(Device.getBatteryInfo).mockResolvedValue({});
      vi.stubGlobal('navigator', {});
      vi.spyOn(console, 'error').mockImplementation(() => undefined);

      expect(await machine.getTelemetry()).toEqual({
        storage: { totalBytes: 500, usedBytes: 400 },
      });

      vi.mocked(Device.getInfo).mockRejectedValueOnce(new Error('x'));
      expect(await machine.getTelemetry()).toEqual({});
    });
  });

  it('reports the hardware capabilities from the native plugin', async () => {
    vi.mocked(Castmill.getHardwareCapabilities).mockResolvedValue({
      display_outputs: 1,
      max_videos: 8,
    });

    expect(await machine.getHardwareCapabilities()).toEqual({
      display_outputs: 1,
      max_videos: 8,
    });
  });

  describe('getWebglRenderer', () => {
    function docWith(gl: unknown): Document {
      return {
        createElement: () => ({ getContext: () => gl }),
      } as unknown as Document;
    }

    it('returns the unmasked renderer and releases the context', () => {
      const loseContext = vi.fn();
      const gl = {
        RENDERER: 1,
        getExtension: (name: string) =>
          name === 'WEBGL_debug_renderer_info'
            ? { UNMASKED_RENDERER_WEBGL: 2 }
            : { loseContext },
        getParameter: (p: number) => (p === 2 ? 'Mali-T760' : 'WebKit'),
      };

      expect(getWebglRenderer(docWith(gl))).toBe('Mali-T760');
      expect(loseContext).toHaveBeenCalled();
    });

    it('falls back to the plain renderer', () => {
      const gl = {
        RENDERER: 1,
        getExtension: () => null,
        getParameter: () => 'Adreno',
      };
      expect(getWebglRenderer(docWith(gl))).toBe('Adreno');
    });

    it('returns undefined without WebGL or a name', () => {
      expect(getWebglRenderer(docWith(null))).toBeUndefined();
      expect(
        getWebglRenderer(
          docWith({ getExtension: () => null, getParameter: () => '' })
        )
      ).toBeUndefined();
      expect(
        getWebglRenderer({
          createElement: () => {
            throw new Error('x');
          },
        } as unknown as Document)
      ).toBeUndefined();
    });
  });
});

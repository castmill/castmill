import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { is } from '@electron-toolkit/utils';
import { app } from 'electron';
import { exec } from 'child_process';
import { createHash } from 'crypto';

const osMock = {
  totalmem: vi.fn(),
  freemem: vi.fn(),
  loadavg: vi.fn(),
  uptime: vi.fn(),
  networkInterfaces: vi.fn(),
};

const siMock = {
  currentLoad: vi.fn(),
  fsSize: vi.fn(),
  cpuTemperature: vi.fn(),
  wifiNetworks: vi.fn(),
  battery: vi.fn(),
};

const mockOne = vi.fn();

vi.mock('@electron-toolkit/utils', () => ({
  is: {
    dev: false,
  },
}));

const appListeners: Record<string, () => void> = {};

vi.mock('electron', () => ({
  app: {
    relaunch: vi.fn(),
    exit: vi.fn(),
    once: vi.fn((event: string, listener: () => void) => {
      appListeners[event] = listener;
    }),
    getGPUFeatureStatus: vi.fn(),
  },
  screen: { getAllDisplays: () => [{}, {}] },
}));

vi.mock('child_process', () => ({
  exec: vi.fn(),
}));

vi.mock('macaddress', () => ({
  one: mockOne,
}));

vi.mock('os', () => ({
  default: osMock,
  ...osMock,
}));

vi.mock('systeminformation', () => ({
  default: siMock,
}));

const originalPlatform = process.platform;

const setPlatform = (platform: string) => {
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
  });
};

const loadMachineApi = async () => import('../../src/main/api/machine');

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();

  is.dev = false;

  vi.mocked(exec).mockReset();
  vi.mocked(app.relaunch).mockReset();
  vi.mocked(app.exit).mockReset();
  mockOne.mockReset();

  osMock.totalmem.mockReset();
  osMock.freemem.mockReset();
  osMock.loadavg.mockReset();
  osMock.uptime.mockReset();
  osMock.networkInterfaces.mockReset();

  siMock.currentLoad.mockReset();
  siMock.fsSize.mockReset();
  siMock.cpuTemperature.mockReset();
  siMock.wifiNetworks.mockReset();
  siMock.battery.mockReset();
});

afterEach(() => {
  setPlatform(originalPlatform);
});

describe('main/api/machine lifecycle commands', () => {
  it('relaunch should restart the app process', async () => {
    const { relaunch } = await loadMachineApi();

    relaunch();

    expect(app.relaunch).toHaveBeenCalledOnce();
    expect(app.exit).toHaveBeenCalledWith(0);
  });

  it('exit should terminate the app process', async () => {
    const { exit } = await loadMachineApi();

    exit();

    expect(app.exit).toHaveBeenCalledWith(0);
  });
});

describe('main/api/machine power commands', () => {
  it('shutdown should show blocked toast in development mode', async () => {
    is.dev = true;
    const { shutdown } = await loadMachineApi();

    shutdown();

    expect(exec).toHaveBeenCalledOnce();
    expect(exec).toHaveBeenCalledWith(expect.stringContaining('Shutdown'));
  });

  it('reboot should show blocked toast in development mode', async () => {
    is.dev = true;
    const { reboot } = await loadMachineApi();

    reboot();

    expect(exec).toHaveBeenCalledOnce();
    expect(exec).toHaveBeenCalledWith(expect.stringContaining('Reboot'));
  });

  it('shutdown should execute OS command in production', async () => {
    is.dev = false;
    setPlatform('linux');
    const { shutdown } = await loadMachineApi();

    shutdown();

    expect(exec).toHaveBeenCalledWith('poweroff');
  });

  it('reboot should execute OS command in production', async () => {
    is.dev = false;
    setPlatform('linux');
    const { reboot } = await loadMachineApi();

    reboot();

    expect(exec).toHaveBeenCalledWith('reboot');
  });

  it('shutdown should throw on unsupported platforms', async () => {
    is.dev = false;
    setPlatform('freebsd');
    const { shutdown } = await loadMachineApi();

    expect(() => shutdown()).toThrow('Unsupported platform');
  });

  it('reboot should throw on unsupported platforms', async () => {
    is.dev = false;
    setPlatform('freebsd');
    const { reboot } = await loadMachineApi();

    expect(() => reboot()).toThrow('Unsupported platform');
  });
});

describe('main/api/machine identifiers and telemetry', () => {
  it('getMachineGUID should return a sha1 hash of mac address', async () => {
    mockOne.mockResolvedValueOnce('aa:bb:cc:dd:ee:ff');
    const { getMachineGUID } = await loadMachineApi();

    const guid = await getMachineGUID();
    const expected = createHash('sha1')
      .update('aa:bb:cc:dd:ee:ff')
      .digest('hex');

    expect(guid).toBe(expected);
  });

  it('getTelemetry should aggregate available system metrics', async () => {
    osMock.totalmem.mockReturnValueOnce(1000);
    osMock.freemem.mockReturnValueOnce(200);
    osMock.loadavg.mockReturnValueOnce([1.111, 2.222, 3.333]);
    osMock.uptime.mockReturnValueOnce(999);
    osMock.networkInterfaces.mockReturnValueOnce({
      wlan0: [
        {
          internal: false,
          family: 'IPv4',
          address: '10.0.0.8',
        },
      ],
    });

    siMock.currentLoad.mockResolvedValueOnce({ currentLoad: 12.34 });
    siMock.fsSize.mockResolvedValueOnce([
      { mount: '/', size: 5000, used: 1250 },
    ]);
    siMock.cpuTemperature.mockResolvedValueOnce({
      main: 55,
      cores: [54, 56],
    });
    siMock.wifiNetworks.mockResolvedValueOnce([
      { security: 'wpa2', signalLevel: -50, ssid: 'Castmill WiFi' },
    ]);
    siMock.battery.mockResolvedValueOnce({
      hasBattery: true,
      percent: 88,
      isCharging: true,
    });

    const { getTelemetry } = await loadMachineApi();
    const telemetry = await getTelemetry();

    expect(telemetry.memory).toEqual({ totalBytes: 1000, usedBytes: 800 });
    expect(telemetry.cpuLoadAvg).toEqual({
      one: 1.11,
      five: 2.22,
      fifteen: 3.33,
    });
    expect(telemetry.cpuUsagePercent).toBe(12.3);
    expect(telemetry.uptimeSeconds).toBe(999);
    expect(telemetry.storage).toEqual({ totalBytes: 5000, usedBytes: 1250 });
    expect(telemetry.temperatures).toEqual([
      { label: 'CPU', celsius: 55 },
      { label: 'Core 0', celsius: 54 },
      { label: 'Core 1', celsius: 56 },
    ]);
    expect(telemetry.network).toEqual({
      ipAddress: '10.0.0.8',
      type: 'wifi',
      ssid: 'Castmill WiFi',
      wifiSignalStrengthPercent: 100,
    });
    expect(telemetry.battery).toEqual({ levelPercent: 88, isCharging: true });
  });

  it('getTelemetry should return partial data when collectors fail', async () => {
    osMock.totalmem.mockImplementationOnce(() => {
      throw new Error('mem unavailable');
    });
    osMock.networkInterfaces.mockImplementationOnce(() => {
      throw new Error('net unavailable');
    });

    siMock.currentLoad.mockRejectedValueOnce(new Error('cpu unavailable'));
    siMock.fsSize.mockRejectedValueOnce(new Error('disk unavailable'));
    siMock.cpuTemperature.mockRejectedValueOnce(new Error('temp unavailable'));
    siMock.battery.mockRejectedValueOnce(new Error('battery unavailable'));

    const { getTelemetry } = await loadMachineApi();
    const telemetry = await getTelemetry();

    expect(telemetry).toEqual({});
  });
});

describe('main/api/machine hardware capabilities', () => {
  it('leaves the GPU unknown until Electron reports the GPU status', async () => {
    const { getHardwareCapabilities, watchGpuInfo } = await loadMachineApi();
    vi.mocked(app.getGPUFeatureStatus).mockReturnValue({} as never);
    watchGpuInfo();

    expect(getHardwareCapabilities()).toEqual({ display_outputs: 2 });
    expect(app.getGPUFeatureStatus).not.toHaveBeenCalled();

    // Known status without a compositing entry: still unknown.
    appListeners['gpu-info-update']();
    expect(getHardwareCapabilities()).toEqual({ display_outputs: 2 });
  });

  it('reports GPU compositing once the GPU status is known', async () => {
    const { getHardwareCapabilities, watchGpuInfo } = await loadMachineApi();
    watchGpuInfo();
    appListeners['gpu-info-update']();

    vi.mocked(app.getGPUFeatureStatus).mockReturnValue({
      gpu_compositing: 'enabled_on',
    } as never);
    expect(getHardwareCapabilities()).toEqual({
      display_outputs: 2,
      gpu: true,
      css_hardware: true,
    });

    vi.mocked(app.getGPUFeatureStatus).mockReturnValue({
      gpu_compositing: 'disabled_software',
    } as never);
    expect(getHardwareCapabilities()).toEqual({
      display_outputs: 2,
      gpu: false,
      css_hardware: false,
    });
  });
});

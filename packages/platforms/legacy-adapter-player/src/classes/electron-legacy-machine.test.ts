import { vi, describe, it, beforeEach, expect } from 'vitest';
import { ElectronLegacyMachine } from './electron-legacy-machine';

vi.mock('../electron-legacy-api', () => ({
  getEnvironment: vi.fn().mockResolvedValue({
    deviceId: 'mocked_device_id',
    versionStr: 'mocked_version_str',
    model: 'mocked_model',
  }),
  reboot: vi.fn().mockResolvedValue(undefined),
  restart: vi.fn().mockResolvedValue(undefined),
  updatePlayer: vi.fn(),
  sendHeartbeat: vi.fn(),
  sendPlayerReady: vi.fn(),
}));

vi.mock('./utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./utils')>()),
  simpleHash: vi.fn((text: string) => Promise.resolve('hashed_' + text)),
}));

import {
  getEnvironment,
  reboot,
  restart,
  sendHeartbeat,
  sendPlayerReady,
  updatePlayer,
} from '../electron-legacy-api';
vi.mock('../build-info', () => ({ BUILD_COMMIT: 'abcd1234' }));

describe('ElectronLegacyMachine', () => {
  let machine: ElectronLegacyMachine;

  beforeEach(() => {
    machine = new ElectronLegacyMachine();
  });

  it('should return machine GUID', async () => {
    const guid = await machine.getMachineGUID();
    expect(guid).toBe('mocked_device_id');
    expect(getEnvironment).toHaveBeenCalled();
  });

  it('should return device info', async () => {
    const info = await machine.getDeviceInfo();
    expect(info).toEqual({
      appType: 'Electron legacy adapter',
      appVersion: 'mocked_version_str',
      appCommit: 'abcd1234',
      os: 'Electron',
      hardware: 'mocked_model',
      chromiumVersion: undefined, // Since userAgent is not mocked in the test environment
      userAgent: navigator.userAgent,
      cryptoSubtle: expect.any(Boolean),
      indexedDB: expect.any(Boolean),
      secureContext: expect.any(Boolean),
    });
    expect(getEnvironment).toHaveBeenCalled();
  });

  it('reports crypto.subtle and logs no device id', async () => {
    const log = vi.spyOn(console, 'log');
    vi.stubGlobal('crypto', { subtle: {} });
    try {
      expect((await machine.getDeviceInfo()).cryptoSubtle).toBe(true);
      await machine.getMachineGUID();
      expect(JSON.stringify(log.mock.calls)).not.toContain('mocked_device_id');
    } finally {
      log.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('should restart the application', async () => {
    await machine.restart();
    expect(restart).toHaveBeenCalled();
  });

  it('should request an application update from the wrapper', async () => {
    await machine.update();
    expect(updatePlayer).toHaveBeenCalledOnce();
  });

  // window.location.reload() can't be mocked in the test environment
  it.skip('should refresh the application');

  it('should reboot the application', async () => {
    await machine.reboot();
    expect(reboot).toHaveBeenCalled();
  });

  it('should send heartbeat at intervals', async () => {
    const setIntervalSpy = vi.spyOn(global, 'setInterval');
    machine.initLegacy();
    expect(setIntervalSpy).toHaveBeenCalled();
    expect(sendHeartbeat).not.toHaveBeenCalled(); // Verify heartbeat isn't sent immediately
    // Simulate interval execution
    const callback = setIntervalSpy.mock.calls[0][0] as () => void;
    callback();
    expect(sendHeartbeat).toHaveBeenCalled();
    setIntervalSpy.mockRestore();
  });

  it('should send player ready after a timeout', async () => {
    const setTimeoutSpy = vi.spyOn(global, 'setTimeout');
    machine.initLegacy();
    expect(setTimeoutSpy).toHaveBeenCalled();
    const callback = setTimeoutSpy.mock.calls[0][0] as () => void;
    callback();
    expect(sendPlayerReady).toHaveBeenCalled();
    setTimeoutSpy.mockRestore();
  });
});

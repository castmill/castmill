import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Device } from '@castmill/device';
import { WebosLegacyMachine } from './webos-legacy-machine';
import { PING_INTERVAL } from './legacy-machine';
import {
  getWebosMachineGUID,
  sendHeartbeat,
  sendPlayerReady,
  initWebosLegacyApi,
  rebootWebosDevice,
  restartWebosApp,
  updateWebosPlayer,
  setWebosOrientation,
} from '../webos-legacy-api';

vi.mock('../webos-legacy-api', () => ({
  initWebosLegacyApi: vi.fn(),
  getWebosMachineGUID: vi.fn(),
  sendHeartbeat: vi.fn(),
  sendPlayerReady: vi.fn(),
  restartWebosApp: vi.fn(),
  rebootWebosDevice: vi.fn(),
  updateWebosPlayer: vi.fn(),
  setWebosOrientation: vi.fn(),
}));
vi.mock('../build-info', () => ({ BUILD_COMMIT: 'abcd1234' }));

describe('WebosLegacyMachine', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(getWebosMachineGUID).mockResolvedValue('webos-device-id');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('uses the existing wrapper hardware identifier', async () => {
    const machine = new WebosLegacyMachine();
    expect(await machine.getMachineGUID()).toBe('webos-device-id');
    expect(getWebosMachineGUID).toHaveBeenCalledOnce();
  });

  it('adds the build commit to the browser device info', async () => {
    const info = await new WebosLegacyMachine().getDeviceInfo();
    expect(info.appCommit).toBe('abcd1234');
    expect(info.userAgent).toBe(navigator.userAgent);
    expect(typeof info.cryptoSubtle).toBe('boolean');
    expect(typeof info.indexedDB).toBe('boolean');
    expect(typeof info.secureContext).toBe('boolean');
  });

  it('reports a missing crypto.subtle', async () => {
    vi.stubGlobal('crypto', undefined);
    try {
      expect(
        (await new WebosLegacyMachine().getDeviceInfo()).cryptoSubtle
      ).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rejects an invalid hardware identifier', async () => {
    vi.mocked(getWebosMachineGUID).mockResolvedValue('');
    await expect(new WebosLegacyMachine().getMachineGUID()).rejects.toThrow(
      'WebOS wrapper returned an invalid machine ID'
    );
  });

  it('starts heartbeats before readiness and notifies only after mounting', () => {
    const machine = new WebosLegacyMachine();
    machine.initLegacy();
    expect(initWebosLegacyApi).toHaveBeenCalledOnce();
    expect(sendHeartbeat).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1000);
    expect(sendPlayerReady).not.toHaveBeenCalled();
    machine.notifyReady();
    vi.advanceTimersByTime(1000);
    expect(sendPlayerReady).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(PING_INTERVAL - 2000);
    expect(sendHeartbeat).toHaveBeenCalledTimes(2);
  });

  it('forwards maintenance commands to the WebOS wrapper', async () => {
    const machine = new WebosLegacyMachine();

    await machine.restart();
    await machine.reboot();
    await machine.update();

    expect(restartWebosApp).toHaveBeenCalledOnce();
    expect(rebootWebosDevice).toHaveBeenCalledOnce();
    expect(updateWebosPlayer).toHaveBeenCalledOnce();
  });

  it('reports wrapper-backed maintenance capabilities', () => {
    const device = new Device(new WebosLegacyMachine(), {} as any);

    expect(device.getCapabilities()).toEqual({
      restart: true,
      quit: false,
      reboot: true,
      shutdown: false,
      update: true,
      updateFirmware: false,
      orientation: true,
      remote_management: false,
      automation_sources: ['clock'],
      automation_actions: ['interrupt'],
    });
  });

  it.each([0, 90, 180, 270] as const)(
    'uses shared content rotation policy for %i degrees',
    async (angle) => {
      expect(await new WebosLegacyMachine().setOrientation(angle)).toEqual({
        mode: 'native',
      });
      expect(setWebosOrientation).toHaveBeenCalledWith(angle);
    }
  );
  it('reports wrapper orientation errors without double CSS rotation', async () => {
    vi.mocked(setWebosOrientation).mockRejectedValueOnce(
      new Error('native denied')
    );
    await expect(new WebosLegacyMachine().setOrientation(90)).rejects.toThrow(
      'native denied'
    );
  });
});

import { vi, describe, it, beforeEach, afterEach, expect } from 'vitest';
import { render, cleanup } from '@solidjs/testing-library';
import { Device, mountDevice } from '@castmill/device';
import { AndroidMachine, AndroidStorage } from '../classes';
import { PlayerFrame, STARTUP_RETRY_MS } from './player-frame';

const calls: string[] = [];

vi.mock('@castmill/device', () => ({
  Device: vi.fn(),
  mountDevice: vi.fn(),
}));

vi.mock('@castmill/player', () => ({
  enableDebugOverlayFromEnv: vi.fn(),
}));

vi.mock('../classes', () => ({
  AndroidStorage: vi.fn(),
  AndroidMachine: { create: vi.fn() },
}));

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('PlayerFrame', () => {
  const machine = {};
  const device = {
    init: vi.fn(async () => {
      calls.push('device.init');
    }),
    reportStartupError: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
  };

  beforeEach(() => {
    calls.length = 0;
    vi.mocked(AndroidStorage).mockImplementation(
      () =>
        ({
          init: vi.fn(async () => {
            calls.push('storage.init');
          }),
        }) as unknown as AndroidStorage
    );
    vi.mocked(AndroidMachine.create).mockImplementation(async () => {
      calls.push('machine.create');
      return machine as AndroidMachine;
    });
    vi.mocked(Device).mockImplementation(() => device as unknown as Device);
    vi.mocked(mountDevice).mockImplementation(() => {
      calls.push('mount');
      return undefined as never;
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('prepares the storage before starting the device', async () => {
    render(() => <PlayerFrame />);
    await flush();

    expect(calls).toEqual([
      'storage.init',
      'machine.create',
      'device.init',
      'mount',
    ]);
    expect(AndroidStorage).toHaveBeenCalledWith('file-cache');
    expect(Device).toHaveBeenCalledWith(machine, expect.anything(), {
      reportUnexpectedExit: true,
    });
  });

  it('reports a startup failure and reloads later', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const reload = vi.fn();
    vi.stubGlobal('location', { reload });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const error = new Error('init failed');
    device.init.mockRejectedValueOnce(error);

    render(() => <PlayerFrame />);
    await vi.advanceTimersByTimeAsync(0);

    expect(mountDevice).not.toHaveBeenCalled();
    expect(device.reportStartupError).toHaveBeenCalledWith(error);
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(STARTUP_RETRY_MS);
    expect(reload).toHaveBeenCalled();
  });

  it('reloads later when the mounted device fails to start', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const reload = vi.fn();
    vi.stubGlobal('location', { reload });

    const { unmount } = render(() => <PlayerFrame />);
    await vi.advanceTimersByTimeAsync(0);
    const [event, listener] = device.on.mock.calls[0] as unknown as [
      string,
      () => void,
    ];
    expect(event).toBe('startup-error');
    expect(calls.indexOf('device.init')).toBeGreaterThan(-1);

    listener();
    listener();
    await vi.advanceTimersByTimeAsync(STARTUP_RETRY_MS);
    expect(reload).toHaveBeenCalledOnce();

    unmount();
    expect(device.off).toHaveBeenCalledWith('startup-error', listener);
  });

  it('retries when the storage cannot be prepared', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const reload = vi.fn();
    vi.stubGlobal('location', { reload });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(AndroidStorage).mockImplementation(
      () =>
        ({
          init: vi.fn().mockRejectedValue(new Error('no storage')),
        }) as unknown as AndroidStorage
    );

    render(() => <PlayerFrame />);
    await vi.advanceTimersByTimeAsync(STARTUP_RETRY_MS);

    expect(Device).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalled();
  });
});

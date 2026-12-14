import { beforeEach, describe, expect, it, vi } from 'vitest';
import { signage } from '../native';
import { SystemMonitor } from './system-monitor';

vi.mock('../native', () => ({
  signage: {
    registerSystemMonitor: vi.fn(),
    unregisterSystemMonitor: vi.fn(),
  },
}));

const register = vi.mocked(signage.registerSystemMonitor);

describe('SystemMonitor', () => {
  beforeEach(() => {
    register.mockReset();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('neither registers again nor waits while a registration is pending', async () => {
    // Firmware that never answers registerSystemMonitor.
    const pending = new Promise<void>(() => {});
    const then = vi.spyOn(pending, 'then');
    register.mockReturnValue(pending);
    const monitor = new SystemMonitor();

    void monitor.start();
    // Each telemetry poll returns at once (with the current snapshot) instead
    // of attaching a waiter to the registration that never settles.
    for (let i = 0; i < 5; i++) {
      await expect(monitor.start()).resolves.toBeUndefined();
    }

    expect(register).toHaveBeenCalledTimes(1);
    expect(then).toHaveBeenCalledTimes(1);
    expect(monitor.isMonitoring()).toBe(false);
  });

  it('becomes running once the pending registration resolves', async () => {
    let resolve!: () => void;
    register.mockReturnValue(new Promise<void>((r) => (resolve = r)));
    const monitor = new SystemMonitor();

    const first = monitor.start();
    await monitor.start();
    expect(monitor.isMonitoring()).toBe(false);
    resolve();
    await first;

    expect(register).toHaveBeenCalledTimes(1);
    expect(monitor.isMonitoring()).toBe(true);
    await monitor.start();
    expect(register).toHaveBeenCalledTimes(1);
  });

  it('retries after a failed registration', async () => {
    const error = new Error('scap failed');
    register.mockRejectedValueOnce(error).mockResolvedValueOnce(undefined);
    const monitor = new SystemMonitor();

    await expect(monitor.start()).rejects.toBe(error);
    expect(monitor.isMonitoring()).toBe(false);

    await monitor.start();
    expect(register).toHaveBeenCalledTimes(2);
    expect(monitor.isMonitoring()).toBe(true);
  });
});

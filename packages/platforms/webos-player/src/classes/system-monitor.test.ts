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

  it('does not register again while a registration is still pending', () => {
    // Firmware that never answers registerSystemMonitor.
    register.mockReturnValue(new Promise<void>(() => {}));
    const monitor = new SystemMonitor();

    for (let i = 0; i < 5; i++) {
      void monitor.start();
    }

    expect(register).toHaveBeenCalledTimes(1);
    expect(monitor.isMonitoring()).toBe(false);
  });

  it('shares the pending registration and becomes running once it resolves', async () => {
    let resolve!: () => void;
    register.mockReturnValue(new Promise<void>((r) => (resolve = r)));
    const monitor = new SystemMonitor();

    const first = monitor.start();
    const second = monitor.start();
    resolve();
    await Promise.all([first, second]);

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

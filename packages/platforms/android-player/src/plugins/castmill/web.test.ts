import { vi, describe, it, afterEach, expect } from 'vitest';
import { CastmillWeb } from './web';

describe('CastmillWeb', () => {
  const plugin = new CastmillWeb();

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('has no privileges or hardware details in a browser', async () => {
    expect(await plugin.getPrivileges()).toEqual({ privileged: false });
    expect(await plugin.getHardwareInfo()).toEqual({});
    expect(await plugin.getHardwareCapabilities()).toEqual({});
    await expect(plugin.clearCache()).resolves.toBeUndefined();
  });

  it('restarts by reloading the page', async () => {
    const reload = vi.fn();
    vi.stubGlobal('location', { reload });

    await plugin.restart();

    expect(reload).toHaveBeenCalled();
  });

  it('rejects the actions a browser cannot do', async () => {
    await expect(plugin.reboot()).rejects.toThrow();
    await expect(plugin.shutdown()).rejects.toThrow();
    await expect(plugin.installUpdate()).rejects.toThrow();
    await expect(plugin.getTelemetry()).rejects.toThrow();
  });

  it('quits without effect', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await expect(plugin.quit()).resolves.toBeUndefined();
  });
});

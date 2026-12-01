import { beforeEach, describe, expect, it, vi } from 'vitest';

const listeners: Record<string, () => void> = {};
const getGPUFeatureStatus = vi.fn();

vi.mock('electron', () => ({
  app: {
    once: (event: string, listener: () => void) => {
      listeners[event] = listener;
    },
    getGPUFeatureStatus,
  },
  screen: { getAllDisplays: () => [{}, {}] },
}));
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }));
vi.mock('electron-updater', () => ({ autoUpdater: {} }));
vi.mock('macaddress', () => ({ one: vi.fn() }));
vi.mock('systeminformation', () => ({ default: {} }));

describe('getHardwareCapabilities', () => {
  beforeEach(() => {
    vi.resetModules();
    getGPUFeatureStatus.mockReset();
  });

  it('leaves the GPU unknown until Electron reports the GPU status', async () => {
    const { getHardwareCapabilities } = await import('./machine');
    getGPUFeatureStatus.mockReturnValue({});

    expect(getHardwareCapabilities()).toEqual({ display_outputs: 2 });
    expect(getGPUFeatureStatus).not.toHaveBeenCalled();

    listeners['gpu-info-update']();
    expect(getHardwareCapabilities()).toEqual({ display_outputs: 2 });
  });

  it('reports GPU compositing once the GPU status is known', async () => {
    const { getHardwareCapabilities } = await import('./machine');
    listeners['gpu-info-update']();

    getGPUFeatureStatus.mockReturnValue({ gpu_compositing: 'enabled_on' });
    expect(getHardwareCapabilities()).toEqual({
      display_outputs: 2,
      gpu: true,
      css_hardware: true,
    });

    getGPUFeatureStatus.mockReturnValue({
      gpu_compositing: 'disabled_software',
    });
    expect(getHardwareCapabilities()).toEqual({
      display_outputs: 2,
      gpu: false,
      css_hardware: false,
    });
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StorageIntegration } from '@castmill/cache';
import type { Machine } from '../interfaces/machine';
import { Device } from './device';
import {
  detectHardwareCapabilities,
  detectWebglGpu,
  mergeHardwareCapabilities,
  pickHardwareCapabilities,
} from './hardware-capabilities';

// A document whose canvases report `renderer` through WebGL (or have no
// WebGL when it is null).
const documentWithRenderer = (renderer: string | null) => {
  const loseContext = vi.fn();
  const gl = {
    getExtension: (name: string) =>
      name === 'WEBGL_debug_renderer_info'
        ? { UNMASKED_RENDERER_WEBGL: 0x9246 }
        : name === 'WEBGL_lose_context'
          ? { loseContext }
          : null,
    getParameter: () => renderer,
  };
  const doc = {
    createElement: () => ({
      getContext: () => (renderer === null ? null : gl),
    }),
  } as unknown as Document;
  return { doc, loseContext };
};

describe('hardware capabilities', () => {
  afterEach(() => vi.restoreAllMocks());

  it('detects a GPU from the WebGL renderer and frees the context', () => {
    const gpu = documentWithRenderer('ANGLE (Intel UHD Graphics 620)');
    expect(detectWebglGpu(gpu.doc)).toBe(true);
    expect(gpu.loseContext).toHaveBeenCalled();

    expect(detectWebglGpu(documentWithRenderer('Google SwiftShader').doc)).toBe(
      false
    );
    expect(detectWebglGpu(documentWithRenderer('llvmpipe (LLVM 15)').doc)).toBe(
      false
    );
    expect(
      detectWebglGpu(
        documentWithRenderer(
          'ANGLE (Microsoft, Microsoft Basic Render Driver Direct3D11 vs_5_0 ps_5_0, D3D11)'
        ).doc
      )
    ).toBe(false);
  });

  it('leaves the GPU unknown without WebGL or a renderer name', () => {
    expect(detectWebglGpu(documentWithRenderer(null).doc)).toBeUndefined();
    expect(detectWebglGpu(documentWithRenderer('').doc)).toBeUndefined();
  });

  it('prefers the platform graphics acceleration report over WebGL', () => {
    const { doc } = documentWithRenderer('ANGLE (Intel UHD Graphics 620)');
    expect(
      detectHardwareCapabilities({ graphicsAcceleration: 'software' }, doc)
    ).toEqual({ display_outputs: 1, gpu: false, css_hardware: false });
    // WebGL says nothing about CSS compositing.
    expect(detectHardwareCapabilities({}, doc)).toEqual({
      display_outputs: 1,
      gpu: true,
    });
  });

  it('keeps only valid values', () => {
    expect(
      pickHardwareCapabilities({
        display_outputs: 2,
        max_videos: 4,
        gpu: true,
        css_hardware: 'yes',
        other: 1,
      })
    ).toEqual({ display_outputs: 2, max_videos: 4, gpu: true });
    expect(
      pickHardwareCapabilities({ display_outputs: -1, max_videos: 1.5 })
    ).toEqual({});
    expect(pickHardwareCapabilities({ max_videos: 65 })).toEqual({});
    expect(pickHardwareCapabilities(null)).toEqual({});
  });

  it("lets the platform's values win over detection", () => {
    expect(
      mergeHardwareCapabilities(
        { display_outputs: 1, gpu: true, css_hardware: true },
        { display_outputs: 3, max_videos: 2, gpu: 'bad' }
      )
    ).toEqual({
      display_outputs: 3,
      gpu: true,
      css_hardware: true,
      max_videos: 2,
    });
  });

  describe('Device.getHardwareCapabilities', () => {
    const device = (machine: Partial<Machine>) =>
      new Device(machine as Machine, {} as StorageIntegration);

    it('completes the platform report with detection', async () => {
      const caps = await device({
        getHardwareCapabilities: async () => ({ max_videos: 2 }),
      }).getHardwareCapabilities({ graphicsAcceleration: 'hardware' });

      expect(caps).toEqual({
        display_outputs: 1,
        gpu: true,
        css_hardware: true,
        max_videos: 2,
      });
    });

    it('falls back to detection when the platform report fails', async () => {
      const caps = await device({
        getHardwareCapabilities: async () => {
          throw new Error('bridge down');
        },
      }).getHardwareCapabilities({ graphicsAcceleration: 'software' });

      expect(caps).toEqual({
        display_outputs: 1,
        gpu: false,
        css_hardware: false,
      });
    });
  });
});

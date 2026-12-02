import type { DeviceInfo, HardwareCapabilities } from '../interfaces/machine';

/** Upper bound for the counted capabilities, to reject nonsense values. */
const MAX_COUNT = 64;

// WebGL renderers that draw on the CPU, including Windows' WARP
// ("Microsoft Basic Render Driver").
const SOFTWARE_RENDERER =
  /swiftshader|llvmpipe|softpipe|software|basic render driver/i;

/**
 * Whether WebGL draws on a GPU: true or false when the renderer says so,
 * undefined when the browser does not tell (or has no WebGL, which old
 * players may disable while still compositing on the GPU).
 */
export function detectWebglGpu(doc: Document = document): boolean | undefined {
  let gl: WebGLRenderingContext | null = null;
  try {
    const canvas = doc.createElement('canvas');
    gl = (canvas.getContext('webgl') ||
      canvas.getContext('experimental-webgl')) as WebGLRenderingContext | null;
    if (!gl) return undefined;
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    const renderer = debug
      ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL)
      : undefined;
    if (typeof renderer !== 'string' || renderer === '') return undefined;
    return !SOFTWARE_RENDERER.test(renderer);
  } catch {
    return undefined;
  } finally {
    // Free the context right away: players have little GPU memory.
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
  }
}

/**
 * What the device can tell without help from the platform. A player drives
 * at least one display; the GPU comes from the platform's graphics
 * acceleration report or WebGL. CSS compositing follows the platform's
 * report only: hardware WebGL can coexist with software compositing, so
 * WebGL alone leaves it unknown. Simultaneous videos are left to the platform.
 */
export function detectHardwareCapabilities(
  info?: Partial<DeviceInfo>,
  doc: Document = document
): HardwareCapabilities {
  if (info?.graphicsAcceleration !== undefined) {
    const gpu = info.graphicsAcceleration === 'hardware';
    return { display_outputs: 1, gpu, css_hardware: gpu };
  }
  return pickHardwareCapabilities({
    display_outputs: 1,
    gpu: detectWebglGpu(doc),
  });
}

const count = (value: unknown): number | undefined =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= 0 &&
  value <= MAX_COUNT
    ? value
    : undefined;

const flag = (value: unknown): boolean | undefined =>
  typeof value === 'boolean' ? value : undefined;

/** The valid hardware capabilities in `value`, dropping unknown values. */
export function pickHardwareCapabilities(value: unknown): HardwareCapabilities {
  if (!value || typeof value !== 'object') return {};
  const v = value as Record<string, unknown>;
  const out: HardwareCapabilities = {};
  const displays = count(v.display_outputs);
  const videos = count(v.max_videos);
  const gpu = flag(v.gpu);
  const css = flag(v.css_hardware);
  if (displays !== undefined) out.display_outputs = displays;
  if (gpu !== undefined) out.gpu = gpu;
  if (css !== undefined) out.css_hardware = css;
  if (videos !== undefined) out.max_videos = videos;
  return out;
}

/**
 * The hardware capabilities to report: what the platform knows, completed
 * with what the device detects.
 */
export function mergeHardwareCapabilities(
  detected: HardwareCapabilities,
  reported: unknown
): HardwareCapabilities {
  return { ...detected, ...pickHardwareCapabilities(reported) };
}

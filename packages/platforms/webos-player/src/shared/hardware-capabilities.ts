import type { HardwareCapabilities } from '@castmill/device';
import { MAX_LOADED_VIDEOS } from './webos-video-playback';

/**
 * What every supported WebOS signage display can do: it drives its own
 * panel only, and plays at most the videos its decoder budget loads at once.
 * GPU support is left to the device's detection.
 */
export const getWebosHardwareCapabilities =
  async (): Promise<HardwareCapabilities> => ({
    display_outputs: 1,
    max_videos: MAX_LOADED_VIDEOS,
  });

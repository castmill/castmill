import { describe, expect, it } from 'vitest';
import { getWebosHardwareCapabilities } from './hardware-capabilities';
import { MAX_LOADED_VIDEOS } from './webos-video-playback';

describe('getWebosHardwareCapabilities', () => {
  it('reports one display and the decoder budget', async () => {
    expect(await getWebosHardwareCapabilities()).toEqual({
      display_outputs: 1,
      max_videos: MAX_LOADED_VIDEOS,
    });
  });
});

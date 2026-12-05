import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetchArrayBuffer: vi.fn(),
  writeChunked: vi.fn(),
  changeLogoImage: vi.fn(),
}));

vi.mock('../native', () => ({
  storage: { changeLogoImage: mocks.changeLogoImage },
}));
vi.mock('./file-storage', () => ({
  fetchArrayBuffer: mocks.fetchArrayBuffer,
  writeChunked: mocks.writeChunked,
}));

import {
  applyBootLogo,
  BOOT_LOGO_ASSET,
  BOOT_LOGO_HASH_KEY,
  BOOT_LOGO_PATH,
} from './boot-logo';

const image = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]).buffer;

beforeEach(() => {
  localStorage.clear();
  mocks.fetchArrayBuffer.mockResolvedValue(image);
  mocks.writeChunked.mockResolvedValue(undefined);
  mocks.changeLogoImage.mockResolvedValue(undefined);
});

afterEach(() => vi.resetAllMocks());

describe('applyBootLogo', () => {
  it('stages the bundled logo in internal storage and applies it once', async () => {
    await expect(applyBootLogo()).resolves.toBe(true);
    expect(mocks.fetchArrayBuffer).toHaveBeenCalledWith(BOOT_LOGO_ASSET);
    expect(mocks.writeChunked).toHaveBeenCalledWith(BOOT_LOGO_PATH, image);
    expect(mocks.changeLogoImage).toHaveBeenCalledWith({ uri: BOOT_LOGO_PATH });
    expect(localStorage.getItem(BOOT_LOGO_HASH_KEY)).toMatch(/^[0-9a-f]{64}$/);

    await expect(applyBootLogo()).resolves.toBe(false);
    expect(mocks.writeChunked).toHaveBeenCalledOnce();
    expect(mocks.changeLogoImage).toHaveBeenCalledOnce();
  });

  it('applies a changed logo again', async () => {
    localStorage.setItem(BOOT_LOGO_HASH_KEY, 'previous-logo');
    await expect(applyBootLogo()).resolves.toBe(true);
    expect(mocks.changeLogoImage).toHaveBeenCalledOnce();
  });

  it('retries on the next boot when the display rejects the logo', async () => {
    mocks.changeLogoImage.mockRejectedValue({ errorCode: 'BAD_PARAMETER' });
    await expect(applyBootLogo()).rejects.toEqual({
      errorCode: 'BAD_PARAMETER',
    });
    expect(localStorage.getItem(BOOT_LOGO_HASH_KEY)).toBeNull();
  });
});

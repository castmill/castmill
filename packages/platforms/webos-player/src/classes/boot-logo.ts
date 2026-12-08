import { sha256 } from 'js-sha256';
import { storage } from '../native';
import { fetchArrayBuffer, writeChunked } from './file-storage';

/** Castmill logo packaged with the app (`public/boot-logo.jpg`). */
export const BOOT_LOGO_ASSET = 'boot-logo.jpg';
/**
 * SCAP rejects `file:///` app paths, so the logo is staged in internal
 * storage before `changeLogoImage` copies it to the boot partition.
 */
export const BOOT_LOGO_PATH = 'file://internal/castmill-boot-logo.jpg';
export const BOOT_LOGO_HASH_KEY = 'castmill-webos-boot-logo';

/**
 * Sets the display's power-on logo to the bundled Castmill logo. The logo is
 * only rewritten when its hash changes, avoiding flash writes on every boot.
 */
export async function applyBootLogo(): Promise<boolean> {
  const image = await fetchArrayBuffer(BOOT_LOGO_ASSET);
  const hash = sha256(image);
  if (localStorage.getItem(BOOT_LOGO_HASH_KEY) === hash) return false;

  await writeChunked(BOOT_LOGO_PATH, image);
  await storage.changeLogoImage({ uri: BOOT_LOGO_PATH });
  localStorage.setItem(BOOT_LOGO_HASH_KEY, hash);
  return true;
}

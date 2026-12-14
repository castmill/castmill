import { Capacitor } from '@capacitor/core';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { Device } from '@capacitor/device';
import { Preferences } from '@capacitor/preferences';

import {
  StorageIntegration,
  StorageInfo,
  StorageItem,
  StoreOptions,
  StoreFileReturnValue,
} from '@castmill/cache';
import { simpleHash } from '../utils';

const FALLBACK_MAX_DISK_SPACE = 10e9; // 10 GB
// App-private storage: needs no permissions and is removed with the app.
const DIR = Directory.Data;
// Older players cached in the public Documents directory.
const LEGACY_DIR = Directory.Documents;
const LEGACY_CLEANUP_KEY = 'castmill-legacy-cache-removed';
// Capacitor serves local files under this path (see Capacitor.convertFileSrc).
const LOCAL_FILE_PATH = '/_capacitor_file_/';

function isMissing(error: unknown): boolean {
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === 'string' && /does not exist/i.test(message);
}

function join(...parts: string[]): string {
  return parts.join('/');
}

export class AndroidStorage implements StorageIntegration {
  storagePath: string;
  // Files of the old public cache that could not be moved yet.
  private pendingLegacyFiles: { name: string; size: number }[] = [];
  // The old public cache was not migrated and cannot be read now (e.g. no
  // storage permission), so its files may still exist.
  private legacyUnreadable = false;
  private privateBaseUrl = '';

  constructor(storagePath: string) {
    this.storagePath = storagePath;
  }

  async init(): Promise<void> {
    try {
      await Filesystem.stat({
        path: this.storagePath,
        directory: DIR,
      });
    } catch {
      await Filesystem.mkdir({
        path: this.storagePath,
        directory: DIR,
        recursive: true,
      });
    }
    await this.migrateLegacyCache();
    await this.removeTempFiles();
  }

  /**
   * Removes partial downloads and copies left by a process that died (reboot,
   * watchdog restart, power loss) before it could clean them up. Nothing
   * downloads yet while the storage starts, so every temporary file is stale.
   */
  private async removeTempFiles(): Promise<void> {
    let names: string[];
    try {
      const { files } = await Filesystem.readdir({
        path: this.storagePath,
        directory: DIR,
      });
      names = files
        .filter(
          ({ type, name }) => type !== 'directory' && name.endsWith('.tmp')
        )
        .map(({ name }) => name);
    } catch (error) {
      console.error('Failed to list temporary cache files:', error);
      return;
    }
    for (const name of names) {
      // Logged by deleteFileIfExists; retried on the next start.
      await this.deleteFileIfExists(join(this.storagePath, name)).catch(
        () => undefined
      );
    }
  }

  /** Files of the old public cache cannot be checked while it is unreadable. */
  canVerifyFile(cachedUrl: string): boolean {
    return !(
      this.legacyUnreadable &&
      cachedUrl.indexOf(LOCAL_FILE_PATH) !== -1 &&
      !(
        this.privateBaseUrl &&
        cachedUrl.indexOf(`${this.privateBaseUrl}/`) === 0
      )
    );
  }

  /**
   * Moves the cache of older players from the public Documents directory
   * into private storage, so an upgraded player keeps its content even when
   * it starts offline. The content cache finds moved files by their source
   * URL. Each file is copied under a temporary name and renamed, so an
   * interrupted move never leaves a truncated file. The old directory is only
   * removed once every file has been moved; until then the remaining files are
   * served from it and the move is retried on the next start.
   */
  private async migrateLegacyCache(): Promise<void> {
    this.legacyUnreadable = false;
    try {
      const { value } = await Preferences.get({ key: LEGACY_CLEANUP_KEY });
      if (value) return;
      // Never prompt: reading Documents on Android 6-9 needs the storage
      // permission, which upgraded players were granted already. Without it
      // there is no old cache to read.
      const { publicStorage } = await Filesystem.checkPermissions();
      if (publicStorage !== 'granted') {
        await this.markLegacyUnreadable();
        return;
      }
      let legacyFiles: { name: string; size: number }[];
      try {
        const { files } = await Filesystem.readdir({
          path: this.storagePath,
          directory: LEGACY_DIR,
        });
        legacyFiles = files
          .filter(({ type }) => type !== 'directory')
          .filter(({ name }) => !name.endsWith('.tmp'))
          .map(({ name, size }) => ({ name, size }));
      } catch (error) {
        if (!isMissing(error)) throw error;
        await Preferences.set({ key: LEGACY_CLEANUP_KEY, value: 'true' });
        return;
      }
      const pending: { name: string; size: number }[] = [];
      for (const file of legacyFiles) {
        const path = join(this.storagePath, file.name);
        if (await this.exists(path, DIR)) continue;
        const tempPath = this.getTempPath(path);
        try {
          await Filesystem.copy({
            from: path,
            to: tempPath,
            directory: LEGACY_DIR,
            toDirectory: DIR,
          });
          await Filesystem.rename({ from: tempPath, to: path, directory: DIR });
        } catch (error) {
          // E.g. a full disk: keep the original and retry on the next start.
          pending.push(file);
          console.error('Failed to migrate a cached file:', error);
          await this.deleteFileIfExists(tempPath).catch(() => undefined);
        }
      }
      if (pending.length) {
        this.pendingLegacyFiles = pending;
        return;
      }
      await Filesystem.rmdir({
        path: this.storagePath,
        directory: LEGACY_DIR,
        recursive: true,
      });
      await Preferences.set({ key: LEGACY_CLEANUP_KEY, value: 'true' });
    } catch (error) {
      // No access to the old cache yet; try again on the next start.
      console.error('Failed to migrate the legacy cache:', error);
      await this.markLegacyUnreadable();
    }
  }

  /**
   * Keeps the cache entries of files in the old public cache until it can be
   * read again (see canVerifyFile).
   */
  private async markLegacyUnreadable(): Promise<void> {
    this.legacyUnreadable = true;
    try {
      this.privateBaseUrl = await this.getLocalUrl(this.storagePath);
    } catch {
      // Then every local URL is kept.
      this.privateBaseUrl = '';
    }
  }

  private async exists(path: string, directory: Directory): Promise<boolean> {
    try {
      await Filesystem.stat({ path, directory });
      return true;
    } catch {
      return false;
    }
  }

  async info(): Promise<StorageInfo> {
    try {
      const { files } = await Filesystem.readdir({
        path: this.storagePath,
        directory: DIR,
      });
      let used = 0;
      for (const file of files) {
        used += file.size;
      }

      const { diskFree } = await Device.getInfo();
      // Use 50% of the free disk space as the total space
      const total = diskFree
        ? (diskFree + used) * 0.5
        : FALLBACK_MAX_DISK_SPACE;
      return { used, total };
    } catch (error) {
      console.error('Failed to get storage info:', error);
      throw error;
    }
  }

  async listFiles(): Promise<StorageItem[]> {
    try {
      const { files } = await Filesystem.readdir({
        path: this.storagePath,
        directory: DIR,
      });
      const listed = files
        .filter(({ name }) => !name.endsWith('.tmp')) // Exclude temporary files
        .map(({ name, size }) => ({ name, size, directory: DIR }));
      // Files not moved from the old public cache yet are served from there,
      // so the content cache must keep them.
      const names = new Set(listed.map(({ name }) => name));
      for (const { name, size } of this.pendingLegacyFiles) {
        if (!names.has(name))
          listed.push({ name, size, directory: LEGACY_DIR });
      }
      return Promise.all(
        listed.map(async ({ name, size, directory }) => ({
          url: await this.getLocalUrl(join(this.storagePath, name), directory),
          size,
        }))
      );
    } catch (error) {
      console.error('Failed to list files:', error);
      throw error;
    }
  }

  async downloadFile(filePath: string, url: string, opts?: StoreOptions) {
    await this.deleteFileIfExists(filePath);
    return await Filesystem.downloadFile({
      path: filePath,
      url: mapLocalhostUrl(url),
      headers: opts?.headers,
      directory: DIR,
      recursive: true,
    });
  }

  async rename(oldPath: string, newPath: string) {
    await this.deleteFileIfExists(newPath);
    return await Filesystem.rename({
      from: oldPath,
      to: newPath,
      directory: DIR,
    });
  }

  async storeFile(
    url: string,
    opts?: StoreOptions
  ): Promise<StoreFileReturnValue> {
    try {
      const filename = this.getFileName(url);

      const filePath = join(this.storagePath, filename);
      const tempPath = this.getTempPath(filePath);

      try {
        await this.downloadFile(tempPath, url, opts);

        // Atomically rename the file to its final name
        await this.rename(tempPath, filePath);
      } catch (error) {
        console.error('Failed to store file:', error);

        // Delete the temporary file if it exists
        await this.deleteFileIfExists(tempPath).catch(() => undefined);

        throw error;
      }
      const stats = await Filesystem.stat({
        path: filePath,
        directory: DIR,
      });

      const localUrl = await this.getLocalUrl(filePath);

      return {
        result: { code: 'SUCCESS' },
        item: {
          url: localUrl,
          size: stats.size,
        },
      };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } catch (error: any) {
      console.error('Failed to store file:', error);
      const errMsg = error?.message ?? 'Unknown Error';
      return {
        result: { code: 'FAILURE', errMsg },
      };
    }
  }

  /**
   * The local URL of the cached file of a URL. Files cached by older players
   * may still use their naming rule or, until they are moved, live in the
   * old public cache.
   */
  async retrieveFile(url: string): Promise<string | void> {
    try {
      const names = [this.getFileName(url)];
      const legacyName = getLegacyFileName(url);
      if (legacyName !== names[0] && !legacyName.includes('/')) {
        names.push(legacyName);
      }
      for (const name of names) {
        const filePath = join(this.storagePath, name);
        if (await this.exists(filePath, DIR)) {
          return await this.getLocalUrl(filePath);
        }
      }
      if (this.pendingLegacyFiles.length) {
        for (const name of names) {
          const filePath = join(this.storagePath, name);
          if (await this.exists(filePath, LEGACY_DIR)) {
            return await this.getLocalUrl(filePath, LEGACY_DIR);
          }
        }
      }
    } catch {
      // Not a valid URL.
    }
    return undefined;
  }

  /**
   * Deletes the file of a remote URL or of a local URL of this storage (the
   * cache deletes evicted and replaced items by their local URL).
   */
  async deleteFile(url: string): Promise<void> {
    const filename = this.getStoredFileName(url);
    if (!filename) return;
    await this.deleteFileIfExists(join(this.storagePath, filename));
  }

  async deleteFileIfExists(filePath: string): Promise<void> {
    try {
      await Filesystem.deleteFile({ path: filePath, directory: DIR });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } catch (error: any) {
      if (error?.message === 'File does not exist') {
        // File does not exist, nothing to do
        return;
      }

      console.error('Failed to delete file:', error);
      throw error;
    }
  }

  async deleteAllFiles(): Promise<void> {
    try {
      const { files } = await Filesystem.readdir({
        path: this.storagePath,
        directory: DIR,
      });
      await Promise.all(
        files.map(({ name }) => {
          return Filesystem.deleteFile({
            path: join(this.storagePath, name),
            directory: DIR,
          });
        })
      );
    } catch (error) {
      console.error('Failed to delete all files:', error);
      throw error;
    }
  }

  async close(): Promise<void> {
    //noop
  }

  /*
   * Generate a unique file name based on the URL. Keep the extension if present.
   * @param {string} url - The URL of the file
   * @returns {string} - The unique file name
   */
  private getFileName(url: string): string {
    const pathName = new URL(url).pathname;
    // Keep a short alphanumeric extension of the last path segment, if any.
    const lastSegment = pathName.slice(pathName.lastIndexOf('/') + 1);
    const dot = lastSegment.lastIndexOf('.');
    const extension = dot > 0 ? lastSegment.slice(dot + 1) : '';

    const hash = simpleHash(pathName);

    return /^[a-z0-9]{1,5}$/i.test(extension) ? `${hash}.${extension}` : hash;
  }

  /**
   * The name of the stored file for a remote URL or for a local URL in this
   * storage's directory; undefined for local URLs elsewhere (e.g. the cache
   * of older players).
   */
  private getStoredFileName(url: string): string | undefined {
    const { pathname } = new URL(url);
    const local = pathname.indexOf(LOCAL_FILE_PATH);
    if (local === -1) return this.getFileName(url);

    const filePath = decodeURIComponent(
      pathname.slice(local + LOCAL_FILE_PATH.length)
    );
    const dir = `/${this.storagePath}/`;
    const index = filePath.lastIndexOf(dir);
    if (index === -1) return undefined;
    const filename = filePath.slice(index + dir.length);
    return filename && !filename.includes('/') ? filename : undefined;
  }

  private getTempPath(path: string): string {
    return `${path}-${Date.now()}.tmp`;
  }

  /**
   * Get the local URL of a file.
   * Example:
   *  getLocalUrl('test/file1.txt') =>
   *    'https://localhost/_capacitor_file_/test/file1.txt'
   */
  private async getLocalUrl(
    filePath: string,
    directory: Directory = DIR
  ): Promise<string> {
    const { uri } = await Filesystem.getUri({ path: filePath, directory });
    return Capacitor.convertFileSrc(uri);
  }
}

/**
 * The file name older players used for a URL: the hash plus everything
 * between the first and second dot of the path, which differs from the
 * current rule for paths with several dots.
 */
function getLegacyFileName(url: string): string {
  const pathName = new URL(url).pathname;
  const [, extension] = pathName.split('.');
  const hash = simpleHash(pathName);
  return extension ? `${hash}.${extension}` : hash;
}

/**
 * Map localhost url to remote url. Used when server is running on localhost.
 * @param {string} url - The URL to map
 * @returns {string} - The mapped URL
 */
function mapLocalhostUrl(url: string): string {
  const fileHost = import.meta.env.VITE_FILE_HOST;

  if (!fileHost) {
    return url;
  }

  return url.replace('localhost', fileHost);
}

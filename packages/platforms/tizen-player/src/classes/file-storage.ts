import {
  ItemType,
  type RetrieveOptions,
  type StorageIntegration,
  type StorageInfo,
  type StorageItem,
  type StoreFileReturnValue,
  type StoreOptions,
} from '@castmill/cache';
import { sha256 } from 'js-sha256';
import {
  canDownloadNatively,
  WebosMemoryFileStorage,
} from '@castmill/webos-player/shared';
import { callNative, describeNativeError, tizen } from '../native/samsung';
import {
  deleteDirectory,
  deleteFile,
  ensureDirectory,
  listFiles,
  moveFile,
  PRIVATE_ROOT,
  readText,
  resolveLocation,
  writeText,
} from '../native/filesystem';
import { canDownload, download } from '../native/download';
import type { TizenFile } from '../native/samsung';

export const CACHE_DIRECTORY = 'castmill-cache';
const FILE_MAP_KEY = 'castmill-tizen-file-map';
/** Larger data/code responses stay session-only to bound storage use. */
export const MAX_PERSISTED_TEXT_BYTES = 5 * 1024 * 1024;
export const MAX_RESTORED_TEXT_BYTES = 10 * 1024 * 1024;
export const MAX_RUNTIME_TEXT_BYTES = MAX_RESTORED_TEXT_BYTES;
let nextDownload = 0;

type TextType = ItemType.Code | ItemType.Data;

interface CachedFile {
  /** File name inside the cache directory. */
  name: string;
  size: number;
  /** Data/code saved for offline cold starts; absent for media. */
  type?: TextType;
  storedAt?: number;
}

const TEXT_MIME_TYPES: Record<TextType, string> = {
  [ItemType.Code]: 'text/javascript',
  [ItemType.Data]: 'application/json',
};

const FILE_NAME = /^[a-f0-9]{64}(?:\.[a-z0-9_-]+)?$/i;

function isTextType(type: unknown): type is TextType {
  return type === ItemType.Code || type === ItemType.Data;
}

/**
 * Persisted data/code keep their source URL in localStorage, so only plain
 * http(s) URLs without query strings, fragments, or credentials are eligible.
 */
function isPersistableTextUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      !parsed.search &&
      !parsed.hash &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

function isFileMap(value: unknown): value is Array<[string, CachedFile]> {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        Array.isArray(entry) &&
        entry.length === 2 &&
        typeof entry[0] === 'string' &&
        typeof entry[1]?.name === 'string' &&
        FILE_NAME.test(entry[1].name) &&
        typeof entry[1].size === 'number' &&
        Number.isFinite(entry[1].size) &&
        entry[1].size >= 0 &&
        (entry[1].type === undefined
          ? canDownloadNatively(entry[0], 'null')
          : isTextType(entry[1].type) &&
            isPersistableTextUrl(entry[0]) &&
            typeof entry[1].storedAt === 'number' &&
            Number.isFinite(entry[1].storedAt))
    )
  );
}

function isCapacityError(error: unknown): boolean {
  return /no space|not enough space|storage full|disk full|ENOSPC/i.test(
    describeNativeError(error)
  );
}

function readBlobText(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', url);
    xhr.responseType = 'text';
    xhr.onload = () => resolve(String(xhr.responseText));
    xhr.onerror = () => reject(new Error('Unable to read cached resource'));
    xhr.send();
  });
}

/**
 * Cache storage for Samsung Tizen displays. Public media (see
 * `canDownloadNatively`) is downloaded by the display's download manager into
 * the app's private storage, so large videos never sit in memory and survive
 * reboots. Protected resources, widget code and channel data are downloaded
 * with authenticated XHR into session blobs; data/code up to
 * MAX_PERSISTED_TEXT_BYTES is also saved to private storage so the player can
 * cold-start offline. Without the Tizen APIs (e.g. in a desktop browser) every
 * resource uses session blobs.
 */
export class TizenFileStorage implements StorageIntegration {
  private readonly browser = new WebosMemoryFileStorage();
  private files = new Map<string, CachedFile>();
  /** Retained data/code blobs, ordered least recently used first. */
  private textUrls = new Map<string, string>();
  private textSizes = new Map<string, number>();
  /** Active reader counts for data/code blob URLs. */
  private pinnedText = new Map<string, number>();
  /** Evicted or replaced data/code blob URLs awaiting final releaseFile(). */
  private evictedTextUrls = new Set<string>();
  private textWork: Promise<unknown> = Promise.resolve();
  private root?: TizenFile;
  private directory?: TizenFile;
  private prefix?: string;
  private initialized?: Promise<void>;
  private serverOrigin = window.location.origin;

  setServerOrigin(baseUrl: string): void {
    this.serverOrigin = new URL(baseUrl).origin;
  }

  /** Whether `url` is a media file this storage downloaded to flash. */
  isNativeUrl = (url: string): boolean =>
    !!this.prefix && url.indexOf(this.prefix) === 0;

  init(): Promise<void> {
    if (!this.initialized) {
      this.initialized = this.initialize().catch((error: unknown) => {
        this.initialized = undefined;
        throw error;
      });
    }
    return this.initialized;
  }

  private async initialize(): Promise<void> {
    if (!tizen()?.filesystem) return;
    try {
      this.root = await resolveLocation(PRIVATE_ROOT, 'rw');
      this.directory = ensureDirectory(this.root, CACHE_DIRECTORY);
      this.prefix = `${this.directory.toURI().replace(/\/+$/, '')}/`;
    } catch (error) {
      // Keep playing from session blobs rather than failing startup.
      console.error(
        'Tizen Storage: private storage is unavailable',
        describeNativeError(error)
      );
      this.root = this.directory = this.prefix = undefined;
      return;
    }
    const saved = localStorage.getItem(FILE_MAP_KEY);
    if (saved) {
      try {
        const parsed: unknown = JSON.parse(saved);
        if (!isFileMap(parsed)) throw new Error('Invalid file map structure');
        this.files = new Map(parsed);
      } catch (error) {
        console.error('Tizen Storage: invalid file map', error);
        await this.deleteAllFiles();
        return;
      }
    }
    // Reconcile the map with the files that are really there.
    const present = await listFiles(this.directory);
    const names = new Set(present.map((file) => file.name));
    const valid = new Map(
      Array.from(this.files).filter(([, file]) => names.has(file.name))
    );
    if (valid.size !== this.files.size) {
      console.warn('Tizen Storage: removed mappings for missing files');
      this.save(valid);
    }
    const referenced = new Set(
      Array.from(valid.values()).map((file) => file.name)
    );
    for (const file of present) {
      if (!referenced.has(file.name) && !file.isDirectory) {
        await this.removeFile(file.name);
      }
    }
    await this.restoreTextFiles();
  }

  /** Loads persisted data/code into session blob URLs for offline startup. */
  private async restoreTextFiles(): Promise<void> {
    const restored = new Map(this.files);
    let restoredBytes = 0;
    const newestFirst = Array.from(this.files).sort(
      ([, a], [, b]) => (b.storedAt ?? 0) - (a.storedAt ?? 0)
    );
    for (const [sourceUrl, file] of newestFirst) {
      if (!file.type) continue;
      try {
        const diskFile = this.directory!.resolve(file.name);
        const size = diskFile.fileSize;
        if (
          typeof size !== 'number' ||
          !Number.isFinite(size) ||
          size < 0 ||
          size > MAX_PERSISTED_TEXT_BYTES
        ) {
          restored.delete(sourceUrl);
          await this.removeFile(file.name);
          continue;
        }
        if (restoredBytes + size > MAX_RESTORED_TEXT_BYTES) continue;
        const text = await readText(diskFile);
        const blob = new Blob([text], { type: TEXT_MIME_TYPES[file.type] });
        if (
          blob.size > size ||
          restoredBytes + blob.size > MAX_RESTORED_TEXT_BYTES
        ) {
          restored.delete(sourceUrl);
          await this.removeFile(file.name);
          continue;
        }
        this.textUrls.set(sourceUrl, URL.createObjectURL(blob));
        this.textSizes.set(sourceUrl, blob.size);
        restoredBytes += blob.size;
      } catch (error) {
        console.error(
          'Tizen Storage: unable to restore cached data',
          describeNativeError(error)
        );
        restored.delete(sourceUrl);
        await this.removeFile(file.name);
      }
    }
    this.textUrls = new Map(Array.from(this.textUrls).reverse());
    if (restored.size !== this.files.size) this.save(restored);
  }

  async info(): Promise<StorageInfo> {
    const items = await this.listFiles();
    return {
      total: await this.getTotalBytes(),
      used: items.reduce((sum, file) => sum + file.size, 0),
    };
  }

  private async getTotalBytes(): Promise<number> {
    const systeminfo = tizen()?.systeminfo;
    if (!systeminfo || !this.directory) return 0;
    try {
      const storage = await callNative<{
        units?: Array<{ type?: string; capacity?: number }>;
      }>('systeminfo.STORAGE', (ok, fail) =>
        systeminfo.getPropertyValue(
          'STORAGE',
          ok as (value: unknown) => void,
          fail
        )
      );
      const unit =
        storage.units?.find((entry) => entry.type === 'INTERNAL') ??
        storage.units?.[0];
      return Number.isFinite(unit?.capacity) ? unit!.capacity! : 0;
    } catch (error) {
      console.error('Tizen Storage: unable to read storage info', error);
      return 0;
    }
  }

  async listFiles(): Promise<StorageItem[]> {
    const persisted: StorageItem[] = [];
    for (const [sourceUrl, file] of this.files) {
      const url = file.type
        ? (this.textUrls.get(sourceUrl) ?? this.urlOf(file))
        : this.urlOf(file);
      persisted.push({
        sourceUrl,
        url,
        size: file.size,
        ...(file.type ? { type: file.type, storedAt: file.storedAt } : {}),
      });
    }
    const sessionText = Array.from(this.textUrls)
      .filter(([sourceUrl]) => !this.files.has(sourceUrl))
      .map(([sourceUrl, url]) => ({
        sourceUrl,
        url,
        size: this.textSizes.get(sourceUrl)!,
      }));
    const memory = (await this.browser.listFiles()).filter(
      (file) =>
        !this.evictedTextUrls.has(file.url) &&
        (!file.sourceUrl ||
          (!this.files.has(file.sourceUrl) &&
            !this.textUrls.has(file.sourceUrl)))
    );
    return [...persisted, ...sessionText, ...memory];
  }

  async storeFile(
    url: string,
    opts?: StoreOptions
  ): Promise<StoreFileReturnValue> {
    if (isTextType(opts?.type)) {
      return this.queueText(async () => {
        const previousUrl = this.textUrls.get(url);
        const response = await this.browser.storeFile(url, opts);
        if (response.result.code === 'SUCCESS' && response.item) {
          if (response.item.size > MAX_RUNTIME_TEXT_BYTES) {
            await this.browser.deleteFile(response.item.url);
            return { result: { code: 'FAILURE', error: 'TOO_LARGE' } };
          }
          if (previousUrl && previousUrl !== response.item.url) {
            this.scheduleRevokeText(previousUrl);
          }
          this.textUrls.delete(url);
          this.textSizes.delete(url);
          if (opts.retain) {
            this.pinText(response.item.url);
          }
          this.retainText(url, response.item.url, response.item.size);
          await this.persistText(url, opts.type as TextType, response.item);
        }
        return response;
      });
    }
    if (
      !this.directory ||
      !canDownload() ||
      opts?.type !== ItemType.Media ||
      !canDownloadNatively(url, this.serverOrigin)
    ) {
      return this.browser.storeFile(url, opts);
    }
    const directory = this.directory;
    const extension = /\.([a-z0-9_-]+)$/i.exec(new URL(url).pathname)?.[1];
    const name = `${sha256(url)}${extension ? `.${extension}` : ''}`;
    const tempName = `${name}-${++nextDownload}.tmp`;
    let moved = false;
    try {
      await download(url, `${PRIVATE_ROOT}/${CACHE_DIRECTORY}`, tempName);
      await moveFile(
        directory,
        `${directory.fullPath}/${tempName}`,
        `${directory.fullPath}/${name}`
      );
      moved = true;
      const size = directory.resolve(name).fileSize;
      if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) {
        throw new Error('Downloaded file has an invalid size');
      }
      const file: CachedFile = { name, size };
      const updated = new Map(this.files);
      updated.set(url, file);
      this.save(updated);
      return {
        result: { code: 'SUCCESS' },
        item: { sourceUrl: url, url: this.urlOf(file), size },
      };
    } catch (error) {
      console.error(
        'Tizen Storage: download failed',
        describeNativeError(error)
      );
      await this.removeFile(tempName);
      if (
        moved &&
        !Array.from(this.files.values()).some((file) => file.name === name)
      ) {
        await this.removeFile(name);
      }
      if (isCapacityError(error)) {
        return { result: { code: 'FAILURE', error: 'NOT_ENOUGH_SPACE' } };
      }
      throw error;
    }
  }

  /**
   * Saves downloaded data/code to private storage so an offline cold start
   * can play the last known channels, playlists, and widgets. Failures keep
   * the session copy and never fail the download.
   */
  private async persistText(
    url: string,
    type: TextType,
    item: StorageItem | undefined
  ): Promise<void> {
    if (!item?.url || !this.directory || !isPersistableTextUrl(url)) return;
    const previous = this.files.get(url);
    if (item.size === 0 || item.size > MAX_PERSISTED_TEXT_BYTES) {
      // An older copy must not outlive a newer, unpersistable response.
      await this.dropText(url);
      return;
    }
    const storedAt = Date.now();
    const name = `${sha256(`${url}#${storedAt}#${++nextDownload}`)}.${type === ItemType.Code ? 'js' : 'json'}`;
    try {
      await writeText(this.directory, name, await readBlobText(item.url));
    } catch (error) {
      console.error(
        'Tizen Storage: unable to persist cached data',
        describeNativeError(error)
      );
      await this.removeFile(name);
      await this.dropText(url);
      return;
    }
    const file: CachedFile = { name, size: item.size, type, storedAt };
    const updated = new Map(this.files);
    updated.set(url, file);
    try {
      this.save(updated);
    } catch (error) {
      console.error('Tizen Storage: unable to record cached data', error);
      await this.removeFile(name);
      await this.dropText(url);
      return;
    }
    if (previous?.type) await this.removeFile(previous.name);
  }

  /** Forgets a persisted copy superseded by a newer session-only download. */
  private async dropText(sourceUrl: string): Promise<void> {
    const file = this.files.get(sourceUrl);
    if (file?.type) await this.forget(sourceUrl, file);
  }

  /**
   * Best-effort removal: if the metadata write fails, the stale mapping is
   * still discarded in memory and startup reconciliation drops it later.
   */
  private async forget(sourceUrl: string, file: CachedFile): Promise<void> {
    const updated = new Map(this.files);
    updated.delete(sourceUrl);
    try {
      this.save(updated);
    } catch (error) {
      console.error('Tizen Storage: unable to record cache removal', error);
      this.files = updated;
    }
    await this.removeFile(file.name);
  }

  /** Removes a cache file; a missing file is already removed. */
  private async removeFile(name: string): Promise<void> {
    const directory = this.directory;
    if (!directory) return;
    try {
      directory.resolve(name);
    } catch {
      return;
    }
    try {
      await deleteFile(directory, `${directory.fullPath}/${name}`);
    } catch (error) {
      console.error(
        'Tizen Storage: failed to remove cached file',
        describeNativeError(error)
      );
    }
  }

  private pinText(blobUrl: string): void {
    this.pinnedText.set(blobUrl, (this.pinnedText.get(blobUrl) ?? 0) + 1);
  }

  private scheduleRevokeText(blobUrl: string): void {
    if ((this.pinnedText.get(blobUrl) ?? 0) > 0) {
      this.evictedTextUrls.add(blobUrl);
      return;
    }
    this.evictedTextUrls.delete(blobUrl);
    this.revokeText(blobUrl);
  }

  private revokeText(blobUrl: string): void {
    URL.revokeObjectURL(blobUrl);
    void this.browser.deleteFile(blobUrl);
  }

  retainFile(cachedUrl: string): void {
    if (
      this.pinnedText.has(cachedUrl) ||
      this.evictedTextUrls.has(cachedUrl) ||
      Array.from(this.textUrls.values()).includes(cachedUrl)
    ) {
      this.pinText(cachedUrl);
    }
  }

  releaseFile(cachedUrl: string): void {
    const count = this.pinnedText.get(cachedUrl);
    if (!count) return;
    if (count > 1) {
      this.pinnedText.set(cachedUrl, count - 1);
      return;
    }
    this.pinnedText.delete(cachedUrl);
    if (this.evictedTextUrls.delete(cachedUrl)) {
      this.revokeText(cachedUrl);
    }
  }

  private queueText<T>(work: () => Promise<T>): Promise<T> {
    const pending = this.textWork.then(work);
    this.textWork = pending.catch(() => {});
    return pending;
  }

  /** Evict only session blobs; persisted copies remain available on demand. */
  private retainText(sourceUrl: string, blobUrl: string, size: number): void {
    this.evictedTextUrls.delete(blobUrl);
    let used = Array.from(this.textSizes.values()).reduce(
      (sum, bytes) => sum + bytes,
      0
    );
    while (used + size > MAX_RUNTIME_TEXT_BYTES && this.textUrls.size > 0) {
      const oldest =
        Array.from(this.textUrls.entries()).find(
          ([, url]) => !this.pinnedText.has(url)
        )?.[0] ?? this.textUrls.keys().next().value!;
      used -= this.textSizes.get(oldest) ?? 0;
      this.scheduleRevokeText(this.textUrls.get(oldest)!);
      this.textUrls.delete(oldest);
      this.textSizes.delete(oldest);
    }
    this.textUrls.set(sourceUrl, blobUrl);
    this.textSizes.set(sourceUrl, size);
  }

  private urlOf(file: CachedFile): string {
    return `${this.prefix}${file.name}`;
  }

  private async retrieveBrowserFile(url: string): Promise<string | void> {
    const cachedUrl = await this.browser.retrieveFile(url);
    if (cachedUrl && this.evictedTextUrls.has(cachedUrl)) {
      return undefined;
    }
    return cachedUrl;
  }

  async retrieveFile(
    url: string,
    opts?: RetrieveOptions
  ): Promise<string | void> {
    const file = this.files.get(url);
    if (file && !file.type) return this.urlOf(file);
    const retained = this.textUrls.get(url);
    if (retained) {
      this.textUrls.delete(url);
      this.textUrls.set(url, retained);
      if (opts?.retain) this.pinText(retained);
      return retained;
    }
    if (!file?.type || !this.directory) return this.retrieveBrowserFile(url);
    return this.queueText(async () => {
      const current = this.textUrls.get(url);
      if (current) {
        this.textUrls.delete(url);
        this.textUrls.set(url, current);
        if (opts?.retain) this.pinText(current);
        return current;
      }
      const saved = this.files.get(url);
      if (saved?.type && this.directory) {
        try {
          const diskFile = this.directory.resolve(saved.name);
          const size = diskFile.fileSize;
          if (
            typeof size !== 'number' ||
            !Number.isFinite(size) ||
            size < 0 ||
            size > MAX_PERSISTED_TEXT_BYTES
          ) {
            throw new Error('Cached data has an invalid size');
          }
          const blob = new Blob([await readText(diskFile)], {
            type: TEXT_MIME_TYPES[saved.type],
          });
          if (blob.size > size)
            throw new Error('Cached data has an invalid size');
          const blobUrl = URL.createObjectURL(blob);
          if (opts?.retain) this.pinText(blobUrl);
          this.retainText(url, blobUrl, blob.size);
          return blobUrl;
        } catch (error) {
          console.error(
            'Tizen Storage: unable to reload cached data',
            describeNativeError(error)
          );
          await this.forget(url, saved);
        }
      }
      return this.retrieveBrowserFile(url);
    });
  }

  async deleteFile(url: string): Promise<void> {
    const entry = Array.from(this.files).find(
      ([sourceUrl, file]) =>
        sourceUrl === url ||
        this.urlOf(file) === url ||
        this.textUrls.get(sourceUrl) === url
    );
    if (!entry) {
      const sourceUrl = Array.from(this.textUrls).find(
        ([source, blobUrl]) => source === url || blobUrl === url
      )?.[0];
      if (sourceUrl) {
        const blobUrl = this.textUrls.get(sourceUrl)!;
        this.textUrls.delete(sourceUrl);
        this.textSizes.delete(sourceUrl);
        this.scheduleRevokeText(blobUrl);
        return;
      }
      if (this.pinnedText.has(url) || this.evictedTextUrls.has(url)) {
        this.scheduleRevokeText(url);
        return;
      }
      await this.browser.deleteFile(url);
      return;
    }
    const [sourceUrl, file] = entry;
    if (file.type) {
      const blobUrl = this.textUrls.get(sourceUrl);
      this.textUrls.delete(sourceUrl);
      this.textSizes.delete(sourceUrl);
      if (blobUrl) this.scheduleRevokeText(blobUrl);
    }
    await this.forget(sourceUrl, file);
  }

  async deleteAllFiles(): Promise<void> {
    if (this.root && this.directory) {
      try {
        await deleteDirectory(this.root, this.directory.fullPath);
      } catch (error) {
        console.error(
          'Tizen Storage: failed to clear the cache directory',
          describeNativeError(error)
        );
      }
      this.directory = ensureDirectory(this.root, CACHE_DIRECTORY);
    }
    this.save(new Map());
    this.revokeRestoredText();
    await this.browser.deleteAllFiles();
  }

  async close(): Promise<void> {
    this.revokeRestoredText();
    await this.browser.close();
  }

  private revokeRestoredText(): void {
    for (const url of this.textUrls.values()) URL.revokeObjectURL(url);
    for (const url of this.evictedTextUrls) URL.revokeObjectURL(url);
    this.textUrls.clear();
    this.textSizes.clear();
    this.pinnedText.clear();
    this.evictedTextUrls.clear();
  }

  private save(files: Map<string, CachedFile>): void {
    localStorage.setItem(FILE_MAP_KEY, JSON.stringify(Array.from(files)));
    this.files = files;
  }
}

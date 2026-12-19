/**
 * Castmill Cache.
 * 
 * This is a cache that is necessary for playing any content on a player. The cache is based on indexedDB +
 * an integration layer that is platform specific.
 *
 * Scenario 1: We request a certain item from the cache. However the item is not there.
 * So we must start caching it, which could take a lot of time. So the caller may say, ok the item
 * is not available now, and we do not want to wait for it to be cached.

 * Scenario 2: The cache is not large enough to cache all the items that are needed for playing all the
 * content. In this case we need to do the best possible avoinding continuos downloads of the same content.
 * The user must understand that if there is not space for the content, the player will not be able to show
 * all the content. It may be possible in the future to support for "streaming", not cacheable content, but
 * this is a separate case from the general case.
 */
import { Dexie } from 'dexie';
import {
  RetrieveOptions,
  StorageIntegration,
  StoreOptions,
} from './storage.integration';

function redactDataUrl(url: string): string {
  return /^data:/i.test(url) ? 'data:[redacted]' : url;
}

/*
if ("storage" in navigator && "estimate" in navigator.storage) {
  navigator.storage.estimate().then(function (estimate) {
    console.log(estimate);
  });
}
*/

/** Items of one type in the cache and their total size in bytes. */
export interface CacheTypeUsage {
  items: number;
  bytes: number;
}

export enum ItemType {
  Code = 'code',
  Data = 'data',
  Media = 'media',
}

export interface ItemMetadata {
  cachedUrl: string;
  url: string;
  /** Last store or access time; used for least-recently-used eviction. */
  timestamp: number;
  /**
   * When the resource was downloaded; used for freshness. Reads must not
   * change it. Entries created before this field existed lack it.
   */
  storedAt?: number;
  size: number;
  accessed: number;
  type: ItemType;
  mimeType: string;
}

export type GetItemCacheOptions = RetrieveOptions;
export type SetItemCacheOptions = StoreOptions & { force: boolean };

export class Cache extends Dexie {
  items!: Dexie.Table<ItemMetadata, string>;
  caching: { [index: string]: Promise<ItemMetadata | undefined> } = {};
  totalSize: number = 0;

  constructor(
    private integration: StorageIntegration,
    name: string,
    private maxItems: number,
    version = 1
  ) {
    super(name);

    this.version(version).stores({
      items: 'url, timestamp, type',
    });
  }

  async init() {
    await this.integration.init();
    try {
      await this.syncCache();
    } catch (error) {
      if (!this.isIndexedDbFailure(error)) {
        throw error;
      }

      console.error(
        `Cache: IndexedDB "${this.name}" is unusable; rebuilding metadata`,
        error
      );
      this.close();
      await Dexie.delete(this.name);
      await this.open();
      await this.syncCache();
    }
  }

  private isIndexedDbFailure(error: unknown): boolean {
    if (error instanceof Dexie.DexieError) {
      return true;
    }

    if (error instanceof DOMException) {
      return [
        'AbortError',
        'ConstraintError',
        'DataError',
        'InvalidStateError',
        'NotFoundError',
        'UnknownError',
        'VersionError',
      ].includes(error.name);
    }

    return false;
  }

  private async syncCache() {
    const files = await this.integration.listFiles();
    const fileUrls = new Set(files.map((file) => file.url));
    const items = await this.items.toArray();

    // Remove items from cache that are not in the integration
    for (const item of items) {
      if (fileUrls.has(item.cachedUrl)) continue;

      // The integration may have moved its files (e.g. to another
      // directory after an app upgrade); keep items found at a new URL.
      let relocatedUrl: string | void = undefined;
      try {
        relocatedUrl = await this.integration.retrieveFile(item.url);
      } catch {
        // Treated as missing below.
      }
      if (relocatedUrl && fileUrls.has(relocatedUrl)) {
        item.cachedUrl = relocatedUrl;
        await this.items.update(item.url, { cachedUrl: relocatedUrl });
        continue;
      }

      // A file the integration cannot inspect yet may still exist.
      if (this.integration.canVerifyFile?.(item.cachedUrl) === false) continue;

      // The integration may have lost only its index (for example a corrupt
      // FILE_MAP) while the native file still exists. Delete by cached URL
      // before dropping the last metadata reference.
      try {
        await this.integration.deleteFile(item.cachedUrl);
      } catch (error) {
        console.error(
          'Cache: Failed to delete file with missing integration metadata',
          redactDataUrl(item.cachedUrl),
          error
        );
      }
      await this.items.delete(item.url);
    }

    // Remove items from integration that are not cached anymore
    const cachedUrls = new Set(items.map((item) => item.cachedUrl));
    for (const file of files) {
      if (!cachedUrls.has(file.url)) {
        try {
          await this.integration.deleteFile(file.url);
        } catch (error) {
          console.error(
            'Cache: Failed to delete unreferenced file',
            redactDataUrl(file.url),
            error
          );
        }
      }
    }

    // Iterate existing items and make sure they are up-to-date
    /*
    for (const itemType of Object.values(ItemType)) {
      const items = await this.list(itemType);
      for (const item of items) {
        await this.set(item.url, item.type, item.mimeType, { force: true });
      }
    }
    */
  }

  /**
   * List items of a given type. Supports pagination.
   * @param type
   *
   * @param offset
   * @param limit
   * @returns
   */
  async list(type: ItemType, offset: number = 0, limit: number = 10) {
    // List all the items of a given type
    const items = await this.items
      .where('type')
      .equals(type)
      .offset(offset)
      .limit(limit)
      .toArray();

    return items;
  }

  /**
   * Count the items of a given type.
   *
   */
  async count(type: ItemType) {
    return this.items.where('type').equals(type).count();
  }

  /** Number of items of a given type and their total size. */
  async usage(type: ItemType): Promise<CacheTypeUsage> {
    // Let Dexie bulk-read the metadata when supported. A cursor round trip
    // per item can overrun the dashboard deadline on Android WebView.
    const items = await this.items.where('type').equals(type).toArray();
    return {
      items: items.length,
      bytes: items.reduce((total, item) => total + (item.size || 0), 0),
    };
  }

  /**
   * Tries to get a cached item.
   * Note that a item that is in the process of being cached will not be returned.
   *
   * @param url
   * @returns
   */
  async get(url: string, _opts?: GetItemCacheOptions) {
    if (!this.caching[url]) {
      const item = await this.items.get({ url });
      if (item) {
        item.accessed += 1;
        await this.items.update(item.url!, {
          timestamp: Date.now(),
          accessed: item.accessed,
        });
      }
      return item;
    }
    return null;
  }

  async hasUrl(url: string) {
    // Check if we are caching the item.
    if (this.caching[url]) {
      return true;
    }

    // Check if the item  is not  already cached
    const item = await this.items.get({ url });
    if (item) {
      return true;
    }

    return false;
  }

  async set(
    url: string,
    type: ItemType,
    mimeType: string,
    opts: SetItemCacheOptions = { force: false }
  ) {
    // Check if we are already caching the item - if so, return that promise
    if (this.caching[url]) {
      return this.caching[url];
    }

    // Check if the item  is not  already cached
    const item = await this.items.get({ url });
    if (item) {
      if (!opts.force) {
        return;
      }
      // Don't delete the old cached data yet — defer until after the new
      // data is successfully fetched. This preserves stale cached content
      // when the device is offline and the fetch fails.
    }

    // Check if we need to delete old items (based on max amount)
    if (this.maxItems) {
      const count = await this.items.count();
      if (count >= this.maxItems) {
        const items = await this.items
          .orderBy('timestamp')
          .limit(count - this.maxItems + 1)
          .toArray();
        for (const item of items) {
          await this.del(item.url!);
        }
      }
    }

    const storeFilePromise = this.storeFile(url, type, mimeType, opts);
    this.caching[url] = storeFilePromise;

    return storeFilePromise
      .then(async (newItem) => {
        // If we had an old cached entry, clean up its file now that the new
        // data has been stored successfully.
        if (item && newItem && item.cachedUrl !== newItem.cachedUrl) {
          try {
            await this.integration.deleteFile(item.cachedUrl);
          } catch {
            // Best-effort cleanup — ignore errors
          }
        }
        return newItem;
      })
      .catch(async (err) => {
        // TODO: we should use the device logger instead of console.error
        console.error('Error caching file', redactDataUrl(url), err);

        // Only clean up if there was no pre-existing item we want to preserve.
        // When force-refreshing stale data, the old entry should be kept as
        // a fallback.
        if (!item) {
          try {
            const newItem = await this.items.get({ url });
            if (newItem) {
              await this.del(url);
            }
          } catch (err) {
            console.error('Error deleting item', redactDataUrl(url), err);
          }
        }

        throw err;
      })
      .finally(() => {
        delete this.caching[url];
      });
  }

  private async storeFile(
    url: string,
    type: ItemType,
    mimeType: string,
    opts?: StoreOptions
  ): Promise<ItemMetadata | undefined> {
    try {
      const { result, item: storageItem } = await this.integration.storeFile(
        url,
        { ...opts, type }
      );
      switch (result.code) {
        case 'SUCCESS':
          if (storageItem) {
            const { url: cachedUrl, size } = storageItem;
            if (!cachedUrl) {
              throw new Error('Cached url is null');
            }
            this.totalSize += size;

            const now = Date.now();
            const item: ItemMetadata = {
              timestamp: now,
              storedAt: now,
              size,
              accessed: 0,
              type,
              url,
              cachedUrl,
              mimeType,
            };
            // Use put instead of add to handle race conditions where the same
            // URL might be cached simultaneously from multiple sources
            await this.items.put(item);
            return item;
          }
          throw new Error(
            'Cache: Storage is missing item despite signaling success'
          );
        case 'FAILURE':
          switch (result.error) {
            case 'NOT_ENOUGH_SPACE':
              // TODO: we probably need a counter here to avoid infinite loops
              if (result.errMsg) {
                const requiredSpace = parseInt(result.errMsg);
                await this.freeSpace(requiredSpace, result.evictableUrls);
                return this.storeFile(url, type, mimeType, opts);
              } else {
                throw new Error('Not enough space, and no error message');
              }
            case 'NOT_FOUND':
              throw new Error('File not found');
            default:
              throw new Error(
                `Unhandled error ${result.error} ${result.errMsg}`
              );
          }
        default:
          throw new Error(`Unhandled result code ${result.code}`);
      }
    } catch (err) {
      console.error('Error caching file', redactDataUrl(url), err);
      throw err as Error;
    }
  }

  /**
   *
   * @param size The required extra size needed to make room for the new key.
   */
  private async freeSpace(size: number, evictableUrls?: string[]) {
    const count = await this.items.count();

    if (size <= 0) {
      return;
    }

    if (evictableUrls !== undefined) {
      const urls = new Set(evictableUrls);
      const candidates = await this.items
        .orderBy('timestamp')
        .filter((item) => urls.has(item.url))
        .toArray();
      if (candidates.reduce((bytes, item) => bytes + item.size, 0) < size) {
        throw new Error('Not enough eligible space to free');
      }
      let freedSpace = 0;
      for (const item of candidates) {
        await this.del(item.url);
        freedSpace += item.size;
        if (freedSpace >= size) return;
      }
      throw new Error('Could not free enough eligible space');
    }

    // TODO: it is possible to keep a totalSize counter and
    // keep it updated so that this slow getTotalSize is not needed more than
    // when initializing the cache.
    const totalSize = await this.getTotalSize();

    if (totalSize < size) {
      throw new Error('Not enough space to free');
    }

    // Iterate in chunks of 10, and free as much as needed
    const chunkSize = 10;
    let freedSpace = 0;
    const numChunks = Math.ceil(count / chunkSize);
    for (let chunk = 0; chunk < numChunks; chunk++) {
      const items = await this.items
        .orderBy('timestamp')
        .offset(chunk * chunkSize)
        .limit(chunkSize)
        .toArray();
      for (const item of items) {
        freedSpace += item.size;
        await this.del(item.url!);
        if (freedSpace >= size) {
          return;
        }
      }
    }

    throw new Error('Could not free enough space');
  }

  private async getTotalSize() {
    let totalSize = 0;
    const count = await this.items.count();

    // aggregate in chunks of 100 items
    const chunkSize = 100;
    const numChunks = Math.ceil(count / chunkSize);
    for (let chunk = 0; chunk < numChunks; chunk++) {
      const items = await this.items
        .orderBy('timestamp')
        .offset(chunk * chunkSize)
        .limit(chunkSize)
        .toArray();
      for (const item of items) {
        totalSize += item.size;
      }
    }
    return totalSize;
  }

  async del(key: string) {
    await this.integration.deleteFile(key);
    return this.items.delete(key);
  }

  async invalidate(key: string): Promise<void> {
    await this.items.delete(key);
    try {
      await this.integration.deleteFile(key);
    } catch (error) {
      console.error(
        'Cache: Failed to remove invalid file',
        redactDataUrl(key),
        error
      );
    }
  }

  /**
   * Clears every cached entry and all platform storage, including files that
   * are no longer represented by IndexedDB metadata.
   */
  async clean(): Promise<number> {
    const count = await this.items.count();
    await this.integration.deleteAllFiles();
    await this.items.clear();
    return count;
  }

  /**
   * Helper to clean the whole indexedDB.
   */
  private cleanIndexedDB() {
    // List all databases
    window.indexedDB.databases().then((dbList) => {
      dbList.forEach((dbInfo) => {
        // Delete each database
        if (dbInfo.name) {
          const deleteRequest = window.indexedDB.deleteDatabase(dbInfo.name);

          deleteRequest.onerror = () => {
            console.error(`Failed to delete database ${dbInfo.name}`);
          };

          deleteRequest.onsuccess = () => {
            console.log(`Successfully deleted database ${dbInfo.name}`);
          };
        }
      });
    });
  }
}

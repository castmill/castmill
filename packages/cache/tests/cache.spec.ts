/* oxlint-disable no-unused-expressions */
/// <reference types="node" />

import 'fake-indexeddb/auto';

import { describe, it, expect, vi } from 'vitest';

import { Cache, ItemType } from '../src/cache';
import { StorageIntegration, StorageItem } from '../src/storage.integration';
import { StorageMockup } from './storage.mockup';

describe('Cache', () => {
  it.each([
    { evictableUrls: [] },
    { evictableUrls: ['https://example.com/missing'] },
  ])(
    'does not evict unrelated entries when scoped capacity candidates cannot free space: %j',
    async ({ evictableUrls }) => {
      const kept = 'https://example.com/kept';
      const incoming = 'https://example.com/new';
      const storage = new StorageMockup({ [kept]: 'retained offline content' });
      const cache = new Cache(
        storage,
        `scoped-eviction-${evictableUrls.length}`,
        10
      );
      try {
        await cache.set(kept, ItemType.Code, 'text/javascript');
        const remove = vi.spyOn(storage, 'deleteFile');
        vi.spyOn(storage, 'storeFile').mockResolvedValue({
          result: {
            code: 'FAILURE',
            error: 'NOT_ENOUGH_SPACE',
            errMsg: '1',
            evictableUrls,
          },
        });
        await expect(
          cache.set(incoming, ItemType.Media, 'image/jpeg')
        ).rejects.toThrow('Not enough eligible space to free');
        expect(remove).not.toHaveBeenCalled();
        expect(await cache.items.get(kept)).toBeDefined();
      } finally {
        cache.close();
      }
    }
  );

  it('should return undefined for a non-cached item', async () => {
    const storage = new StorageMockup({});
    const cache = new Cache(storage, 'test', 10);

    const item = await cache.get('some-url');
    expect(item).to.be.undefined;
  });

  it('should return cached item', async () => {
    const url = 'https://example.com/code.js';
    const storage = new StorageMockup({
      'https://example.com/code.js': 'const a = 1;',
    });
    const cache = new Cache(storage, 'test', 10);

    await cache.set(url, ItemType.Code, 'text/javascript');

    const item = await cache.get(url);

    expect(item).to.have.property('url', url);
    expect(item).to.have.property('type', ItemType.Code);
    expect(item).to.have.property('accessed', 1);
    expect(item).to.have.property('mimeType', 'text/javascript');
    expect(item).to.have.property('size', 12);
  });

  it.each([ItemType.Media, ItemType.Code, ItemType.Data])(
    'forwards download options to storage: %s',
    async (type) => {
      const url = 'https://example.com/resource';
      const storage = new StorageMockup({ [url]: 'content' });
      const store = vi.spyOn(storage, 'storeFile');
      const cache = new Cache(storage, `test-options-${type}`, 10);
      await cache.set(url, type, 'application/octet-stream', {
        force: false,
        headers: { Authorization: 'Bearer test-token' },
      });
      expect(store).toHaveBeenCalledWith(url, {
        force: false,
        headers: { Authorization: 'Bearer test-token' },
        type,
      });
    }
  );

  it('should list cached items', async () => {
    const url = 'https://example.com/code.js';

    const filesFixture: { [index: string]: string } = {};
    for (let i = 0; i < 10; i++) {
      filesFixture[`${url}${i}`] = 'const a = 1;';
    }

    const storage = new StorageMockup(filesFixture);
    const cache = new Cache(storage, 'test-items', 10);

    for (let i = 0; i < 10; i++) {
      await cache.set(`${url}${i}`, ItemType.Code, 'text/javascript');
    }

    const items = await cache.list(ItemType.Code);
    expect(items).to.have.length(10);
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      expect(item).to.have.property('url', `${url}${i}`);
      expect(item).to.have.property('type', ItemType.Code);
      expect(item).to.have.property('accessed', 0);
      expect(item).to.have.property('mimeType', 'text/javascript');
      expect(item).to.have.property('size', 12);
    }
  });

  it('sums items and bytes per type', async () => {
    const storage = new StorageMockup({
      'https://example.com/a.js': 'const a = 1;',
      'https://example.com/b.js': 'const b = 22;',
      'https://example.com/data.json': '{}',
    });
    const cache = new Cache(storage, 'test-usage', 10);
    await cache.set(
      'https://example.com/a.js',
      ItemType.Code,
      'text/javascript'
    );
    await cache.set(
      'https://example.com/b.js',
      ItemType.Code,
      'text/javascript'
    );
    await cache.set(
      'https://example.com/data.json',
      ItemType.Data,
      'application/json'
    );

    const openCursor = vi.spyOn(IDBIndex.prototype, 'openCursor');
    try {
      expect(await cache.usage(ItemType.Code)).toEqual({ items: 2, bytes: 25 });
      expect(await cache.usage(ItemType.Data)).toEqual({ items: 1, bytes: 2 });
      expect(await cache.usage(ItemType.Media)).toEqual({ items: 0, bytes: 0 });
      expect(openCursor).not.toHaveBeenCalled();
    } finally {
      openCursor.mockRestore();
      cache.close();
    }
  });

  it('should delete cached items', async () => {
    const url = 'https://example.com/data';

    const filesFixture: { [index: string]: string } = {};
    for (let i = 0; i < 10; i++) {
      filesFixture[`${url}${i}`] = '{ "foo" : "bar" }';
    }

    const storage = new StorageMockup(filesFixture);
    const cache = new Cache(storage, 'test-delete', 10);

    for (let i = 0; i < 10; i++) {
      await cache.set(`${url}${i}`, ItemType.Data, 'application/json');
    }

    await cache.del(`${url}3`);

    const items = await cache.list(ItemType.Data);
    expect(items).to.have.length(9);
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      expect(item).to.have.property(
        'url',
        i < 3 ? `${url}${i}` : `${url}${i + 1}`
      );
      expect(item).to.have.property('type', 'data');
      expect(item).to.have.property('accessed', 0);
      expect(item).to.have.property('mimeType', 'application/json');
      expect(item).to.have.property('size', 17);
    }
  });

  it('forgets invalid media even if removing its missing native file fails', async () => {
    const url = 'https://example.com/video.mp4';
    const storage = new StorageMockup({ [url]: 'video' });
    const cache = new Cache(storage, 'test-invalid-media', 10);
    await cache.init();
    await cache.set(url, ItemType.Media, 'video/mp4');
    const remove = vi
      .spyOn(storage, 'deleteFile')
      .mockRejectedValueOnce(new Error('Native file not found'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await cache.invalidate(url);
      expect(await cache.get(url)).toBeUndefined();
      expect(remove).toHaveBeenCalledWith(url);
      expect(log).toHaveBeenCalledWith(
        'Cache: Failed to remove invalid file',
        url,
        expect.any(Error)
      );
      expect(await cache.set(url, ItemType.Media, 'video/mp4')).toBeDefined();
    } finally {
      log.mockRestore();
      cache.close();
    }
  });

  /*
  it("should ignore update item if setting existing item", async () => {
    const url = "https://example.com/code.js";
    const storage = new StorageMockup();
    const cache = new Cache(storage, "test-update", 10);

    await cache.set(
      url,
      ItemType.Code,
      "text/javascript",
      "const a = 1;"
    );

    await cache.set(
      url,
      ItemType.Code,
      "text/javascript",
      "const a = 2;"
    );

    const item = await cache.get(url);
  });
  */

  it('should increment the accessed counter and timestamp when getting item', async () => {
    const url = 'https://example.com/code.js';
    const storage = new StorageMockup({
      [url]: 'const a = 1;',
    });
    const cache = new Cache(storage, 'test-access', 10);

    await cache.set(url, ItemType.Code, 'text/javascript');

    for (let i = 1; i < 42; i++) {
      const item = await cache.get(url);
      expect(item).to.have.property('accessed', i);
      // expect(item).to.have.property("timestamp", 1); // we need fake timers to test for timestamps
    }
  });

  it('updates the access time on reads but keeps the download time', async () => {
    const url = 'https://example.com/data.json';
    const storage = new StorageMockup({ [url]: '{}' });
    const cache = new Cache(storage, 'test-stored-at', 10);
    const now = vi.spyOn(Date, 'now');

    try {
      now.mockReturnValue(1_000);
      await cache.set(url, ItemType.Data, 'application/json');
      now.mockReturnValue(2_000);
      const read = await cache.get(url);
      expect(read).toMatchObject({ timestamp: 1_000, storedAt: 1_000 });
      expect(await cache.items.get(url)).toMatchObject({
        timestamp: 2_000,
        storedAt: 1_000,
      });

      now.mockReturnValue(3_000);
      await cache.set(url, ItemType.Data, 'application/json', { force: true });
      expect(await cache.items.get(url)).toMatchObject({
        timestamp: 3_000,
        storedAt: 3_000,
      });
    } finally {
      now.mockRestore();
    }
  });

  it('should remove older cached items if the cache is full (maxItems)', async () => {
    const url = 'https://example.com/code.js';
    const filesFixture: { [index: string]: string } = {};
    for (let i = 0; i < 13; i++) {
      filesFixture[`${url}${i}`] = 'const a = 1;';
    }

    const storage = new StorageMockup(filesFixture);
    const deleteFileSpy = vi.spyOn(storage, 'deleteFile');
    const cache = new Cache(storage, 'test-max-items', 10);

    for (let i = 0; i < 10; i++) {
      await cache.set(`${url}${i}`, ItemType.Code, 'text/javascript');
    }

    expect(await cache.list(ItemType.Code)).to.have.length(10);

    await cache.set(`${url}10`, ItemType.Code, 'text/javascript');
    await cache.set(`${url}11`, ItemType.Code, 'text/javascript');
    await cache.set(`${url}12`, ItemType.Code, 'text/javascript');

    const items = await cache.list(ItemType.Code);

    expect(items).to.have.length(10);
    const removed = [`${url}0`, `${url}1`, `${url}2`];
    for (let i = 0; i < items.length; i++) {
      const url = items[i]?.url;
      const isRemoved = removed.includes(url!);
      expect(isRemoved).to.be.false;
    }
    expect(deleteFileSpy).toHaveBeenCalledTimes(3);
  });
  it('should preserve old cached data when force-refresh fails (stale fallback)', async () => {
    const url = 'https://example.com/data.json';
    const initialData = '{ "foo": "bar" }';

    const filesFixture: { [index: string]: string } = {
      [url]: initialData,
    };

    const storage = new StorageMockup(filesFixture);
    const cache = new Cache(storage, 'test-stale-fallback', 10);

    // Cache the initial data
    const item = await cache.set(url, ItemType.Data, 'application/json');
    expect(item).toBeDefined();

    const cachedUrl = item!.cachedUrl;

    // Now remove the fixture so the next fetch will fail
    delete filesFixture[url];

    // Force-refresh should fail but the old entry should still be preserved
    await expect(
      cache.set(url, ItemType.Data, 'application/json', { force: true })
    ).rejects.toThrow();

    // The original cached entry should still be in the cache
    const preserved = await cache.get(url);
    expect(preserved).toBeDefined();
    expect(preserved!.cachedUrl).toBe(cachedUrl);
  });

  it('should clean up old file after successful force-refresh', async () => {
    const url = 'https://example.com/data.json';
    const initialData = '{ "version": 1 }';
    const updatedData = '{ "version": 2 }';

    const filesFixture: { [index: string]: string } = {
      [url]: initialData,
    };

    const storage = new StorageMockup(filesFixture);
    const deleteFileSpy = vi.spyOn(storage, 'deleteFile');
    const cache = new Cache(storage, 'test-force-cleanup', 10);

    // Cache the initial data
    const oldItem = await cache.set(url, ItemType.Data, 'application/json');
    expect(oldItem).toBeDefined();
    const oldCachedUrl = oldItem!.cachedUrl;

    // Update the fixture data
    filesFixture[url] = updatedData;

    // Force-refresh should succeed and clean up the old file
    const newItem = await cache.set(url, ItemType.Data, 'application/json', {
      force: true,
    });
    expect(newItem).toBeDefined();
    expect(newItem!.cachedUrl).not.toBe(oldCachedUrl);

    // The old cached file should have been deleted
    expect(deleteFileSpy).toHaveBeenCalledWith(oldCachedUrl);
  });

  it('should not delete pre-existing item on cache error', async () => {
    const url = 'https://example.com/data.json';
    const initialData = '{ "foo": "bar" }';

    const filesFixture: { [index: string]: string } = {
      [url]: initialData,
    };

    const storage = new StorageMockup(filesFixture);
    const cache = new Cache(storage, 'test-no-delete-on-error', 10);

    // First, cache the item successfully
    await cache.set(url, ItemType.Data, 'application/json');

    // Verify it's cached
    const item = await cache.get(url);
    expect(item).toBeDefined();

    // Remove fixture to simulate network failure on force-refresh
    delete filesFixture[url];

    // Force-refresh should fail
    await expect(
      cache.set(url, ItemType.Data, 'application/json', { force: true })
    ).rejects.toThrow();

    // The item should still be in the cache (not deleted)
    const preserved = await cache.get(url);
    expect(preserved).toBeDefined();
    expect(preserved!.mimeType).toBe('application/json');
  });

  it('should delete new entry on cache error when no pre-existing item', async () => {
    const url = 'https://example.com/missing.json';

    // Create a storage that will fail on storeFile
    const storage = {
      init: vi.fn(),
      listFiles: async () => [],
      storeFile: vi.fn().mockRejectedValue(new Error('Network error')),
      deleteFile: vi.fn(),
      retrieveFile: vi.fn(),
      deleteAllFiles: vi.fn(),
      close: vi.fn(),
    } as unknown as StorageIntegration;

    const cache = new Cache(storage, 'test-delete-on-error-no-existing', 10);

    // There is no pre-existing item, so cache.set should fail and clean up
    await expect(
      cache.set(url, ItemType.Data, 'application/json')
    ).rejects.toThrow();
  });

  it('should remove older cached items if the cache is full (maxSize)', () => {});
  it('should not download the same file again if already in the process of caching', () => {});

  it('should clear the cache', async () => {});

  it('should remove items from integration that are not in the cache', async () => {
    const url = 'https://example.com/code.js';
    const storage = {
      init: vi.fn(),
      listFiles: async () => [{ url, size: 12 }],
      deleteFile: vi.fn(),
    } as unknown as StorageIntegration;

    const cache = new Cache(storage, 'test-remove', 10);
    await cache.init();

    expect(storage.deleteFile).toHaveBeenCalledWith(url);
  });

  it('should remove every unreferenced integration file during reconciliation', async () => {
    const files = [
      { url: 'content://cache/orphan-1', size: 12 },
      { url: 'content://cache/orphan-2', size: 24 },
    ];
    const storage = {
      init: vi.fn(),
      listFiles: vi.fn().mockResolvedValue(files),
      deleteFile: vi.fn().mockResolvedValue(undefined),
    } as unknown as StorageIntegration;

    const cache = new Cache(storage, 'test-remove-all-orphans', 10);
    await cache.init();

    expect(storage.deleteFile).toHaveBeenCalledTimes(2);
    expect(storage.deleteFile).toHaveBeenCalledWith(files[0].url);
    expect(storage.deleteFile).toHaveBeenCalledWith(files[1].url);
  });

  it('should keep items whose files the integration moved', async () => {
    const url = 'https://example.com/movie.mp4';
    const oldCachedUrl = 'https://localhost/_capacitor_file_/Documents/a.mp4';
    const newCachedUrl = 'https://localhost/_capacitor_file_/files/a.mp4';
    const storage = {
      init: vi.fn(),
      listFiles: vi.fn().mockResolvedValue([{ url: newCachedUrl, size: 12 }]),
      retrieveFile: vi.fn().mockResolvedValue(newCachedUrl),
      deleteFile: vi.fn().mockResolvedValue(undefined),
    } as unknown as StorageIntegration;
    const cache = new Cache(storage, 'test-relocated-files', 10);
    try {
      await cache.items.put({
        url,
        cachedUrl: oldCachedUrl,
        size: 12,
        timestamp: Date.now(),
        accessed: 0,
        type: ItemType.Media,
        mimeType: 'video/mp4',
      });

      await cache.init();

      expect(storage.retrieveFile).toHaveBeenCalledWith(url);
      expect(storage.deleteFile).not.toHaveBeenCalled();
      expect((await cache.items.get(url))?.cachedUrl).toBe(newCachedUrl);
    } finally {
      cache.close();
    }
  });

  it('should keep items whose files the integration cannot inspect yet', async () => {
    const url = 'https://example.com/movie.mp4';
    const cachedUrl = 'https://localhost/_capacitor_file_/Documents/a.mp4';
    const storage = {
      init: vi.fn(),
      listFiles: vi.fn().mockResolvedValue([]),
      retrieveFile: vi.fn().mockResolvedValue(undefined),
      canVerifyFile: vi.fn().mockReturnValue(false),
      deleteFile: vi.fn().mockResolvedValue(undefined),
    } as unknown as StorageIntegration;
    const cache = new Cache(storage, 'test-unverifiable-files', 10);
    try {
      await cache.items.put({
        url,
        cachedUrl,
        size: 12,
        timestamp: Date.now(),
        accessed: 0,
        type: ItemType.Media,
        mimeType: 'video/mp4',
      });

      await cache.init();

      expect(storage.canVerifyFile).toHaveBeenCalledWith(cachedUrl);
      expect(storage.deleteFile).not.toHaveBeenCalled();
      expect((await cache.items.get(url))?.cachedUrl).toBe(cachedUrl);
    } finally {
      cache.close();
    }
  });

  it('should start when an unreferenced native file cannot be deleted', async () => {
    const orphan = { url: 'content://cache/already-gone', size: 12 };
    const storage = {
      init: vi.fn(),
      listFiles: vi.fn().mockResolvedValue([orphan]),
      deleteFile: vi.fn().mockRejectedValue(new Error('already absent')),
    } as unknown as StorageIntegration;
    const cache = new Cache(storage, 'test-failed-orphan-cleanup', 10);

    await expect(cache.init()).resolves.toBeUndefined();
    expect(storage.deleteFile).toHaveBeenCalledWith(orphan.url);
  });

  it.each(['unreferenced', 'missing metadata'])(
    'redacts cached configuration when %s cleanup fails',
    async (scenario) => {
      const sourceUrl = 'https://example.com/devices/1/channels';
      const cachedUrl = `data:application/json;charset=utf-8;castmill-revision=1,${encodeURIComponent('{"data":"private-configuration"}')}`;
      const storage = new StorageMockup({});
      const cache = new Cache(storage, `test-redacted-cleanup-${scenario}`, 10);
      const failure = new Error('Key/value persistence failed');
      const remove = vi.spyOn(storage, 'deleteFile').mockRejectedValue(failure);
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});

      try {
        if (scenario === 'unreferenced') {
          storage.files[sourceUrl] = { url: cachedUrl, size: 32 };
        } else {
          await cache.items.put({
            url: sourceUrl,
            cachedUrl,
            size: 32,
            timestamp: Date.now(),
            accessed: 0,
            type: ItemType.Data,
            mimeType: 'application/json',
          });
        }

        await expect(cache.init()).resolves.toBeUndefined();
        expect(remove).toHaveBeenCalledWith(cachedUrl);
        expect(log).toHaveBeenCalledWith(
          scenario === 'unreferenced'
            ? 'Cache: Failed to delete unreferenced file'
            : 'Cache: Failed to delete file with missing integration metadata',
          'data:[redacted]',
          failure
        );
        expect(JSON.stringify(log.mock.calls)).not.toContain(
          'private-configuration'
        );
      } finally {
        log.mockRestore();
        cache.close();
      }
    }
  );

  it('should rebuild corrupt IndexedDB metadata and clean native orphans', async () => {
    const orphan = { url: 'content://cache/orphan', size: 12 };
    const storage = {
      init: vi.fn(),
      listFiles: vi.fn().mockResolvedValue([orphan]),
      deleteFile: vi.fn().mockResolvedValue(undefined),
    } as unknown as StorageIntegration;
    const cache = new Cache(storage, 'test-corrupt-indexed-db', 10);
    vi.spyOn(cache.items, 'toArray').mockRejectedValueOnce(
      new DOMException('Database is corrupt', 'UnknownError')
    );

    await expect(cache.init()).resolves.toBeUndefined();

    expect(storage.deleteFile).toHaveBeenCalledWith(orphan.url);
    expect(await cache.list(ItemType.Media)).toEqual([]);
  });

  it('should evict cached files and retry after native storage is full', async () => {
    const oldUrl = 'https://example.com/old.mp4';
    const newUrl = 'https://example.com/new.mp4';
    let full = false;
    const files = new Map<string, StorageItem>();
    const storage = {
      init: vi.fn(),
      listFiles: vi.fn(async () => Array.from(files.values())),
      storeFile: vi.fn(async (url: string) => {
        if (url === newUrl && !full) {
          full = true;
          return {
            result: {
              code: 'FAILURE',
              error: 'NOT_ENOUGH_SPACE',
              errMsg: '12',
            },
          };
        }
        const item = {
          url: `content://cache/${encodeURIComponent(url)}`,
          size: 12,
        };
        files.set(url, item);
        return { result: { code: 'SUCCESS' }, item };
      }),
      deleteFile: vi.fn(async (url: string) => {
        files.delete(url);
      }),
    } as unknown as StorageIntegration;
    const cache = new Cache(storage, 'test-native-full', 10);
    await cache.init();
    await cache.set(oldUrl, ItemType.Media, 'media/*');

    const item = await cache.set(newUrl, ItemType.Media, 'media/*');

    expect(item?.url).toBe(newUrl);
    expect(storage.deleteFile).toHaveBeenCalledWith(oldUrl);
    expect(storage.storeFile).toHaveBeenCalledTimes(3);
    expect(await cache.get(oldUrl)).toBeUndefined();
  });

  it('should remove items from cache that are not in the integration', async () => {
    const url = 'https://example.com/code.js';
    const storage = {
      init: vi.fn(),
      listFiles: async () => [],
      storeFile: vi.fn().mockResolvedValue({
        result: {
          code: 'SUCCESS',
        },
        item: { url, size: 12 },
      }),
      deleteFile: vi.fn(),
    } as unknown as StorageIntegration;

    const cache = new Cache(storage, 'test-remove', 10);
    await cache.init();

    // set the item in the cache. The mocked integration will not store it
    await cache.set(url, ItemType.Code, 'text/javascript');

    const items = await cache.list(ItemType.Code);
    expect(items).to.have.length(1);

    // Trigger the init again. The cache should now detect that the item is not in the integration and remove it from the cache.
    await cache.init();

    // The item should be removed from the cache
    const items2 = await cache.list(ItemType.Code);
    expect(items2).to.have.length(0);
    expect(storage.deleteFile).toHaveBeenCalledWith(url);
  });

  it('should clear all metadata and platform files, including orphans', async () => {
    const dataUrl = 'https://example.com/data.json';
    const codeUrl = 'https://example.com/widget.js';
    const mediaUrl = 'https://example.com/movie.mp4';
    const storage = new StorageMockup({
      [dataUrl]: '{}',
      [codeUrl]: 'export {}',
      [mediaUrl]: 'media',
    });
    const deleteAllFilesSpy = vi.spyOn(storage, 'deleteAllFiles');
    const cache = new Cache(storage, 'test-clean-all', 10);
    await cache.init();
    await cache.set(dataUrl, ItemType.Data, 'application/json');
    await cache.set(codeUrl, ItemType.Code, 'text/javascript');
    await cache.set(mediaUrl, ItemType.Media, 'media/*');
    storage.files['content://cache/orphan'] = {
      url: 'content://cache/orphan',
      size: 10,
    };

    await expect(cache.clean()).resolves.toBe(3);

    expect(deleteAllFilesSpy).toHaveBeenCalledOnce();
    expect(storage.files).toEqual({});
    await expect(cache.count(ItemType.Data)).resolves.toBe(0);
    await expect(cache.count(ItemType.Code)).resolves.toBe(0);
    await expect(cache.count(ItemType.Media)).resolves.toBe(0);
  });

  it('should retain metadata when clearing platform storage fails', async () => {
    const url = 'https://example.com/movie.mp4';
    const storage = new StorageMockup({ [url]: 'media' });
    const cache = new Cache(storage, 'test-clean-storage-failure', 10);
    await cache.init();
    await cache.set(url, ItemType.Media, 'media/*');
    vi.spyOn(storage, 'deleteAllFiles').mockRejectedValue(
      new Error('Storage unavailable')
    );

    await expect(cache.clean()).rejects.toThrow('Storage unavailable');
    await expect(cache.get(url)).resolves.toMatchObject({ url });
  });
});

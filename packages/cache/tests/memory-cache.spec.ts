import { afterEach, describe, expect, it, vi } from 'vitest';
import { ItemType } from '../src/cache';
import { MemoryCache } from '../src/memory-cache';
import { ResourceManager } from '../src/resource-manager';
import { StorageMockup } from './storage.mockup';

describe('MemoryCache', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('starts and caches resources without opening IndexedDB', async () => {
    vi.stubGlobal('indexedDB', undefined);
    const url = 'https://castmill.test/channels';
    const storage = new StorageMockup({ [url]: '{"data":[]}' });
    const cache = new MemoryCache(storage);

    await cache.init();
    const item = await cache.set(url, ItemType.Data, 'application/json', {
      force: true,
      headers: { Authorization: '******' },
    });
    expect(item?.cachedUrl).toMatch(/^blob:/);
    expect((await cache.get(url))?.cachedUrl).toBe(item?.cachedUrl);
    expect(await cache.count(ItemType.Data)).toBe(1);
    expect(await cache.list(ItemType.Data)).toHaveLength(1);
    expect(await cache.clean()).toBe(1);
    expect(await cache.get(url)).toBeUndefined();
  });

  it('restores native media from the storage map without persisting data', async () => {
    const media = 'https://castmill.test/medias/1/video.mp4';
    const data = 'https://castmill.test/channels';
    const storage = new StorageMockup({ [data]: '{"data":[]}' });
    storage.files[media] = {
      url: 'http://127.0.0.1:9080/castmill-cache/video.mp4',
      size: 5,
      sourceUrl: media,
    };
    const cache = new MemoryCache(storage);
    await cache.init();
    expect((await cache.get(media))?.type).toBe(ItemType.Media);
    await cache.set(data, ItemType.Data, 'application/json');

    const restoredStorage = new StorageMockup({});
    restoredStorage.files[media] = storage.files[media];
    const restored = new MemoryCache(restoredStorage);
    await restored.init();
    expect((await restored.get(media))?.cachedUrl).toBe(
      storage.files[media].url
    );
    expect(await restored.get(data)).toBeUndefined();
  });

  it('restores typed data and code entries with their download time', async () => {
    const data = 'https://castmill.test/channels';
    const code = 'https://castmill.test/widget.js';
    const storage = new StorageMockup({});
    storage.files[data] = {
      url: 'blob:data',
      size: 2,
      sourceUrl: data,
      type: ItemType.Data,
      storedAt: 1234,
    };
    storage.files[code] = {
      url: 'blob:code',
      size: 3,
      sourceUrl: code,
      type: ItemType.Code,
    };
    const cache = new MemoryCache(storage);
    await cache.init();

    expect(await cache.get(data)).toMatchObject({
      cachedUrl: 'blob:data',
      type: ItemType.Data,
      mimeType: 'application/json',
      storedAt: 1234,
    });
    const restoredCode = await cache.get(code);
    expect(restoredCode).toMatchObject({
      type: ItemType.Code,
      mimeType: 'text/javascript',
    });
    expect(restoredCode).not.toHaveProperty('storedAt');
    expect(await cache.count(ItemType.Code)).toBe(1);
  });

  it('optionally resolves evicted URLs on access and deletes by source URL', async () => {
    const url = 'https://castmill.test/data';
    const storage = new StorageMockup({ [url]: 'data' });
    const cache = new MemoryCache(storage, 1000, true);
    await cache.init();
    await cache.set(url, ItemType.Data, 'text/plain');
    const retrieve = vi
      .spyOn(storage, 'retrieveFile')
      .mockResolvedValue('blob:reloaded');
    expect((await cache.get(url))?.cachedUrl).toBe('blob:reloaded');
    expect(retrieve).toHaveBeenCalledWith(url);
    const remove = vi.spyOn(storage, 'deleteFile').mockResolvedValue();
    await cache.del(url);
    expect(remove).toHaveBeenCalledWith(url);
    await cache.set(url, ItemType.Data, 'text/plain');
    await cache.invalidate(url);
    expect(remove).toHaveBeenLastCalledWith(url);
  });

  it('drops metadata for evicted session-only resources when URL resolution is enabled', async () => {
    const url = 'https://castmill.test/data';
    const storage = new StorageMockup({ [url]: 'data' });
    const cache = new MemoryCache(storage, 1000, true);
    await cache.init();
    await cache.set(url, ItemType.Data, 'text/plain');
    vi.spyOn(storage, 'retrieveFile').mockResolvedValue(undefined);
    expect(await cache.get(url)).toBeUndefined();
    expect(await cache.hasUrl(url)).toBe(false);
  });

  it.each(['del', 'invalidate', 'clean'] as const)(
    'does not resurrect an entry removed by %s during URL resolution',
    async (operation) => {
      const url = 'https://castmill.test/data';
      const storage = new StorageMockup({ [url]: 'data' });
      const cache = new MemoryCache(storage, 1000, true);
      await cache.init();
      await cache.set(url, ItemType.Data, 'text/plain');
      let resolve!: (url: string) => void;
      vi.spyOn(storage, 'retrieveFile').mockReturnValueOnce(
        new Promise((done) => (resolve = done))
      );

      const read = cache.get(url);
      await cache[operation](url);
      resolve('blob:deleted');

      expect(await read).toBeUndefined();
      expect(await cache.hasUrl(url)).toBe(false);
      expect(await cache.count(ItemType.Data)).toBe(0);
    }
  );

  it('returns pending-write status if a refresh starts during URL resolution', async () => {
    const url = 'https://castmill.test/data';
    const storage = new StorageMockup({ [url]: 'data' });
    const cache = new MemoryCache(storage, 1000, true);
    await cache.init();
    const previous = await cache.set(url, ItemType.Data, 'text/plain');
    let resolve!: (url: string | void) => void;
    vi.spyOn(storage, 'retrieveFile').mockReturnValueOnce(
      new Promise((done) => (resolve = done))
    );
    let finish!: () => void;
    vi.spyOn(storage, 'storeFile').mockImplementationOnce(
      () =>
        new Promise((done) => {
          finish = () =>
            done({
              result: { code: 'SUCCESS' },
              item: { url: 'blob:refreshed', size: 4 },
            });
        })
    );

    const read = cache.get(url);
    const refresh = cache.set(url, ItemType.Data, 'text/plain', {
      force: true,
    });
    resolve(undefined);

    expect(await read).toBeNull();
    expect(await cache.list(ItemType.Data)).toEqual([previous]);
    finish();
    await refresh;
  });

  it.each(['blob:stale', undefined])(
    'does not overwrite or delete refreshed metadata after resolving %s',
    async (resolvedUrl) => {
      const url = 'https://castmill.test/data';
      const storage = new StorageMockup({ [url]: 'data' });
      const cache = new MemoryCache(storage, 1000, true);
      await cache.init();
      await cache.set(url, ItemType.Data, 'text/plain');
      let resolve!: (url: string | void) => void;
      vi.spyOn(storage, 'retrieveFile').mockReturnValueOnce(
        new Promise((done) => (resolve = done))
      );

      const read = cache.get(url);
      const refreshed = await cache.set(url, ItemType.Data, 'text/plain', {
        force: true,
      });
      resolve(resolvedUrl);

      expect(await read).toBeUndefined();
      expect(await cache.list(ItemType.Data)).toEqual([refreshed]);
    }
  );

  it('keeps a previous entry when a forced refresh fails', async () => {
    const url = 'https://castmill.test/data';
    const storage = new StorageMockup({ [url]: 'old' });
    const cache = new MemoryCache(storage);
    await cache.init();
    const previous = await cache.set(url, ItemType.Data, 'text/plain');
    const store = vi
      .spyOn(storage, 'storeFile')
      .mockRejectedValueOnce(new Error('Network unavailable'));

    await expect(
      cache.set(url, ItemType.Data, 'text/plain', { force: true })
    ).rejects.toThrow('Network unavailable');
    expect((await cache.get(url))?.cachedUrl).toBe(previous?.cachedUrl);
    expect(store).toHaveBeenCalledTimes(1);
  });

  it('keeps the download time on reads so stale data is refreshed', async () => {
    const url = 'https://castmill.test/playlists/1';
    const fixture: Record<string, string> = { [url]: '{"version":1}' };
    const cache = new MemoryCache(new StorageMockup(fixture));
    const resources = new ResourceManager(cache);
    await resources.init();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);

    expect(await resources.getData(url, 100)).toEqual({ version: 1 });
    now.mockReturnValue(1_050);
    expect((await cache.get(url))?.storedAt).toBe(1_000);
    expect((await cache.get(url))?.timestamp).toBe(1_050);
    expect(await resources.getData(url, 100)).toEqual({ version: 1 });

    fixture[url] = '{"version":2}';
    now.mockReturnValue(1_150);
    expect(await resources.getData(url, 100)).toEqual({ version: 2 });
  });

  it('resets the download time and recency on a forced refresh', async () => {
    const first = 'https://castmill.test/one';
    const second = 'https://castmill.test/two';
    const third = 'https://castmill.test/three';
    const storage = new StorageMockup({
      [first]: 'one',
      [second]: 'two',
      [third]: 'three',
    });
    const cache = new MemoryCache(storage, 2);
    await cache.init();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    await cache.set(first, ItemType.Data, 'text/plain');
    await cache.set(second, ItemType.Data, 'text/plain');
    now.mockReturnValue(2_000);
    await cache.set(first, ItemType.Data, 'text/plain', { force: true });

    expect((await cache.get(first))?.storedAt).toBe(2_000);
    await cache.set(third, ItemType.Data, 'text/plain');
    expect(await cache.get(second)).toBeUndefined();
    expect(await cache.get(first)).toBeDefined();
  });

  it('returns a snapshot that later reads do not mutate', async () => {
    const url = 'https://castmill.test/data';
    const cache = new MemoryCache(new StorageMockup({ [url]: 'data' }));
    await cache.init();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    await cache.set(url, ItemType.Data, 'text/plain');
    const read = await cache.get(url);
    now.mockReturnValue(2_000);
    await cache.get(url);

    expect(read).toMatchObject({ timestamp: 1_000, accessed: 0 });
    expect(await cache.get(url)).toMatchObject({
      timestamp: 2_000,
      storedAt: 1_000,
      accessed: 2,
    });
  });

  it('evicts the least recently read resource first', async () => {
    const first = 'https://castmill.test/one';
    const second = 'https://castmill.test/two';
    const third = 'https://castmill.test/three';
    const storage = new StorageMockup({
      [first]: 'one',
      [second]: 'two',
      [third]: 'three',
    });
    const cache = new MemoryCache(storage, 2);
    await cache.init();
    await cache.set(first, ItemType.Media, 'text/plain');
    await cache.set(second, ItemType.Media, 'text/plain');
    expect(await cache.get(first)).toBeDefined();

    await cache.set(third, ItemType.Media, 'text/plain');
    expect(await cache.get(first)).toBeDefined();
    expect(await cache.get(second)).toBeUndefined();
    expect(await cache.get(third)).toBeDefined();
  });

  it('keeps maxItems bounded when an evicted file cannot be deleted', async () => {
    const urls = ['a', 'b', 'c', 'd', 'e'].map(
      (name) => `https://castmill.test/${name}`
    );
    const storage = new StorageMockup(
      Object.fromEntries(urls.map((url) => [url, url]))
    );
    const cache = new MemoryCache(storage, 2);
    await cache.init();
    const first = await cache.set(urls[0], ItemType.Media, 'text/plain');
    await cache.set(urls[1], ItemType.Media, 'text/plain');
    const deleteFile = storage.deleteFile.bind(storage);
    vi.spyOn(storage, 'deleteFile').mockImplementation(async (cachedUrl) => {
      if (cachedUrl === first?.cachedUrl) throw new Error('removeFile failed');
      return deleteFile(cachedUrl);
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    for (const url of urls.slice(2)) {
      await expect(
        cache.set(url, ItemType.Media, 'text/plain')
      ).resolves.toBeDefined();
    }

    expect(await cache.count(ItemType.Media)).toBeLessThanOrEqual(2);
  });

  it('fetches channel JSON and widget code through memory-backed resources', async () => {
    vi.stubGlobal('indexedDB', undefined);
    const dataUrl = 'https://castmill.test/channels';
    const codeUrl = 'https://castmill.test/widgets/example.js';
    const storage = new StorageMockup({
      [dataUrl]: '{"data":[{"id":1}]}',
      [codeUrl]: 'export default 42',
    });
    const cache = new MemoryCache(storage);
    const resources = new ResourceManager(cache);
    await resources.init();

    expect(await resources.getData(dataUrl, 0)).toEqual({
      data: [{ id: 1 }],
    });
    expect((await cache.get(dataUrl))?.type).toBe(ItemType.Data);
    expect(
      (await resources.import<{ default: number }>(codeUrl))?.default
    ).toBe(42);
    expect((await cache.get(codeUrl))?.type).toBe(ItemType.Code);
    expect(await cache.count(ItemType.Code)).toBe(1);
  });

  it('allows a failed initialization to retry', async () => {
    const storage = new StorageMockup({});
    const init = vi
      .spyOn(storage, 'init')
      .mockRejectedValueOnce(new Error('Storage unavailable'));
    const cache = new MemoryCache(storage);
    await expect(cache.init()).rejects.toThrow('Storage unavailable');
    await cache.init();
    expect(init).toHaveBeenCalledTimes(2);
  });

  it('evicts the oldest resource and invalidates unavailable native files', async () => {
    const first = 'https://castmill.test/one';
    const second = 'https://castmill.test/two';
    const storage = new StorageMockup({ [first]: 'one', [second]: 'two' });
    const cache = new MemoryCache(storage, 1);
    await cache.init();
    await cache.set(first, ItemType.Media, 'text/plain');
    await cache.set(second, ItemType.Media, 'text/plain');
    expect(await cache.get(first)).toBeUndefined();
    expect(await cache.count(ItemType.Media)).toBe(1);
    await cache.invalidate(second);
    expect(await cache.get(second)).toBeUndefined();
    expect(await storage.listFiles()).toEqual([]);
  });

  it('evicts and retries when the native write rejects because storage is full', async () => {
    const first = 'https://castmill.test/medias/first';
    const second = 'https://castmill.test/medias/second';
    const third = 'https://castmill.test/medias/third';
    const storage = new StorageMockup({
      [first]: 'aaa',
      [second]: 'bbb',
      [third]: 'ccc',
    });
    const originalStore = storage.storeFile.bind(storage);
    const store = vi
      .spyOn(storage, 'storeFile')
      .mockImplementation(async (url) => {
        if (
          Object.values(storage.files).reduce(
            (sum, file) => sum + file.size,
            0
          ) +
            3 >
          6
        ) {
          throw { message: 'disk full' };
        }
        return originalStore(url);
      });
    const cache = new MemoryCache(storage, 2);
    await cache.init();
    await cache.set(first, ItemType.Media, 'video/mp4');
    await cache.set(second, ItemType.Media, 'video/mp4');

    const item = await cache.set(third, ItemType.Media, 'video/mp4');
    expect(item?.cachedUrl).toMatch(/^blob:/);
    expect(store.mock.calls.filter(([url]) => url === third)).toHaveLength(2);
    expect(await cache.get(first)).toBeUndefined();
    expect(await cache.get(second)).toBeDefined();
    expect(await cache.get(third)).toBeDefined();
    expect(await storage.listFiles()).toHaveLength(2);
  });

  it('bounds NOT_ENOUGH_SPACE retries to the number of evictable items', async () => {
    const first = 'https://castmill.test/first';
    const second = 'https://castmill.test/second';
    const third = 'https://castmill.test/third';
    const storage = new StorageMockup({ [first]: 'a', [second]: 'b' });
    const cache = new MemoryCache(storage);
    await cache.init();
    await cache.set(first, ItemType.Media, 'video/mp4');
    await cache.set(second, ItemType.Media, 'video/mp4');
    const store = vi.spyOn(storage, 'storeFile').mockResolvedValue({
      result: { code: 'FAILURE', error: 'NOT_ENOUGH_SPACE' },
    });

    await expect(cache.set(third, ItemType.Media, 'video/mp4')).rejects.toThrow(
      'NOT_ENOUGH_SPACE'
    );
    expect(store).toHaveBeenCalledTimes(3);
    expect(await cache.count(ItemType.Media)).toBe(0);
    expect(await storage.listFiles()).toHaveLength(0);
  });

  it('does not evict for unrelated write errors or unknown failure results', async () => {
    const first = 'https://castmill.test/first';
    const storage = new StorageMockup({ [first]: 'a' });
    const cache = new MemoryCache(storage);
    await cache.init();
    const previous = await cache.set(first, ItemType.Media, 'video/mp4');
    const deleteFile = vi.spyOn(storage, 'deleteFile');
    const store = vi
      .spyOn(storage, 'storeFile')
      .mockRejectedValueOnce(new Error('Network unavailable'))
      .mockResolvedValueOnce({
        result: { code: 'FAILURE', error: 'UNKNOWN', errMsg: 'disk full' },
      });

    await expect(
      cache.set('https://castmill.test/other', ItemType.Media, 'video/mp4')
    ).rejects.toThrow('Network unavailable');
    await expect(
      cache.set('https://castmill.test/other', ItemType.Media, 'video/mp4')
    ).rejects.toThrow('UNKNOWN');
    expect(store).toHaveBeenCalledTimes(2);
    expect(deleteFile).not.toHaveBeenCalled();
    expect((await cache.get(first))?.cachedUrl).toBe(previous?.cachedUrl);
  });

  it('preserves the previous file when a forced refresh cannot make room', async () => {
    const url = 'https://castmill.test/medias/video';
    const storage = new StorageMockup({ [url]: 'old' });
    const cache = new MemoryCache(storage);
    await cache.init();
    const previous = await cache.set(url, ItemType.Media, 'video/mp4');
    const store = vi
      .spyOn(storage, 'storeFile')
      .mockRejectedValue(
        Object.assign(new Error('No space left on device'), { code: 'ENOSPC' })
      );
    const deleteFile = vi.spyOn(storage, 'deleteFile');

    await expect(
      cache.set(url, ItemType.Media, 'video/mp4', { force: true })
    ).rejects.toThrow('No space left on device');
    expect(store).toHaveBeenCalledTimes(1);
    expect(deleteFile).not.toHaveBeenCalled();
    expect((await cache.get(url))?.cachedUrl).toBe(previous?.cachedUrl);
  });

  it('stops retrying when an eviction fails', async () => {
    const first = 'https://castmill.test/first';
    const storage = new StorageMockup({ [first]: 'a' });
    const cache = new MemoryCache(storage);
    await cache.init();
    await cache.set(first, ItemType.Media, 'video/mp4');
    const store = vi.spyOn(storage, 'storeFile').mockResolvedValue({
      result: { code: 'FAILURE', error: 'NOT_ENOUGH_SPACE' },
    });
    vi.spyOn(storage, 'deleteFile').mockRejectedValue(
      new Error('Native remove failed')
    );

    await expect(
      cache.set('https://castmill.test/second', ItemType.Media, 'video/mp4')
    ).rejects.toThrow('Native remove failed');
    expect(store).toHaveBeenCalledTimes(1);
    expect(await cache.get(first)).toBeDefined();
  });

  it('sums items and bytes per type in one consistent pass', async () => {
    const storage = new StorageMockup({});
    const urls = Array.from(
      { length: 5 },
      (_, i) => `https://castmill.test/medias/${i}.mp4`
    );
    urls.forEach((url, i) => {
      storage.files[url] = {
        url: `http://127.0.0.1:9080/castmill-cache/${i}.mp4`,
        size: 10 * (i + 1),
        sourceUrl: url,
      };
    });
    const cache = new MemoryCache(storage);
    await cache.init();

    // Reads move items to the end of the map; they must not change the totals.
    const [usage] = await Promise.all([
      cache.usage(ItemType.Media),
      cache.get(urls[0]),
      cache.get(urls[1]),
    ]);

    expect(usage).toEqual({ items: 5, bytes: 150 });
    expect(await cache.usage(ItemType.Data)).toEqual({ items: 0, bytes: 0 });
  });

  it('retains and releases URLs across resolved reads, races, and coalesced writes', async () => {
    const url = 'https://castmill.test/channels';
    const storage = new StorageMockup({ [url]: '{"ok":true}' });
    const pins = new Map<string, number>();
    const retainFile = vi.fn((cachedUrl: string) => {
      pins.set(cachedUrl, (pins.get(cachedUrl) ?? 0) + 1);
    });
    const releaseFile = vi.fn((cachedUrl: string) => {
      const next = (pins.get(cachedUrl) ?? 0) - 1;
      if (next > 0) pins.set(cachedUrl, next);
      else pins.delete(cachedUrl);
    });
    Object.assign(storage, { retainFile, releaseFile });
    const baseStore = storage.storeFile.bind(storage);
    vi.spyOn(storage, 'storeFile').mockImplementation(async (target, opts) => {
      const response = await baseStore(target, opts);
      if (opts?.retain && response.item?.url) {
        retainFile(response.item.url);
      }
      return response;
    });
    vi.spyOn(storage, 'retrieveFile').mockImplementation(
      async (target, opts) => {
        const cachedUrl = storage.files[target]?.url;
        if (opts?.retain && cachedUrl) {
          retainFile(cachedUrl);
        }
        return cachedUrl;
      }
    );

    const cache = new MemoryCache(storage, 1000, true);
    await cache.init();

    // Unretained write acquires and immediately releases its temporary pin.
    const initial = await cache.set(url, ItemType.Data, 'application/json');
    expect(pins.get(initial!.cachedUrl)).toBeUndefined();

    // Retained read pins once until cache.release() is called.
    const hit = await cache.get(url, { retain: true });
    expect(pins.get(hit!.cachedUrl)).toBe(1);
    cache.release(hit!.cachedUrl);
    expect(pins.get(hit!.cachedUrl)).toBeUndefined();

    // Coalesced writes grant one pin per retaining caller and zero to unretained callers.
    let finishStore!: () => void;
    vi.spyOn(storage, 'storeFile').mockImplementationOnce(
      (_target, opts) =>
        new Promise((done) => {
          finishStore = () => {
            if (opts?.retain) retainFile('blob:coalesced');
            done({
              result: { code: 'SUCCESS' },
              item: { url: 'blob:coalesced', size: 11 },
            });
          };
        })
    );
    const writeA = cache.set(url, ItemType.Data, 'application/json', {
      force: true,
      retain: true,
    });
    const writeB = cache.set(url, ItemType.Data, 'application/json', {
      force: true,
      retain: true,
    });
    const writeUnretained = cache.set(url, ItemType.Data, 'application/json', {
      force: true,
    });
    finishStore();
    const [itemA, itemB] = await Promise.all([writeA, writeB, writeUnretained]);
    expect(itemA?.cachedUrl).toBe('blob:coalesced');
    expect(itemB?.cachedUrl).toBe('blob:coalesced');
    expect(pins.get('blob:coalesced')).toBe(2);
    cache.release('blob:coalesced');
    expect(pins.get('blob:coalesced')).toBe(1);
    cache.release('blob:coalesced');
    expect(pins.get('blob:coalesced')).toBeUndefined();

    // Retained read invalidated during retrieveFile releases its pin instead of leaking.
    let finishRetrieve!: (resolved: string) => void;
    vi.spyOn(storage, 'retrieveFile').mockImplementationOnce(
      (_target, opts) =>
        new Promise((done) => {
          finishRetrieve = (resolved) => {
            if (opts?.retain) retainFile(resolved);
            done(resolved);
          };
        })
    );
    const invalidatedRead = cache.get(url, { retain: true });
    await cache.del(url);
    finishRetrieve('blob:orphaned');
    expect(await invalidatedRead).toBeUndefined();
    expect(pins.get('blob:orphaned')).toBeUndefined();

    // Retained read superseded by a pending write during retrieveFile also releases its pin.
    await cache.set(url, ItemType.Data, 'application/json', { force: true });
    let finishSupersededRetrieve!: (resolved: string) => void;
    vi.spyOn(storage, 'retrieveFile').mockImplementationOnce(
      (_target, opts) =>
        new Promise((done) => {
          finishSupersededRetrieve = (resolved) => {
            if (opts?.retain) retainFile(resolved);
            done(resolved);
          };
        })
    );
    let finishRefresh!: () => void;
    vi.spyOn(storage, 'storeFile').mockImplementationOnce(
      (_target, opts) =>
        new Promise((done) => {
          finishRefresh = () => {
            if (opts?.retain) retainFile('blob:next');
            done({
              result: { code: 'SUCCESS' },
              item: { url: 'blob:next', size: 2 },
            });
          };
        })
    );
    const supersededRead = cache.get(url, { retain: true });
    const pendingRefresh = cache.set(url, ItemType.Data, 'application/json', {
      force: true,
    });
    finishSupersededRetrieve('blob:superseded');
    expect(await supersededRead).toBeNull();
    expect(pins.get('blob:superseded')).toBeUndefined();
    finishRefresh();
    await pendingRefresh;
    expect(pins.size).toBe(0);

    // Direct MemoryCache (resolveCachedUrls = false) delegates retained gets to retainFile.
    const directCache = new MemoryCache(storage, 1000, false);
    await directCache.init();
    const directItem = await directCache.set(
      url,
      ItemType.Data,
      'application/json',
      { force: true }
    );
    const retainedDirect = await directCache.get(url, { retain: true });
    expect(pins.get(directItem!.cachedUrl)).toBe(1);
    directCache.release(retainedDirect!.cachedUrl);
    expect(pins.size).toBe(0);
  });
});

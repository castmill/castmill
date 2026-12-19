/* oxlint-disable no-unused-expressions */
import 'fake-indexeddb/auto';
import { describe, it, expect, vi } from 'vitest';

import { ResourceManager, urlOrigin } from '../src/resource-manager';
import type { CacheBackend } from '../src/cache-backend';
import { Cache, ItemType } from '../src/cache';
import { StorageMockup } from './storage.mockup';

import type { Mock } from 'vitest';

describe('ResourceManager', () => {
  beforeEach(() => {
    // Reset fetch mock to clear histories and restore default implementation
    vi.resetAllMocks();
  });

  it('reconciles stored URLs before reading cached code resources', async () => {
    const cache = new Cache(
      new StorageMockup({}),
      'test-resource-init-order',
      10
    );
    const init = vi.spyOn(cache, 'init');
    const list = vi.spyOn(cache, 'list');

    await new ResourceManager(cache).init();

    expect(init).toHaveBeenCalledOnce();
    expect(init.mock.invocationCallOrder[0]).toBeLessThan(
      list.mock.invocationCallOrder[0]
    );
    cache.close();
  });

  describe('code resources', () => {
    it.each(['file:///cached.js', 'blob:revoked'])(
      'resolves listed code from %s before comparing its contents',
      async (cachedUrl) => {
        const uri = 'https://example.com/code.js';
        const cache = {
          init: vi.fn(async () => undefined),
          list: vi.fn(async () => [{ url: uri, cachedUrl }]),
          get: vi.fn(async () => ({ url: uri, cachedUrl: 'blob:reloaded' })),
          set: vi.fn(),
        } as unknown as CacheBackend;
        const needsRefresh = vi.fn();
        const fetchMock = vi.fn(async (url: string) => {
          if (url !== uri && url !== 'blob:reloaded') {
            throw new Error('Unreadable cached URL');
          }
          return new Response('export const a = 1;');
        });
        const originalFetch = global.fetch;
        global.fetch = fetchMock as unknown as typeof fetch;
        try {
          await new ResourceManager(cache, { needsRefresh }).init();

          expect(cache.get).toHaveBeenCalledWith(uri);
          expect(fetchMock).toHaveBeenLastCalledWith(
            'blob:reloaded',
            expect.anything()
          );
          expect(cache.set).not.toHaveBeenCalled();
          expect(needsRefresh).not.toHaveBeenCalled();
        } finally {
          global.fetch = originalFetch;
        }
      }
    );

    it('should trigger refresh callback if code has been updated', async () => {
      const uri = 'https://app.castmill.com/static/js/doohv2/app.js';

      // We need to mock the fetch function as well as the StorageMockup
      // The reason is that the ResourceManager will issue a fetch to check if the
      // code has been updated, but the StorageMockup will read the actual code to store (without fetching it)
      const originalFetch = global.fetch;

      const setFetchMock = (code: string) => {
        global.fetch = vi.fn((url: string) =>
          url == uri
            ? Promise.resolve(
                new Response(code, {
                  status: 200,
                  headers: { 'Content-Type': 'text/javascript' },
                })
              )
            : originalFetch(url)
        ) as unknown as Mock;
      };

      const code1 = 'export const a = 1;';

      setFetchMock(code1);

      // Create a cache with the initial code
      const storage = new StorageMockup({
        [uri]: code1,
      });

      // Create a cache with the initial code
      const cache = new Cache(storage, 'test-resource', 10);
      let needsRefreshCalled = false;
      const manager = new ResourceManager(cache);

      await manager.init();

      // Get the code from the cache
      const { a } = await manager.import(uri);
      expect(a).to.be.eql(1);

      const code2 = 'export const a = 20;';
      setFetchMock(code2);

      const manager2 = new ResourceManager(cache, {
        needsRefresh: () => {
          needsRefreshCalled = true;
        },
      });

      await manager2.init();
      manager2.close();
      cache.close();

      // Check if the needsRefresh callback was called
      expect(needsRefreshCalled).to.be.true;

      global.fetch = originalFetch;
    });

    it('should cache code resources', async () => {
      const storage = new StorageMockup({
        'https://example.com/code.js': 'export const a = 1;',
      });
      const cache = new Cache(storage, 'test-code-resource', 10);
      const manager = new ResourceManager(cache);

      await manager.init();

      const uri = 'https://example.com/code.js';

      // Get from cache
      const { a } = await manager.import(uri);
      expect(a).to.be.eql(1);
    });

    it('starts with cached code when the server never responds', async () => {
      const uri = 'https://example.com/hanging-code.js';
      const storage = new StorageMockup({ [uri]: 'export const a = 1;' });
      const cache = new Cache(storage, 'test-hanging-code-resource', 10);
      const warmup = new ResourceManager(cache);
      await warmup.init();
      await warmup.import(uri);

      const originalFetch = global.fetch;
      global.fetch = vi.fn((url: string) =>
        url === uri ? new Promise<Response>(() => {}) : originalFetch(url)
      ) as unknown as typeof fetch;
      const needsRefresh = vi.fn();

      try {
        const manager = new ResourceManager(cache, {
          needsRefresh,
          codeRevalidationTimeoutMs: 20,
        });
        await manager.init();

        expect(global.fetch).toHaveBeenCalledWith(uri, expect.anything());
        const { a } = await manager.import(uri);
        expect(a).to.be.eql(1);
        expect(needsRefresh).not.toHaveBeenCalled();
      } finally {
        global.fetch = originalFetch;
        cache.close();
      }
    });
  });

  describe('data resources', () => {
    it('should get new data if freshness has expired', async () => {
      // Configure the Mockup to resolve with fresh data
      const uri = 'https://example.com/data.json';
      const initialData = JSON.stringify({ foo: 'initial' });
      const updatedData = JSON.stringify({ foo: 'updated' });

      const filesFixture = {
        [uri]: initialData,
      };

      const storage = new StorageMockup(filesFixture);

      const cache = new Cache(storage, 'test-data-resource', 10);
      const manager = new ResourceManager(cache);
      await manager.init();

      const data1 = await manager.getData(uri, 5000);
      expect(data1).to.be.eql(JSON.parse(initialData));

      // Simulate data update in the fixture
      filesFixture[uri] = updatedData;

      // Get from cache
      const data2 = await manager.getData(uri, 5000);
      expect(data2).to.be.eql(JSON.parse(initialData));

      // Get fresh data
      const data3 = await manager.getData(uri, 0); // 0 milliseconds to simulate expired freshness
      expect(data3).to.be.eql(JSON.parse(updatedData));
    });

    it('refreshes data by download time even when it is read frequently', async () => {
      const uri = 'https://example.com/frequent.json';
      const filesFixture = { [uri]: '{"version":1}' };
      const cache = new Cache(
        new StorageMockup(filesFixture),
        'test-data-freshness',
        10
      );
      const manager = new ResourceManager(cache);
      await manager.init();
      const now = vi.spyOn(Date, 'now');

      try {
        now.mockReturnValue(1_000);
        expect(await manager.getData(uri, 100)).to.eql({ version: 1 });
        filesFixture[uri] = '{"version":2}';
        now.mockReturnValue(1_060);
        expect(await manager.getData(uri, 100)).to.eql({ version: 1 });
        // Reads keep updating the access time, but not the download time.
        now.mockReturnValue(1_120);
        expect(await manager.getData(uri, 100)).to.eql({ version: 2 });
      } finally {
        now.mockRestore();
      }
    });

    it('treats data downloaded "in the future" as stale after the clock moves backwards', async () => {
      const uri = 'https://example.com/clock-reset.json';
      const filesFixture = { [uri]: '{"version":1}' };
      const cache = new Cache(
        new StorageMockup(filesFixture),
        'test-data-clock-reset',
        10
      );
      const manager = new ResourceManager(cache);
      await manager.init();
      const now = vi.spyOn(Date, 'now');

      try {
        now.mockReturnValue(1_795_905_896_916);
        expect(await manager.getData(uri, 1000)).to.eql({ version: 1 });
        filesFixture[uri] = '{"version":2}';
        // The device reboots without a real-time clock and starts in 2014.
        now.mockReturnValue(1_420_070_400_000);
        expect(await manager.getData(uri, 1000)).to.eql({ version: 2 });
        // The refreshed copy is fresh again under the current clock.
        filesFixture[uri] = '{"version":3}';
        now.mockReturnValue(1_420_070_400_500);
        expect(await manager.getData(uri, 1000)).to.eql({ version: 2 });
      } finally {
        now.mockRestore();
      }
    });

    it('treats data cached before download times were tracked as stale', async () => {
      const uri = 'https://example.com/legacy.json';
      const filesFixture = { [uri]: '{"version":1}' };
      const cache = new Cache(
        new StorageMockup(filesFixture),
        'test-data-legacy-freshness',
        10
      );
      const manager = new ResourceManager(cache);
      await manager.init();
      await manager.getData(uri, 5000);
      await cache.items.update(uri, { storedAt: undefined });
      filesFixture[uri] = '{"version":2}';

      expect(await manager.getData(uri, 5000)).to.eql({ version: 2 });
    });

    it('should cache data resources', async () => {
      const uri = 'https://example.com/data.json';

      const storage = new StorageMockup({
        [uri]: ' { "foo": "bar" } ',
      });

      const cache = new Cache(storage, 'test-data-resource-2', 10);
      const manager = new ResourceManager(cache);

      await manager.init();

      //  Get Data
      const data = await manager.getData(uri, 5000);
      expect(data).to.be.eql({ foo: 'bar' });
    });
  });

  describe('media resources', () => {
    it('should cache media resources', async () => {
      const storage = new StorageMockup({
        'https://example.com/movie.mp4': 'file:///tmp/movie.mp4',
      });
      const cache = new Cache(storage, 'test-media-resource', 10);
      const manager = new ResourceManager(cache);

      await manager.init();

      const uri = 'https://example.com/movie.mp4';

      // Trigger cache
      const result = await manager.cacheMedia(uri);
      expect(result).to.be.undefined;

      // Get from cache
      const mediaUrl = await manager.getMedia(uri);
      expect(mediaUrl).to.not.be.undefined;
      const media = await fetch(<string>mediaUrl);
      expect(media.status).to.be.eql(200);
      const content = await media.text();
      expect(content).to.be.eql('file:///tmp/movie.mp4');
    });

    it('should remain usable if media is not available', async () => {
      const storage = new StorageMockup({
        'https://example.com/movie.mp4': 'file:///tmp/movie.mp4',
      });
      const cache = new Cache(storage, 'test-resource', 10);
      await cache.clean();

      const manager = new ResourceManager(cache);

      await manager.init();

      const uri = 'file:///tmp/wrong-file.mp4';

      await expect(manager.cacheMedia(uri)).resolves.toBeUndefined();

      await expect(manager.getMedia(uri)).resolves.toBeUndefined();
    });

    it('should free space and try to store file is storage is full', async () => {});

    it('should return undefined for undefined/null urls', async () => {
      const storage = new StorageMockup({});
      const cache = new Cache(storage, 'test-media-guard', 10);
      const manager = new ResourceManager(cache);
      await manager.init();

      const result1 = await manager.getMedia(undefined as unknown as string);
      expect(result1).to.be.undefined;

      const result2 = await manager.getMedia(null as unknown as string);
      expect(result2).to.be.undefined;

      const result3 = await manager.getMedia('');
      expect(result3).to.be.undefined;
    });

    it('should return data uri directly without caching', async () => {
      const storage = new StorageMockup({});
      const cache = new Cache(storage, 'test-media-data-uri', 10);
      const manager = new ResourceManager(cache);
      await manager.init();

      const dataUri =
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
      const result = await manager.getMedia(dataUri);
      expect(result).to.be.eql(dataUri);
    });
  });

  describe('getData offline fallback', () => {
    it.each(['blob:reloaded', undefined, null])(
      're-resolves stale data to %s after a failed refresh',
      async (cachedUrl) => {
        const uri = 'https://example.com/api/data.json';
        const cache = {
          get: vi
            .fn()
            .mockResolvedValueOnce({
              url: uri,
              cachedUrl: 'blob:revoked',
              storedAt: 0,
            })
            .mockResolvedValueOnce(
              cachedUrl ? { url: uri, cachedUrl } : cachedUrl
            ),
          set: vi.fn().mockRejectedValue(new Error('Offline')),
        } as unknown as CacheBackend;
        const originalFetch = global.fetch;
        const fetchMock = vi.fn(async (url: string) => {
          if (url !== 'blob:reloaded') throw new Error('Revoked blob');
          return new Response('{"status":"cached"}');
        });
        global.fetch = fetchMock as unknown as typeof fetch;
        try {
          expect(await new ResourceManager(cache).getData(uri, 0)).toEqual(
            cachedUrl ? { status: 'cached' } : undefined
          );
          expect(cache.get).toHaveBeenCalledTimes(2);
          expect(cache.get).toHaveBeenLastCalledWith(uri);
          expect(cache.set).toHaveBeenCalledWith(
            uri,
            ItemType.Data,
            'application/json',
            expect.objectContaining({ force: true })
          );
          expect(fetchMock).toHaveBeenCalledTimes(cachedUrl ? 1 : 0);
        } finally {
          global.fetch = originalFetch;
        }
      }
    );

    it('keeps a retained cached URL alive until an offline fallback read finishes', async () => {
      const uri = 'https://example.com/api/data.json';
      let released = false;
      let finishBody!: () => void;
      const release = vi.fn((url: string) => {
        if (url === 'blob:retained') released = true;
      });
      const cache = {
        get: vi.fn(async (_url: string, opts?: { retain?: boolean }) => {
          expect(opts).toEqual({ retain: true });
          return { url: uri, cachedUrl: 'blob:retained', storedAt: 0 };
        }),
        hasUrl: vi.fn(async () => true),
        set: vi.fn(
          async (
            _url: string,
            _type: ItemType,
            _mime: string,
            opts?: { retain?: boolean }
          ) => {
            expect(opts).toMatchObject({ force: true, retain: true });
            throw new Error('Offline');
          }
        ),
        release,
      } as unknown as CacheBackend;

      const originalFetch = global.fetch;
      global.fetch = vi.fn(async (url: string) => {
        if (url !== 'blob:retained' || released) {
          throw new Error('Revoked blob');
        }
        return {
          ok: true,
          json: () =>
            new Promise((done) => {
              finishBody = () => {
                expect(released).toBe(false);
                done({ status: 'offline-ok' });
              };
            }),
        } as unknown as Response;
      }) as unknown as typeof fetch;

      try {
        const pending = new ResourceManager(cache).getData(uri, 0);
        await vi.waitFor(() => expect(finishBody).toBeTypeOf('function'));
        expect(release).not.toHaveBeenCalled();
        finishBody();
        expect(await pending).toEqual({ status: 'offline-ok' });
        expect(release).toHaveBeenCalledOnce();
        expect(release).toHaveBeenCalledWith('blob:retained');
      } finally {
        global.fetch = originalFetch;
      }
    });

    it('releases a retained stale URL and returns undefined if deleted during a failed refresh', async () => {
      const uri = 'https://example.com/api/deleted.json';
      const release = vi.fn();
      const cache = {
        get: vi.fn(async () => ({
          url: uri,
          cachedUrl: 'blob:deleted',
          storedAt: 0,
        })),
        hasUrl: vi.fn(async () => false),
        set: vi.fn().mockRejectedValue(new Error('Offline')),
        release,
      } as unknown as CacheBackend;
      const originalFetch = global.fetch;
      const fetchMock = vi.fn();
      global.fetch = fetchMock as unknown as typeof fetch;
      try {
        expect(
          await new ResourceManager(cache).getData(uri, 0)
        ).toBeUndefined();
        expect(release).toHaveBeenCalledOnce();
        expect(release).toHaveBeenCalledWith('blob:deleted');
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        global.fetch = originalFetch;
      }
    });

    it('releases the previous retained URL when a refresh succeeds and holds the new URL until read', async () => {
      const uri = 'https://example.com/api/refreshed.json';
      const released: string[] = [];
      let finishBody!: () => void;
      const cache = {
        get: vi.fn(async () => ({
          url: uri,
          cachedUrl: 'blob:old',
          storedAt: 0,
        })),
        set: vi.fn(async () => ({
          url: uri,
          cachedUrl: 'blob:new',
          storedAt: 100,
        })),
        release: vi.fn((url: string) => {
          released.push(url);
        }),
      } as unknown as CacheBackend;
      const originalFetch = global.fetch;
      global.fetch = vi.fn(async (url: string) => {
        expect(url).toBe('blob:new');
        expect(released).toEqual(['blob:old']);
        return {
          ok: true,
          json: () =>
            new Promise((done) => {
              finishBody = () => {
                expect(released).toEqual(['blob:old']);
                done({ version: 2 });
              };
            }),
        } as unknown as Response;
      }) as unknown as typeof fetch;
      try {
        const pending = new ResourceManager(cache).getData(uri, 0);
        await vi.waitFor(() => expect(finishBody).toBeTypeOf('function'));
        finishBody();
        expect(await pending).toEqual({ version: 2 });
        expect(released).toEqual(['blob:old', 'blob:new']);
      } finally {
        global.fetch = originalFetch;
      }
    });

    it('should fall back to stale cached data when network fetch fails', async () => {
      const uri = 'https://example.com/api/data.json';
      const cachedData = JSON.stringify({ status: 'cached' });

      const filesFixture: { [index: string]: string } = {
        [uri]: cachedData,
      };

      const storage = new StorageMockup(filesFixture);
      const cache = new Cache(storage, 'test-offline-fallback', 10);
      const manager = new ResourceManager(cache);
      await manager.init();

      // First fetch — populates the cache
      const data1 = await manager.getData(uri, 5000);
      expect(data1).to.be.eql(JSON.parse(cachedData));

      // Remove fixture to simulate network failure
      delete filesFixture[uri];

      // Request with expired freshness (0ms) — should try to refresh but fail,
      // then fall back to the stale cached data
      const data2 = await manager.getData(uri, 0);
      expect(data2).to.be.eql(JSON.parse(cachedData));
    });

    it('serves data cached before download times were tracked when offline', async () => {
      const uri = 'https://example.com/api/legacy-offline.json';
      const filesFixture: { [index: string]: string } = {
        [uri]: '{"status":"cached"}',
      };
      const cache = new Cache(
        new StorageMockup(filesFixture),
        'test-legacy-offline-fallback',
        10
      );
      const manager = new ResourceManager(cache);
      await manager.init();
      await manager.getData(uri, 5000);
      await cache.items.update(uri, { storedAt: undefined });
      delete filesFixture[uri];

      expect(await manager.getData(uri, 5000)).to.eql({ status: 'cached' });
      expect((await cache.items.get(uri))?.storedAt).to.be.undefined;
    });

    it('should return undefined when network fails and no cached data exists', async () => {
      const uri = 'https://example.com/api/missing.json';

      const storage = new StorageMockup({});
      const cache = new Cache(storage, 'test-no-fallback', 10);
      const manager = new ResourceManager(cache);
      await manager.init();

      // No cached data, network fails — should return undefined (not throw)
      const data = await manager.getData(uri, 5000);
      expect(data).to.be.undefined;
    });

    it('should update cached data when fresh data is available', async () => {
      const uri = 'https://example.com/api/data.json';
      const initialData = JSON.stringify({ version: 1 });
      const updatedData = JSON.stringify({ version: 2 });

      const filesFixture: { [index: string]: string } = {
        [uri]: initialData,
      };

      const storage = new StorageMockup(filesFixture);
      const cache = new Cache(storage, 'test-data-update', 10);
      const manager = new ResourceManager(cache);
      await manager.init();

      // First fetch
      const data1 = await manager.getData(uri, 5000);
      expect(data1).to.be.eql({ version: 1 });

      // Update fixture data
      filesFixture[uri] = updatedData;

      // With 0 freshness, should fetch fresh data
      const data2 = await manager.getData(uri, 0);
      expect(data2).to.be.eql({ version: 2 });
    });
  });

  describe('getFreshData', () => {
    it('downloads fresh data even when a cached copy is still fresh', async () => {
      const uri = 'https://example.com/api/fresh.json';
      const filesFixture: { [index: string]: string } = {
        [uri]: '{"version":1}',
      };
      const cache = new Cache(
        new StorageMockup(filesFixture),
        'test-fresh-data',
        10
      );
      const manager = new ResourceManager(cache);
      await manager.init();

      expect(await manager.getData(uri, 60_000)).to.eql({ version: 1 });
      filesFixture[uri] = '{"version":2}';

      expect(await manager.getFreshData(uri)).to.eql({ version: 2 });
      expect(await manager.getData(uri, 60_000)).to.eql({ version: 2 });
    });

    it('returns undefined instead of stale cached data when the download fails', async () => {
      const uri = 'https://example.com/api/fresh-offline.json';
      const filesFixture: { [index: string]: string } = {
        [uri]: '{"version":1}',
      };
      const cache = new Cache(
        new StorageMockup(filesFixture),
        'test-fresh-data-offline',
        10
      );
      const manager = new ResourceManager(cache);
      await manager.init();
      await manager.getData(uri, 60_000);
      delete filesFixture[uri];

      expect(await manager.getFreshData(uri)).to.be.undefined;
      // The cached copy remains available for offline startup.
      expect(await manager.getData(uri, 0)).to.eql({ version: 1 });
    });
  });

  describe('auth header scoping', () => {
    const apiBase = 'https://api.castmill.io/';
    const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
    let fetchMock: Mock;

    beforeEach(() => {
      fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
      vi.stubGlobal('fetch', fetchMock);
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    const stubCache = () => {
      const set = vi.fn(async (url: string) => ({
        url,
        cachedUrl: `blob:${url}`,
      }));
      const cache = {
        init: vi.fn(async () => undefined),
        list: vi.fn(async () => []),
        get: vi.fn(async () => undefined),
        hasUrl: vi.fn(async () => false),
        invalidate: vi.fn(async () => undefined),
        set,
      } as unknown as CacheBackend;
      return { cache, set };
    };

    const headersFor = (set: Mock, url: string) =>
      set.mock.calls.find(([calledUrl]) => calledUrl === url)?.[3]?.headers;

    it('uses the original URL without touching the backend for bypassed media', async () => {
      const { cache, set } = stubCache();
      const directUrl = 'https://images.example.com/public.jpg';
      const cachedUrl = 'https://api.castmill.io/medias/a.jpg';
      const manager = new ResourceManager(cache, {
        bypassMediaCache: (url) => url === directUrl,
      });

      expect(await manager.getMedia(directUrl)).toBe(directUrl);
      expect(await manager.refreshMedia(directUrl)).toBe(directUrl);
      await manager.cacheMedia(directUrl);
      expect(cache.get).not.toHaveBeenCalled();
      expect(cache.invalidate).not.toHaveBeenCalled();
      expect(cache.hasUrl).not.toHaveBeenCalled();
      expect(set).not.toHaveBeenCalled();

      expect(await manager.getMedia(cachedUrl)).toBe(`blob:${cachedUrl}`);
      expect(set).toHaveBeenCalledOnce();
    });

    it('sends the token only to the configured API origin', async () => {
      const { cache, set } = stubCache();
      const manager = new ResourceManager(cache, {
        authToken: 'device-token',
        authOrigins: [apiBase],
      });

      await manager.getMedia('https://api.castmill.io/medias/a.jpg');
      await manager.getMedia('https://broker.images.castmill.io/e/1?w=1920');
      await manager.cacheMedia('https://cdn.example.com/b.png');
      await manager.getFreshData('https://api.castmill.io/devices/1/data');

      expect(headersFor(set, 'https://api.castmill.io/medias/a.jpg')).toEqual(
        auth('device-token')
      );
      expect(
        headersFor(set, 'https://broker.images.castmill.io/e/1?w=1920')
      ).toEqual({});
      expect(headersFor(set, 'https://cdn.example.com/b.png')).toEqual({});
      expect(headersFor(set, 'https://api.castmill.io/devices/1/data')).toEqual(
        auth('device-token')
      );
    });

    it('treats different ports and schemes as different origins', async () => {
      const { cache, set } = stubCache();
      const manager = new ResourceManager(cache, {
        authToken: 'device-token',
        authOrigins: ['http://localhost:4000'],
      });

      await manager.getMedia('http://localhost:4000/medias/a.jpg');
      await manager.getMedia('http://localhost:4100/images/1/2');
      await manager.getMedia('https://localhost:4000/medias/a.jpg');

      expect(headersFor(set, 'http://localhost:4000/medias/a.jpg')).toEqual(
        auth('device-token')
      );
      expect(headersFor(set, 'http://localhost:4100/images/1/2')).toEqual({});
      expect(headersFor(set, 'https://localhost:4000/medias/a.jpg')).toEqual(
        {}
      );
    });

    it('sends no token when no auth origins can be resolved', async () => {
      const { cache, set } = stubCache();
      const manager = new ResourceManager(cache, {
        authToken: 'device-token',
        authOrigins: ['not a url'],
      });

      await manager.getMedia('https://api.castmill.io/medias/a.jpg');

      expect(headersFor(set, 'https://api.castmill.io/medias/a.jpg')).toEqual(
        {}
      );
    });

    it('defaults to the document origin and sends nothing without a token', async () => {
      vi.stubGlobal('location', { href: 'https://app.castmill.io/player/' });

      const scoped = stubCache();
      await new ResourceManager(scoped.cache, {
        authToken: 'device-token',
      }).getMedia('/medias/a.jpg');
      await new ResourceManager(scoped.cache, {
        authToken: 'device-token',
      }).getMedia('https://api.castmill.io/medias/b.jpg');

      expect(headersFor(scoped.set, '/medias/a.jpg')).toEqual(
        auth('device-token')
      );
      expect(
        headersFor(scoped.set, 'https://api.castmill.io/medias/b.jpg')
      ).toEqual({});

      const anonymous = stubCache();
      await new ResourceManager(anonymous.cache).getMedia('/medias/a.jpg');
      expect(headersFor(anonymous.set, '/medias/a.jpg')).toEqual({});
    });

    it('scopes the token on JSON and code fetches', async () => {
      const cache = {
        init: vi.fn(async () => undefined),
        list: vi.fn(async () => [
          {
            url: 'https://api.castmill.io/widgets/a.js',
            cachedUrl: 'blob:a',
          },
          { url: 'https://cdn.example.com/b.js', cachedUrl: 'blob:b' },
        ]),
        get: vi.fn(async (url: string) => ({ url, cachedUrl: url })),
        set: vi.fn(async (url: string) => ({ url, cachedUrl: url })),
      } as unknown as CacheBackend;
      const manager = new ResourceManager(cache, {
        authToken: 'device-token',
        authOrigins: [apiBase],
      });

      await manager.init();
      await manager.getData('https://api.castmill.io/devices/1/data', 1e9);
      await manager.getData('https://data.example.com/feed.json', 1e9);

      const header = (url: string) =>
        (
          fetchMock.mock.calls.find(([calledUrl]) => calledUrl === url) as
            | [string, RequestInit]
            | undefined
        )?.[1]?.headers as Record<string, string>;
      expect(header('https://api.castmill.io/devices/1/data')).toMatchObject(
        auth('device-token')
      );
      expect(header('https://data.example.com/feed.json')).not.toHaveProperty(
        'Authorization'
      );
      expect(header('https://api.castmill.io/widgets/a.js')).toMatchObject(
        auth('device-token')
      );
      expect(header('https://cdn.example.com/b.js')).not.toHaveProperty(
        'Authorization'
      );
    });
  });

  describe('urlOrigin', () => {
    it('normalizes origins and rejects unusable URLs', () => {
      expect(urlOrigin('HTTPS://API.castmill.io:443/x?y=1')).toBe(
        'https://api.castmill.io'
      );
      expect(urlOrigin('http://localhost:4000')).toBe('http://localhost:4000');
      expect(urlOrigin('data:image/png;base64,AAAA')).toBeUndefined();
      expect(urlOrigin('relative/path')).toBeUndefined();
    });
  });
});

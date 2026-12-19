import { Blob as NodeBlob } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ItemType, MemoryCache, ResourceManager } from '@castmill/cache';
import { sha256 } from 'js-sha256';
import '../polyfills/blob-fetch';
import {
  CACHE_DIRECTORY,
  MAX_PERSISTED_TEXT_BYTES,
  MAX_RESTORED_TEXT_BYTES,
  MAX_RUNTIME_TEXT_BYTES,
  TizenFileStorage,
} from './file-storage';
import { FakeTizen, PRIVATE_URI } from '../test-utils/fake-tizen';

const blobFetch = window.fetch;

const MAP_KEY = 'castmill-tizen-file-map';
const DIR = `wgt-private/${CACHE_DIRECTORY}`;
const PREFIX = `${PRIVATE_URI}/${CACHE_DIRECTORY}/`;
const video = 'https://api.test/medias/movie.final.mp4';
const videoName = `${sha256(video)}.mp4`;
const data = 'https://api.test/devices/1/channels/2.json';
const code = 'https://api.test/widgets/clock.js';
const prot = 'https://api.test/api/protected.mp4';

/** Bodies served over HTTP, and the text of each created blob URL. */
const http = new Map<string, string>();
const blobs = new Map<string, string>();
const pendingBlobs = new Map<string, Promise<void>>();
const revokedBlobs = new Set<string>();
const blobText = new WeakMap<Blob, string>();

class MockXHR {
  responseType = '';
  timeout = 0;
  status = 200;
  response: unknown;
  responseText = '';
  onload?: () => void;
  onerror?: () => void;
  url = '';
  headers: Record<string, string> = {};
  open(_method: string, url: string) {
    this.url = url;
  }
  setRequestHeader(key: string, value: string) {
    this.headers[key] = value;
  }
  send() {
    queueMicrotask(async () => {
      if (this.url.startsWith('blob:')) {
        const pending = pendingBlobs.get(this.url);
        if (pending) await pending;
        const text = blobs.get(this.url);
        if (text === undefined) {
          this.onerror?.();
          return;
        }
        this.responseText = text;
        if (this.responseType === 'blob') {
          this.response = new NodeBlob([text]);
        }
        this.onload?.();
        return;
      }
      const body = http.get(this.url);
      if (body === undefined) {
        this.status = 404;
        this.onload?.();
        return;
      }
      const blob = new Blob([body]);
      blobText.set(blob, body);
      this.response = blob;
      this.onload?.();
    });
  }
}

describe('TizenFileStorage', () => {
  let fake: FakeTizen;
  let storage: TizenFileStorage;
  let revoke: ReturnType<typeof vi.fn>;

  const create = async () => {
    const instance = new TizenFileStorage();
    instance.setServerOrigin('https://api.test/some/path');
    await instance.init();
    return instance;
  };

  beforeEach(async () => {
    localStorage.clear();
    http.clear();
    blobs.clear();
    pendingBlobs.clear();
    revokedBlobs.clear();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    revoke = vi.fn((url: string) => {
      revokedBlobs.add(url);
      blobs.delete(url);
      pendingBlobs.delete(url);
    });
    let nextBlob = 0;
    class TestURL extends URL {
      static createObjectURL = vi.fn((blob: Blob) => {
        const url = `blob:resource-${++nextBlob}`;
        const known = blobText.get(blob);
        if (known !== undefined) blobs.set(url, known);
        else {
          const pending = new Promise<void>((resolve) => {
            const reader = new FileReader();
            reader.onload = () => {
              pendingBlobs.delete(url);
              if (!revokedBlobs.has(url)) {
                blobs.set(url, String(reader.result));
              }
              resolve();
            };
            reader.readAsText(blob);
          });
          pendingBlobs.set(url, pending);
        }
        return url;
      });
      static revokeObjectURL = revoke;
    }
    vi.stubGlobal('URL', TestURL);
    vi.stubGlobal('XMLHttpRequest', MockXHR);
    fake = new FakeTizen();
    fake.remote.set(video, 'video-bytes');
    http.set(data, '{"name":"lobby"}');
    http.set(code, 'export default 1;');
    http.set(prot, 'secret');
    vi.stubGlobal('tizen', fake.api());
    storage = await create();
  });

  afterEach(async () => {
    await storage.close();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('creates the cache directory and recognizes its URLs', () => {
    expect(fake.entries.get(DIR)?.directory).toBe(true);
    expect(storage.isNativeUrl(`${PREFIX}${videoName}`)).toBe(true);
    expect(storage.isNativeUrl('blob:resource-1')).toBe(false);
  });

  it('downloads public media to private storage', async () => {
    const result = await storage.storeFile(video, {
      type: ItemType.Media,
      headers: { Authorization: 'secret-token' },
    });
    expect(result).toEqual({
      result: { code: 'SUCCESS' },
      item: { sourceUrl: video, url: `${PREFIX}${videoName}`, size: 11 },
    });
    expect(fake.requests[0].url).toBe(video);
    expect(fake.requests[0].destination).toBe(DIR);
    expect(fake.entries.get(`${DIR}/${videoName}`)?.content).toBe(
      'video-bytes'
    );
    expect(
      Array.from(fake.entries.keys()).filter((key) => key.endsWith('.tmp'))
    ).toEqual([]);
    expect(await storage.retrieveFile(video)).toBe(`${PREFIX}${videoName}`);
    expect(await storage.listFiles()).toEqual([result.item]);
    expect(await storage.info()).toEqual({ total: 8000, used: 11 });
    expect(JSON.parse(localStorage.getItem(MAP_KEY)!)).toEqual([
      [video, { name: videoName, size: 11 }],
    ]);
  });

  it('names downloads without an extension by their hash', async () => {
    const url = 'https://cdn.test/media/blob';
    fake.remote.set(url, 'x');
    const result = await storage.storeFile(url, { type: ItemType.Media });
    expect(result.item?.url).toBe(`${PREFIX}${sha256(url)}`);
  });

  it('keeps protected media and media without native support in memory', async () => {
    const result = await storage.storeFile(prot, {
      type: ItemType.Media,
      headers: { Authorization: 'secret-token' },
    });
    expect(result.item?.url).toMatch(/^blob:/);
    expect(fake.requests).toEqual([]);
    expect(await storage.retrieveFile(prot)).toBe(result.item?.url);
    expect(await storage.info()).toEqual({ total: 8000, used: 6 });

    vi.stubGlobal('tizen', { ...fake.api(), download: undefined });
    http.set(video, 'video-bytes');
    const fallback = await storage.storeFile(video, { type: ItemType.Media });
    expect(fallback.item?.url).toMatch(/^blob:/);
  });

  it('falls back to session storage without the Tizen APIs', async () => {
    vi.stubGlobal('tizen', undefined);
    const browser = await create();
    http.set(video, 'video-bytes');
    const result = await browser.storeFile(video, { type: ItemType.Media });
    expect(result.item?.url).toMatch(/^blob:/);
    expect(browser.isNativeUrl(result.item!.url)).toBe(false);
    expect(await browser.info()).toEqual({ total: 0, used: 11 });
    await browser.deleteAllFiles();
    await browser.close();
  });

  it('keeps playing from memory when private storage is unavailable', async () => {
    fake.failures.resolve = { name: 'SecurityError' };
    const browser = await create();
    http.set(video, 'video-bytes');
    const result = await browser.storeFile(video, { type: ItemType.Media });
    expect(result.item?.url).toMatch(/^blob:/);
    expect(console.error).toHaveBeenCalledWith(
      'Tizen Storage: private storage is unavailable',
      'filesystem.resolve failed: SecurityError'
    );
    await browser.close();
  });

  it('retries initialization after a failure', async () => {
    const instance = new TizenFileStorage();
    fake.failures.listFiles = { name: 'IOError' };
    await expect(instance.init()).rejects.toThrow('listFiles failed');
    delete fake.failures.listFiles;
    await expect(instance.init()).resolves.toBeUndefined();
    await expect(instance.init()).resolves.toBeUndefined();
    await instance.close();
  });

  it('rejects failed downloads and removes partial files', async () => {
    fake.onDownload = (request, listener, id) => {
      fake.write(`${request.destination}/${request.fileName}`, 'partial');
      listener.onfailed?.(id, { name: 'NetworkError' });
    };
    await expect(
      storage.storeFile(video, { type: ItemType.Media })
    ).rejects.toThrow('Download failed: NetworkError');
    expect(
      Array.from(fake.entries.keys()).filter((key) => key.startsWith(`${DIR}/`))
    ).toEqual([]);
  });

  it('reports full storage as NOT_ENOUGH_SPACE', async () => {
    fake.onDownload = (_request, listener, id) =>
      listener.onfailed?.(id, { message: 'Not enough space' });
    expect(await storage.storeFile(video, { type: ItemType.Media })).toEqual({
      result: { code: 'FAILURE', error: 'NOT_ENOUGH_SPACE' },
    });
  });

  it('rejects downloads whose size cannot be read', async () => {
    const api = fake.api();
    vi.stubGlobal('tizen', api);
    const original = fake.file.bind(fake);
    vi.spyOn(fake, 'file').mockImplementation((path: string) => {
      const file = original(path);
      if (path !== DIR) return file;
      return {
        ...file,
        fullPath: file.fullPath,
        toURI: file.toURI,
        resolve: (name: string) => ({
          ...file.resolve(name),
          fileSize: undefined,
        }),
      };
    });
    const broken = await create();
    await expect(
      broken.storeFile(video, { type: ItemType.Media })
    ).rejects.toThrow('Downloaded file has an invalid size');
    expect(fake.entries.has(`${DIR}/${videoName}`)).toBe(false);
    await broken.close();
  });

  it('removes unreferenced media when recording its mapping fails', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    await expect(
      storage.storeFile(video, { type: ItemType.Media })
    ).rejects.toThrow('QuotaExceededError');
    expect(
      Array.from(fake.entries.keys()).filter((key) => key.startsWith(`${DIR}/`))
    ).toEqual([]);
    expect(await storage.listFiles()).toEqual([]);
  });

  it('keeps referenced media when recording a replacement fails', async () => {
    await storage.storeFile(video, { type: ItemType.Media });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    await expect(
      storage.storeFile(video, { type: ItemType.Media })
    ).rejects.toThrow('QuotaExceededError');
    expect(fake.entries.has(`${DIR}/${videoName}`)).toBe(true);
    expect(await storage.retrieveFile(video)).toBe(`${PREFIX}${videoName}`);
  });

  it('does not remove an existing final file when a rename fails', async () => {
    fake.write(`${DIR}/${videoName}`, 'existing');
    fake.failures.moveTo = { name: 'IOError' };
    await expect(
      storage.storeFile(video, { type: ItemType.Media })
    ).rejects.toThrow('moveTo failed');
    expect(fake.entries.get(`${DIR}/${videoName}`)?.content).toBe('existing');
    expect(
      Array.from(fake.entries.keys()).filter((key) => key.endsWith('.tmp'))
    ).toEqual([]);
  });

  it('persists data and code for offline cold starts', async () => {
    const stored = await storage.storeFile(data, { type: ItemType.Data });
    await storage.storeFile(code, { type: ItemType.Code });
    expect(stored.item?.url).toMatch(/^blob:/);
    const map = new Map<string, { name: string; type: string }>(
      JSON.parse(localStorage.getItem(MAP_KEY)!)
    );
    expect(map.get(data)).toMatchObject({ type: ItemType.Data, size: 16 });
    expect(map.get(data)!.name).toMatch(/\.json$/);
    expect(map.get(code)!.name).toMatch(/\.js$/);
    expect(fake.entries.get(`${DIR}/${map.get(data)!.name}`)?.content).toBe(
      '{"name":"lobby"}'
    );
    expect(await storage.retrieveFile(data)).toBe(stored.item?.url);
    const listed = await storage.listFiles();
    expect(listed).toHaveLength(2);
    expect(listed[0]).toMatchObject({
      sourceUrl: data,
      url: stored.item?.url,
      type: ItemType.Data,
      storedAt: expect.any(Number),
    });
    expect((await storage.info()).used).toBe(16 + 17);

    // An offline restart restores the saved copies.
    http.clear();
    const restarted = await create();
    const restored = await restarted.retrieveFile(data);
    expect(restored).toMatch(/^blob:/);
    expect(restored).not.toBe(stored.item?.url);
    await vi.waitFor(() =>
      expect(blobs.get(restored as string)).toBe('{"name":"lobby"}')
    );
    expect(await restarted.listFiles()).toHaveLength(2);
    await restarted.close();
  });

  it('restores newest text within the budget and lazily reloads excess files', async () => {
    const body = 'a'.repeat(MAX_PERSISTED_TEXT_BYTES);
    const entries = [1, 2, 3].map((index) => {
      const url = `https://api.test/data/${index}.json`;
      const name = `${sha256(url)}.json`;
      fake.write(`${DIR}/${name}`, body);
      return [
        url,
        { name, size: 1, type: ItemType.Data, storedAt: index },
      ] as const;
    });
    const oversizedUrl = 'https://api.test/data/oversized.json';
    const oversizedName = `${sha256(oversizedUrl)}.json`;
    fake.write(`${DIR}/${oversizedName}`, `${body}x`);
    localStorage.setItem(
      MAP_KEY,
      JSON.stringify([
        ...entries,
        [
          oversizedUrl,
          { name: oversizedName, size: 1, type: ItemType.Data, storedAt: 4 },
        ],
      ])
    );
    const restarted = await create();
    const listed = await restarted.listFiles();
    expect(MAX_RESTORED_TEXT_BYTES).toBe(2 * MAX_PERSISTED_TEXT_BYTES);
    expect(listed.map((item) => item.sourceUrl)).toEqual(
      entries.map(([url]) => url)
    );
    expect(listed[0].url).toBe(`${PREFIX}${entries[0][1].name}`);
    expect(listed.slice(1).every((item) => item.url.startsWith('blob:'))).toBe(
      true
    );
    expect(await restarted.retrieveFile(entries[0][0])).toMatch(/^blob:/);
    expect(revoke).toHaveBeenCalledWith(listed[1].url);
    expect(fake.entries.has(`${DIR}/${entries[0][1].name}`)).toBe(true);
    expect(fake.entries.has(`${DIR}/${oversizedName}`)).toBe(false);
    expect(JSON.parse(localStorage.getItem(MAP_KEY)!)).toEqual(entries);
    await restarted.close();
  });

  it('bounds concurrent runtime downloads and refreshes evicted cache URLs offline', async () => {
    const cache = new MemoryCache(storage, 1000, true);
    await cache.init();
    const urls = [1, 2, 3].map(
      (index) => `https://api.test/data/${index}.json`
    );
    const body = 'a'.repeat(MAX_PERSISTED_TEXT_BYTES);
    urls.forEach((url) => http.set(url, body));
    const items = await Promise.all(
      urls.map((url) => cache.set(url, ItemType.Data, 'application/json'))
    );
    const cachedUrls = items.map((item) => item?.cachedUrl);
    expect(MAX_RUNTIME_TEXT_BYTES).toBe(2 * MAX_PERSISTED_TEXT_BYTES);
    expect(revoke).toHaveBeenCalledWith(items[0]?.cachedUrl);
    expect(revoke).not.toHaveBeenCalledWith(items[1]?.cachedUrl);
    expect(revoke).not.toHaveBeenCalledWith(items[2]?.cachedUrl);
    expect(
      (await storage.listFiles()).filter((item) => item.url.startsWith('blob:'))
    ).toHaveLength(2);
    expect(JSON.parse(localStorage.getItem(MAP_KEY)!)).toHaveLength(3);
    http.clear();
    const reloaded = await cache.get(urls[0]);
    expect(reloaded?.cachedUrl).toMatch(/^blob:/);
    expect(reloaded?.cachedUrl).not.toBe(cachedUrls[0]);
    expect(revoke).toHaveBeenCalledWith(items[1]?.cachedUrl);
    await vi.waitFor(() => expect(blobs.get(reloaded!.cachedUrl)).toBe(body));
    await cache.del(urls[1]);
    expect(JSON.parse(localStorage.getItem(MAP_KEY)!)).toHaveLength(2);
    expect((await storage.info()).used).toBe(MAX_RUNTIME_TEXT_BYTES);
  });

  it('evicts the least recently accessed text blob, not its persisted file', async () => {
    const body = 'a'.repeat(MAX_PERSISTED_TEXT_BYTES);
    http.set(data, body);
    http.set(code, body);
    const first = await storage.storeFile(data, { type: ItemType.Data });
    const second = await storage.storeFile(code, { type: ItemType.Code });
    await storage.retrieveFile(data);
    http.set('https://api.test/third.json', body);
    await storage.storeFile('https://api.test/third.json', {
      type: ItemType.Data,
    });
    expect(revoke).toHaveBeenCalledWith(second.item?.url);
    expect(revoke).not.toHaveBeenCalledWith(first.item?.url);
    expect(JSON.parse(localStorage.getItem(MAP_KEY)!)).toHaveLength(3);
  });

  it('serves retained text and protected media while a text download is pending', async () => {
    const saved = await storage.storeFile(data, { type: ItemType.Data });
    const widget = await storage.storeFile(code, { type: ItemType.Code });
    const media = await storage.storeFile(prot, { type: ItemType.Media });
    const slow = 'https://api.test/slow.json';
    let failDownload: (() => void) | undefined;
    const send = MockXHR.prototype.send;
    vi.spyOn(MockXHR.prototype, 'send').mockImplementation(function (
      this: MockXHR
    ) {
      if (this.url === slow) failDownload = () => this.onerror?.();
      else send.call(this);
    });
    const download = storage.storeFile(slow, { type: ItemType.Data });
    try {
      await vi.waitFor(() => expect(failDownload).toBeDefined());
      const hits = Promise.all(
        [data, code, prot].map((url) => storage.retrieveFile(url))
      );
      let resolved: Array<string | void> | undefined;
      void hits.then((urls) => (resolved = urls));
      await vi.waitFor(() =>
        expect(resolved).toEqual([
          saved.item?.url,
          widget.item?.url,
          media.item?.url,
        ])
      );
    } finally {
      failDownload?.();
      await expect(download).rejects.toThrow('network error');
    }
  });

  it.each(['session-only', 'persistence failure'])(
    'includes %s text in the runtime budget',
    async (mode) => {
      if (mode === 'persistence failure') {
        fake.failures.openStream = { name: 'IOError' };
      }
      const cache = new MemoryCache(storage, 1000, true);
      await cache.init();
      const urls = [1, 2, 3].map(
        (index) => `https://api.test/data/${index}?session=1`
      );
      const body = 'a'.repeat(MAX_PERSISTED_TEXT_BYTES);
      urls.forEach((url) => http.set(url, body));
      // Use persistable URLs when exercising a failed write.
      if (mode === 'persistence failure') {
        urls.forEach((url, index) => {
          urls[index] = url.split('?')[0];
          http.set(urls[index], body);
        });
      }
      const first = await cache.set(urls[0], ItemType.Data, 'application/json');
      await cache.set(urls[1], ItemType.Data, 'application/json');
      await cache.set(urls[2], ItemType.Data, 'application/json');
      expect(revoke).toHaveBeenCalledWith(first?.cachedUrl);
      expect(await cache.get(urls[0])).toBeUndefined();
      expect((await storage.info()).used).toBe(MAX_RUNTIME_TEXT_BYTES);
      expect(await storage.listFiles()).toHaveLength(2);
    }
  );

  it('rejects text larger than the entire runtime budget without evicting old data', async () => {
    const first = await storage.storeFile(data, { type: ItemType.Data });
    http.set(data, 'a'.repeat(MAX_RUNTIME_TEXT_BYTES + 1));
    const response = await storage.storeFile(data, { type: ItemType.Data });
    expect(response.result).toEqual({ code: 'FAILURE', error: 'TOO_LARGE' });
    expect(await storage.retrieveFile(data)).toBe(first.item?.url);
    expect(revoke).not.toHaveBeenCalledWith(first.item?.url);
  });

  it('keeps session-only metadata when an oversized replacement is rejected', async () => {
    const url = `${data}?session=1`;
    http.set(url, '{}');
    const first = await storage.storeFile(url, { type: ItemType.Data });
    http.set(url, 'a'.repeat(MAX_RUNTIME_TEXT_BYTES + 1));
    expect(
      (await storage.storeFile(url, { type: ItemType.Data })).result.code
    ).toBe('FAILURE');
    expect(await storage.retrieveFile(url)).toBe(first.item?.url);
    expect(await storage.listFiles()).toEqual([first.item]);
    expect((await storage.info()).used).toBe(2);
    await storage.deleteFile(url);
    expect(await storage.listFiles()).toEqual([]);
  });

  it.each(['missing', 'oversized', 'unreadable'])(
    'forgets an evicted persisted file that is %s on lazy reload',
    async (failure) => {
      const body = 'a'.repeat(MAX_PERSISTED_TEXT_BYTES);
      http.set(data, body);
      http.set(code, body);
      await storage.storeFile(data, { type: ItemType.Data });
      await storage.storeFile(code, { type: ItemType.Code });
      http.set('https://api.test/third.json', body);
      await storage.storeFile('https://api.test/third.json', {
        type: ItemType.Data,
      });
      const name = new Map<string, { name: string }>(
        JSON.parse(localStorage.getItem(MAP_KEY)!)
      ).get(data)!.name;
      if (failure === 'missing') fake.entries.delete(`${DIR}/${name}`);
      if (failure === 'oversized') fake.write(`${DIR}/${name}`, `${body}x`);
      if (failure === 'unreadable')
        fake.failures.openStream = { name: 'IOError' };
      expect(await storage.retrieveFile(data)).toBeUndefined();
      expect(
        new Map(JSON.parse(localStorage.getItem(MAP_KEY)!)).has(data)
      ).toBe(false);
    }
  );

  it('does not double-count replacements and resets the budget after clearing', async () => {
    const body = 'a'.repeat(MAX_PERSISTED_TEXT_BYTES);
    http.set(data, body);
    http.set(code, body);
    const first = await storage.storeFile(data, { type: ItemType.Data });
    const second = await storage.storeFile(code, { type: ItemType.Code });
    await storage.storeFile(data, { type: ItemType.Data });
    expect(revoke).toHaveBeenCalledWith(first.item?.url);
    expect(revoke).not.toHaveBeenCalledWith(second.item?.url);
    await storage.deleteAllFiles();
    const fresh = await storage.storeFile(data, { type: ItemType.Data });
    await storage.storeFile(code, { type: ItemType.Code });
    expect(revoke).not.toHaveBeenCalledWith(fresh.item?.url);
  });

  it('replaces older persisted copies', async () => {
    const first = await storage.storeFile(data, { type: ItemType.Data });
    const firstName = new Map<string, { name: string }>(
      JSON.parse(localStorage.getItem(MAP_KEY)!)
    ).get(data)!.name;
    http.set(data, '{"name":"hall"}');
    const second = await storage.storeFile(data, { type: ItemType.Data });
    const secondName = new Map<string, { name: string }>(
      JSON.parse(localStorage.getItem(MAP_KEY)!)
    ).get(data)!.name;
    expect(secondName).not.toBe(firstName);
    expect(fake.entries.has(`${DIR}/${firstName}`)).toBe(false);
    expect(revoke).toHaveBeenCalledWith(first.item?.url);
    expect(await storage.retrieveFile(data)).toBe(second.item?.url);
  });

  it('drops persisted copies superseded by unpersistable responses', async () => {
    await storage.storeFile(data, { type: ItemType.Data });
    const name = new Map<string, { name: string }>(
      JSON.parse(localStorage.getItem(MAP_KEY)!)
    ).get(data)!.name;
    http.set(data, '');
    const empty = await storage.storeFile(data, { type: ItemType.Data });
    expect(fake.entries.has(`${DIR}/${name}`)).toBe(false);
    expect(JSON.parse(localStorage.getItem(MAP_KEY)!)).toEqual([]);
    expect(await storage.retrieveFile(data)).toBe(empty.item?.url);
  });

  it('does not persist data with query strings', async () => {
    const url = `${data}?token=abc`;
    http.set(url, '{}');
    await storage.storeFile(url, { type: ItemType.Data });
    expect(localStorage.getItem(MAP_KEY)).toBeNull();
  });

  it('keeps the session copy when persisting fails', async () => {
    fake.failures.openStream = { name: 'IOError' };
    const result = await storage.storeFile(data, { type: ItemType.Data });
    expect(result.result.code).toBe('SUCCESS');
    expect(await storage.retrieveFile(data)).toBe(result.item?.url);
    expect(localStorage.getItem(MAP_KEY)).toBeNull();
    expect(
      Array.from(fake.entries.keys()).filter((key) => key.startsWith(`${DIR}/`))
    ).toEqual([]);
  });

  it('removes the saved copy when its mapping cannot be recorded', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    const result = await storage.storeFile(data, { type: ItemType.Data });
    expect(result.result.code).toBe('SUCCESS');
    expect(
      Array.from(fake.entries.keys()).filter((key) => key.startsWith(`${DIR}/`))
    ).toEqual([]);
    expect(console.error).toHaveBeenCalledWith(
      'Tizen Storage: unable to record cached data',
      expect.any(Error)
    );
  });

  it('reconciles the file map with the cache directory', async () => {
    await storage.storeFile(video, { type: ItemType.Media });
    await storage.storeFile(data, { type: ItemType.Data });
    fake.entries.delete(`${DIR}/${videoName}`);
    fake.write(`${DIR}/orphan.mp4`, 'x');
    fake.entries.set(`${DIR}/nested`, { directory: true, content: '' });
    const restarted = await create();
    expect(await restarted.retrieveFile(video)).toBeUndefined();
    expect(await restarted.retrieveFile(data)).toMatch(/^blob:/);
    expect(fake.entries.has(`${DIR}/orphan.mp4`)).toBe(false);
    expect(fake.entries.has(`${DIR}/nested`)).toBe(true);
    expect(console.warn).toHaveBeenCalledWith(
      'Tizen Storage: removed mappings for missing files'
    );
    await restarted.close();
  });

  it('drops saved copies that cannot be read back', async () => {
    await storage.storeFile(data, { type: ItemType.Data });
    fake.failures.openStream = { name: 'IOError' };
    const restarted = await create();
    expect(await restarted.retrieveFile(data)).toBeUndefined();
    expect(JSON.parse(localStorage.getItem(MAP_KEY)!)).toEqual([]);
    await restarted.close();
  });

  it.each([
    ['not json', '{'],
    ['an invalid structure', JSON.stringify([['x', { name: '../etc' }]])],
  ])('clears the cache when the file map is %s', async (_label, saved) => {
    fake.write(`${DIR}/${videoName}`, 'video');
    localStorage.setItem(MAP_KEY, saved);
    const restarted = await create();
    expect(fake.entries.has(`${DIR}/${videoName}`)).toBe(false);
    expect(fake.entries.get(DIR)?.directory).toBe(true);
    expect(localStorage.getItem(MAP_KEY)).toBe('[]');
    await restarted.close();
  });

  it('deletes media and data by source or cached URL', async () => {
    const media = await storage.storeFile(video, { type: ItemType.Media });
    const saved = await storage.storeFile(data, { type: ItemType.Data });
    const memory = await storage.storeFile(prot, { type: ItemType.Media });
    await storage.deleteFile(media.item!.url);
    expect(fake.entries.has(`${DIR}/${videoName}`)).toBe(false);
    await storage.deleteFile(data);
    expect(revoke).toHaveBeenCalledWith(saved.item?.url);
    expect(await storage.retrieveFile(data)).toBeUndefined();
    await storage.deleteFile(memory.item!.url);
    expect(await storage.retrieveFile(prot)).toBeUndefined();
    expect(JSON.parse(localStorage.getItem(MAP_KEY)!)).toEqual([]);
  });

  it('logs failed file removals and still forgets them', async () => {
    await storage.storeFile(video, { type: ItemType.Media });
    fake.failures.deleteFile = { name: 'IOError' };
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    await storage.deleteFile(video);
    expect(await storage.retrieveFile(video)).toBeUndefined();
    expect(console.error).toHaveBeenCalledWith(
      'Tizen Storage: failed to remove cached file',
      'filesystem.deleteFile failed: IOError'
    );
    expect(console.error).toHaveBeenCalledWith(
      'Tizen Storage: unable to record cache removal',
      expect.any(Error)
    );
  });

  it('deletes all files', async () => {
    await storage.storeFile(video, { type: ItemType.Media });
    await storage.storeFile(data, { type: ItemType.Data });
    await storage.deleteAllFiles();
    expect(await storage.listFiles()).toEqual([]);
    expect(fake.entries.has(`${DIR}/${videoName}`)).toBe(false);
    expect(fake.entries.get(DIR)?.directory).toBe(true);
    expect(localStorage.getItem(MAP_KEY)).toBe('[]');
  });

  it('keeps the cache usable when clearing the directory fails', async () => {
    fake.failures.deleteDirectory = { name: 'IOError' };
    await storage.deleteAllFiles();
    expect(console.error).toHaveBeenCalledWith(
      'Tizen Storage: failed to clear the cache directory',
      'filesystem.deleteDirectory failed: IOError'
    );
    expect(
      (await storage.storeFile(video, { type: ItemType.Media })).result.code
    ).toBe('SUCCESS');
  });

  it('reports zero capacity when system info fails', async () => {
    fake.failures.systeminfo = { name: 'NotSupportedError' };
    expect((await storage.info()).total).toBe(0);
    fake.storage = { units: [{ type: 'INTERNAL' }] };
    delete fake.failures.systeminfo;
    expect((await storage.info()).total).toBe(0);
    fake.storage = { units: [{ type: 'EXTERNAL', capacity: 50 }] };
    expect((await storage.info()).total).toBe(50);
    fake.storage = {};
    expect((await storage.info()).total).toBe(0);
  });

  it('keeps pinned blob URLs readable across evictions, replacements, and deletions until released', async () => {
    const body = 'a'.repeat(MAX_PERSISTED_TEXT_BYTES);
    const urlA = 'https://api.test/data/a.json';
    const urlB = 'https://api.test/data/b.json';
    const urlC = 'https://api.test/data/c.json';
    const sessionUrl = 'https://api.test/data/session?token=1';
    [urlA, urlB, urlC, sessionUrl].forEach((url) => http.set(url, body));

    // Prefer evicting an unpinned entry over an older pinned entry.
    const itemA = await storage.storeFile(urlA, {
      type: ItemType.Data,
      retain: true,
    });
    const itemB = await storage.storeFile(urlB, { type: ItemType.Data });
    await storage.storeFile(urlC, { type: ItemType.Data });
    expect(revoke).toHaveBeenCalledWith(itemB.item?.url);
    expect(revoke).not.toHaveBeenCalledWith(itemA.item?.url);
    expect(blobs.get(itemA.item!.url)).toBe(body);

    // Additional retainFile / releaseFile calls reference-count the same blob;
    // non-text URLs and extra releases are ignored.
    storage.retainFile(itemA.item!.url);
    storage.retainFile(`${PREFIX}${videoName}`);
    storage.releaseFile(`${PREFIX}${videoName}`);

    // When every entry in the budget is pinned, eviction defers revoking the
    // oldest blob until its last reader releases it.
    const pinnedC = await storage.retrieveFile(urlC, { retain: true });
    const session = await storage.storeFile(sessionUrl, {
      type: ItemType.Data,
      retain: true,
    });
    expect(revoke).not.toHaveBeenCalledWith(itemA.item?.url);
    expect(blobs.get(itemA.item!.url)).toBe(body);
    storage.releaseFile(itemA.item!.url);
    expect(revoke).not.toHaveBeenCalledWith(itemA.item?.url);
    storage.releaseFile(itemA.item!.url);
    expect(revoke).toHaveBeenCalledWith(itemA.item?.url);
    storage.releaseFile(itemA.item!.url);

    // Deleting a pinned session-only entry hides it immediately from cache
    // listings and lookups, but defers revoking its blob until released.
    await storage.deleteFile(sessionUrl);
    expect(await storage.retrieveFile(sessionUrl)).toBeUndefined();
    expect(
      (await storage.listFiles()).some((item) => item.url === session.item?.url)
    ).toBe(false);
    expect(revoke).not.toHaveBeenCalledWith(session.item?.url);
    expect(blobs.get(session.item!.url)).toBe(body);
    storage.releaseFile(session.item!.url);
    expect(revoke).toHaveBeenCalledWith(session.item?.url);

    // Replacing a pinned persisted entry defers revoking the previous blob
    // even when deleteFile(previousUrl) is called by MemoryCache.
    http.set(urlC, '{"updated":true}');
    const replacedC = await storage.storeFile(urlC, { type: ItemType.Data });
    await storage.deleteFile(pinnedC as string);
    expect(revoke).not.toHaveBeenCalledWith(pinnedC);
    expect(blobs.get(pinnedC as string)).toBe(body);

    // Clearing all files revokes both active and deferred-eviction blobs.
    await storage.deleteAllFiles();
    expect(revoke).toHaveBeenCalledWith(pinnedC);
    expect(revoke).toHaveBeenCalledWith(replacedC.item?.url);
  });

  it('does not revoke in-flight offline data or code blobs when concurrent reads exceed the runtime budget', async () => {
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('blob:')) return blobFetch(input, init);
      const body = http.get(url);
      if (body === undefined) return Promise.reject(new TypeError('Offline'));
      return Promise.resolve(new Response(body));
    });

    const pad = 'x'.repeat(4 * 1024 * 1024);
    const dataUrls = [1, 2, 3].map(
      (index) => `https://api.test/channels/${index}.json`
    );
    const sessionDataUrl = 'https://api.test/channels/live?session=1';
    const codeUrls = [1, 2, 3].map(
      (index) => `https://api.test/widgets/${index}.js`
    );
    dataUrls.forEach((url, index) =>
      http.set(url, JSON.stringify({ id: index + 1, pad }))
    );
    http.set(sessionDataUrl, JSON.stringify({ id: 'live', pad }));
    codeUrls.forEach((url, index) =>
      http.set(url, `export const id = ${index + 1}; // ${pad}`)
    );

    const cache = new MemoryCache(storage, 1000, true);
    const needsRefresh = vi.fn();
    const resources = new ResourceManager(cache, { needsRefresh });
    await resources.init();

    // Populate persisted data and widget code.
    for (const url of dataUrls) {
      expect(await resources.getData<{ id: number }>(url, 0)).toEqual(
        expect.objectContaining({ id: expect.any(Number) })
      );
    }
    for (const url of codeUrls) {
      await cache.set(url, ItemType.Code, 'text/javascript', { force: true });
    }

    // Revalidate >10 MiB of cached code concurrently with data reads without
    // revoking an in-flight code blob or triggering a false refresh.
    await Promise.all([
      new ResourceManager(cache, { needsRefresh }).init(),
      ...dataUrls.map((url) => resources.getData(url, 60_000)),
    ]);
    expect(needsRefresh).not.toHaveBeenCalled();

    // Populate a session-only feed so it is in the 10 MiB session budget
    // right before going offline.
    expect(
      await resources.getData<{ id: string }>(sessionDataUrl, 0)
    ).toMatchObject({ id: 'live' });

    // Go offline and hold blob XHR completions until every concurrent stale
    // fallback and cold reload (16 MiB total) has run through eviction.
    http.clear();
    const gatedReads: Array<() => void> = [];
    const send = MockXHR.prototype.send;
    vi.spyOn(MockXHR.prototype, 'send').mockImplementation(function (
      this: MockXHR
    ) {
      if (this.url.startsWith('blob:') && this.responseType === 'blob') {
        gatedReads.push(() => send.call(this));
        return;
      }
      send.call(this);
    });

    const offlineReads = Promise.all([
      resources.getData<{ id: string }>(sessionDataUrl, 0),
      ...dataUrls.map((url) => resources.getData<{ id: number }>(url, 0)),
    ]);
    await vi.waitFor(() => expect(gatedReads).toHaveLength(4));
    gatedReads.splice(0).forEach((resume) => resume());

    const results = await offlineReads;
    expect(results.map((entry) => entry?.id)).toEqual(['live', 1, 2, 3]);
    expect(
      (await storage.listFiles())
        .filter((item) => item.url.startsWith('blob:'))
        .reduce((sum, item) => sum + item.size, 0)
    ).toBeLessThanOrEqual(MAX_RUNTIME_TEXT_BYTES);
  });
});

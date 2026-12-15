import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Runs sw.js against a fake worker global, Cache Storage and network.
type Handler = (event: unknown) => void;

const ORIGIN = 'https://castmill.example';
const PAGE = `${ORIGIN}/`;

class FakeResponse {
  constructor(
    readonly body: string,
    readonly status = 200,
    readonly redirected = false
  ) {}
  get ok() {
    return this.status >= 200 && this.status < 300;
  }
  clone() {
    return new FakeResponse(this.body, this.status, this.redirected);
  }
  async text() {
    return this.body;
  }
}

interface FakeRequest {
  url: string;
  method: string;
  mode: string;
  cache: string;
  clone(): FakeRequest;
}

function req(url: string, mode = 'navigate', cache = 'default'): FakeRequest {
  const r: FakeRequest = { url, method: 'GET', mode, cache, clone: () => r };
  return r;
}

const key = (r: FakeRequest | string) =>
  typeof r === 'string' ? new URL(r, ORIGIN).href : r.url;

let handlers: Record<string, Handler>;
let stored: Map<string, FakeResponse>;
// How cache writes behave: store, fail, or never finish.
let put: 'store' | 'fail' | 'stall';
let fetchMock: ReturnType<typeof vi.fn>;
// What the last fetch event asked to wait for (event.waitUntil).
let waiting: Promise<unknown>[] = [];

function load() {
  const src = readFileSync(join(__dirname, 'sw.js'), 'utf8');
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, h: Handler) => (handlers[type] = h),
    skipWaiting: () => {},
    clients: { claim: async () => {} },
  };
  const caches = {
    open: async () => ({
      put: (r: FakeRequest | string, res: FakeResponse) => {
        if (put === 'fail') return Promise.reject(new Error('QuotaExceeded'));
        if (put === 'stall') return new Promise(() => {});
        stored.set(key(r), res);
        return Promise.resolve();
      },
    }),
    match: async (r: FakeRequest | string) => stored.get(key(r)),
    keys: async () => [],
    delete: async () => true,
  };
  new Function('self', 'caches', 'fetch', src)(self, caches, fetchMock);
}

// The fetch event's response, or undefined when the worker lets the
// browser handle the request.
function dispatch(request: FakeRequest): Promise<FakeResponse> | undefined {
  let response: Promise<FakeResponse> | undefined;
  waiting = [];
  handlers.fetch({
    request,
    respondWith: (p: Promise<FakeResponse>) => (response = p),
    waitUntil: (p: Promise<unknown>) => waiting.push(p),
  });
  return response;
}

function respond(request: FakeRequest): Promise<FakeResponse> {
  const response = dispatch(request);
  if (!response) throw new Error('the worker did not respond');
  return response;
}

function install(): Promise<unknown> {
  let installed: Promise<unknown> | undefined;
  handlers.install({ waitUntil: (p: Promise<unknown>) => (installed = p) });
  if (!installed) throw new Error('install did not wait');
  return installed;
}

beforeEach(() => {
  handlers = {};
  stored = new Map();
  put = 'store';
  fetchMock = vi.fn();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  load();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('player service worker', () => {
  it('caches the player page and serves it when offline', async () => {
    fetchMock.mockResolvedValueOnce(new FakeResponse('player'));
    expect((await respond(req(PAGE))).body).toBe('player');
    expect(stored.get(PAGE)?.body).toBe('player');

    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    expect((await respond(req(PAGE))).body).toBe('player');
  });

  it('leaves other pages to the browser', () => {
    expect(dispatch(req(`${ORIGIN}/admin/users`))).toBeUndefined();
    expect(dispatch(req(`${ORIGIN}/help.html`))).toBeUndefined();
    expect(dispatch(req('https://other.example/'))).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('caches the player and its code when installed', async () => {
    const html =
      '<link rel="stylesheet" href="/assets/app-1.css?vsn=d">' +
      '<script src="/assets/device-2.js?vsn=d"></script>' +
      '<link rel="preload" href="/assets/device-2.js?vsn=d">' +
      '<link rel="icon" href="/favicon.png">' +
      '<script src="https://cdn.example/x.js"></script>';
    fetchMock.mockImplementation(async (url: string) =>
      url === '/' ? new FakeResponse(html) : new FakeResponse(`code ${url}`)
    );
    await install();

    expect([...stored.keys()].sort()).toEqual([
      PAGE,
      `${ORIGIN}/assets/app-1.css?vsn=d`,
      `${ORIGIN}/assets/device-2.js?vsn=d`,
    ]);
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    expect((await respond(req(PAGE))).body).toBe(html);
  });

  it('installs even when the player page cannot be fetched', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(install()).resolves.toBeUndefined();
    expect(stored.size).toBe(0);
  });

  it('serves the cached page when the network does not answer', async () => {
    stored.set(PAGE, new FakeResponse('cached'));
    vi.useFakeTimers();
    fetchMock.mockReturnValueOnce(new Promise(() => {}));
    const response = respond(req(PAGE));
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await response).body).toBe('cached');
  });

  it('keeps the worker alive to cache a response that arrives late', async () => {
    stored.set(PAGE, new FakeResponse('cached'));
    vi.useFakeTimers();
    let answer!: (r: FakeResponse) => void;
    fetchMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const response = respond(req(PAGE));
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await response).body).toBe('cached');

    expect(waiting).toHaveLength(1);
    answer(new FakeResponse('late'));
    await Promise.all(waiting);
    expect(stored.get(PAGE)?.body).toBe('late');
  });

  it('serves the cached page when caching the response stalls', async () => {
    stored.set(PAGE, new FakeResponse('cached'));
    put = 'stall'; // e.g. a body that stops arriving
    vi.useFakeTimers();
    fetchMock.mockResolvedValueOnce(new FakeResponse('fresh'));
    const response = respond(req(PAGE));
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await response).body).toBe('cached');
  });

  it('caches a page that arrives after the timeout', async () => {
    vi.useFakeTimers();
    let answer!: (r: FakeResponse) => void;
    fetchMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const response = respond(req(PAGE));
    await vi.advanceTimersByTimeAsync(15_000);
    answer(new FakeResponse('late'));
    expect((await response).body).toBe('late');
    expect(stored.get(PAGE)?.body).toBe('late');

    vi.useRealTimers();
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    expect((await respond(req(PAGE))).body).toBe('late');
  });

  it('fails when offline and nothing is cached', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(respond(req(PAGE))).rejects.toThrow('Failed to fetch');
  });

  it('uses the cached page on server errors', async () => {
    stored.set(PAGE, new FakeResponse('cached'));
    fetchMock.mockResolvedValueOnce(new FakeResponse('bad gateway', 502));
    expect((await respond(req(PAGE))).body).toBe('cached');
  });

  it('returns server errors when nothing is cached', async () => {
    fetchMock.mockResolvedValueOnce(new FakeResponse('bad gateway', 502));
    expect((await respond(req(PAGE))).status).toBe(502);
  });

  it('returns the fresh page when it cannot be cached', async () => {
    stored.set(PAGE, new FakeResponse('old'));
    put = 'fail';
    fetchMock.mockResolvedValueOnce(new FakeResponse('new'));
    expect((await respond(req(PAGE))).body).toBe('new');
  });

  it('does not cache redirects or errors', async () => {
    fetchMock.mockResolvedValueOnce(new FakeResponse('moved', 200, true));
    await respond(req(PAGE));
    fetchMock.mockResolvedValueOnce(new FakeResponse('missing', 404));
    await respond(req(PAGE));
    expect(stored.size).toBe(0);
  });

  it('still caches app code by extension', async () => {
    const js = `${ORIGIN}/assets/device-abc.js`;
    fetchMock.mockResolvedValueOnce(new FakeResponse('code'));
    await respond(req(js, 'cors'));
    expect(stored.get(js)?.body).toBe('code');
  });
});

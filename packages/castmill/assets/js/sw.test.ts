import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Runs sw.js against a fake worker global, Cache Storage and network.
type Handler = (event: unknown) => void;

class FakeResponse {
  constructor(
    readonly body: string,
    readonly ok = true,
    readonly redirected = false
  ) {}
  clone() {
    return new FakeResponse(this.body, this.ok, this.redirected);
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

let handlers: Record<string, Handler>;
let stored: Map<string, FakeResponse>;
let fetchMock: ReturnType<typeof vi.fn>;

function load() {
  const src = readFileSync(join(__dirname, 'sw.js'), 'utf8');
  const self = {
    addEventListener: (type: string, h: Handler) => (handlers[type] = h),
    skipWaiting: () => {},
    clients: { claim: async () => {} },
  };
  const caches = {
    open: async () => ({
      put: async (r: FakeRequest, res: FakeResponse) => stored.set(r.url, res),
    }),
    match: async (r: FakeRequest) => stored.get(r.url),
    keys: async () => [],
    delete: async () => true,
  };
  new Function('self', 'caches', 'fetch', src)(self, caches, fetchMock);
}

function dispatch(request: FakeRequest): Promise<FakeResponse> {
  let response: Promise<FakeResponse> | undefined;
  handlers.fetch({
    request,
    respondWith: (p: Promise<FakeResponse>) => (response = p),
  });
  if (!response) throw new Error('the worker did not respond');
  return response;
}

beforeEach(() => {
  handlers = {};
  stored = new Map();
  fetchMock = vi.fn();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  load();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('player service worker', () => {
  const page = 'https://castmill.example/';

  it('caches the player page and serves it when offline', async () => {
    fetchMock.mockResolvedValueOnce(new FakeResponse('player'));
    expect((await dispatch(req(page))).body).toBe('player');
    expect(stored.get(page)?.body).toBe('player');

    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    expect((await dispatch(req(page))).body).toBe('player');
  });

  it('serves the cached page when the network does not answer', async () => {
    stored.set(page, new FakeResponse('cached'));
    vi.useFakeTimers();
    fetchMock.mockReturnValueOnce(new Promise(() => {}));
    const response = dispatch(req(page));
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await response).body).toBe('cached');
  });

  it('keeps waiting for the network when nothing is cached', async () => {
    vi.useFakeTimers();
    let answer!: (r: FakeResponse) => void;
    fetchMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const response = dispatch(req(page));
    await vi.advanceTimersByTimeAsync(15_000);
    answer(new FakeResponse('late'));
    expect((await response).body).toBe('late');
  });

  it('fails when offline and nothing is cached', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(dispatch(req(page))).rejects.toThrow('Failed to fetch');
  });

  it('does not cache redirects or errors', async () => {
    fetchMock.mockResolvedValueOnce(new FakeResponse('moved', true, true));
    await dispatch(req(page));
    fetchMock.mockResolvedValueOnce(new FakeResponse('down', false));
    await dispatch(req(page));
    expect(stored.size).toBe(0);
  });

  it('still caches app code by extension', async () => {
    const js = 'https://castmill.example/assets/device-abc.js';
    fetchMock.mockResolvedValueOnce(new FakeResponse('code'));
    await dispatch(req(js, 'cors'));
    expect(stored.get(js)?.body).toBe('code');
  });
});

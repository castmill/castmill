import { Blob as NodeBlob } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

class MockXHR {
  static last: MockXHR;
  status = 200;
  response: Blob = new Blob();
  responseType = '';
  onload?: () => void;
  onerror?: () => void;
  onabort?: () => void;
  ontimeout?: () => void;
  open = vi.fn();
  send = vi.fn();
  abort = vi.fn(() => this.onabort?.());

  constructor() {
    MockXHR.last = this;
  }
}

const nativeFetch = vi.fn();

beforeEach(async () => {
  vi.resetModules();
  nativeFetch.mockReset();
  vi.stubGlobal('fetch', nativeFetch);
  vi.stubGlobal('Blob', NodeBlob);
  vi.stubGlobal('XMLHttpRequest', MockXHR);
  await import('./blob-fetch');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Tizen blob fetch fallback', () => {
  it('reads cached channel JSON using XHR even when native fetch exists', async () => {
    const result = fetch('blob:channel', {
      headers: { Accept: 'application/json' },
    });
    expect(MockXHR.last.open).toHaveBeenCalledWith('GET', 'blob:channel');
    expect(MockXHR.last.responseType).toBe('blob');
    expect(MockXHR.last.send).toHaveBeenCalledWith();
    MockXHR.last.response = new Blob(['{"title":"Test"}'], {
      type: 'application/json',
    });
    MockXHR.last.onload?.();
    const response = await result;
    expect(response.ok).toBe(true);
    expect(await response.json()).toEqual({ title: 'Test' });
    expect(nativeFetch).not.toHaveBeenCalled();
  });

  it('reads cached widget code from a URL object', async () => {
    const result = fetch(new URL('blob:https://example.com/widget'));
    MockXHR.last.response = new Blob(['export default 42'], {
      type: 'text/javascript',
    });
    MockXHR.last.onload?.();
    expect(await (await result).text()).toBe('export default 42');
  });

  it('reads a blob Request through XHR', async () => {
    const result = fetch(new Request('blob:https://example.com/resource'));
    expect(MockXHR.last.open).toHaveBeenCalledWith(
      'GET',
      'blob:https://example.com/resource'
    );
    MockXHR.last.onload?.();
    expect((await result).ok).toBe(true);
  });

  it('passes non-blob requests and their options to native fetch', async () => {
    const init = { method: 'POST', body: 'data' };
    await fetch('https://example.com/api', init);
    expect(nativeFetch).toHaveBeenCalledWith('https://example.com/api', init);
  });

  it('passes non-GET blob requests to native fetch', async () => {
    await fetch('blob:resource', { method: 'POST' });
    expect(nativeFetch).toHaveBeenCalledWith('blob:resource', {
      method: 'POST',
    });
  });

  it('accepts a successful blob read with status zero', async () => {
    const result = fetch('blob:resource');
    MockXHR.last.status = 0;
    MockXHR.last.onload?.();
    expect((await result).ok).toBe(true);
  });

  it.each([
    ['onerror', 'Network request failed'],
    ['ontimeout', 'Network request timed out'],
    ['onabort', 'Aborted'],
  ] as const)('rejects on %s', async (event, message) => {
    const result = fetch('blob:resource');
    MockXHR.last[event]?.();
    await expect(result).rejects.toThrow(message);
  });

  it('rejects unsuccessful blob reads', async () => {
    const result = fetch('blob:resource');
    MockXHR.last.status = 404;
    MockXHR.last.onload?.();
    await expect(result).rejects.toThrow('Network request failed');
  });

  it('aborts pending reads and rejects already aborted signals', async () => {
    const controller = new AbortController();
    const result = fetch('blob:resource', { signal: controller.signal });
    controller.abort();
    expect(MockXHR.last.abort).toHaveBeenCalledOnce();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    await expect(
      fetch('blob:resource', { signal: controller.signal })
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('removes abort listeners after completion', async () => {
    const controller = new AbortController();
    const result = fetch('blob:resource', { signal: controller.signal });
    const xhr = MockXHR.last;
    xhr.onload?.();
    await result;
    controller.abort();
    expect(xhr.abort).not.toHaveBeenCalled();
  });
});

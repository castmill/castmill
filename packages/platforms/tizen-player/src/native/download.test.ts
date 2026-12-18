import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canDownload, download } from './download';
import { FakeTizen } from '../test-utils/fake-tizen';

const URL_A = 'https://cdn.test/medias/a.mp4';

describe('Tizen downloads', () => {
  let fake: FakeTizen;

  beforeEach(() => {
    fake = new FakeTizen();
    vi.stubGlobal('tizen', fake.api());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('detects the download API', () => {
    expect(canDownload()).toBe(true);
    vi.stubGlobal('tizen', { download: fake.api().download });
    expect(canDownload()).toBe(false);
    vi.stubGlobal('tizen', undefined);
    expect(canDownload()).toBe(false);
  });

  it('rejects without the download API', async () => {
    vi.stubGlobal('tizen', {});
    await expect(download(URL_A, 'wgt-private', 'a')).rejects.toThrow(
      'Tizen download API is unavailable'
    );
  });

  it('downloads a file to the destination', async () => {
    fake.remote.set(URL_A, 'video');
    await download(URL_A, 'wgt-private', 'a.tmp');
    expect(fake.requests[0]).toEqual({
      url: URL_A,
      destination: 'wgt-private',
      fileName: 'a.tmp',
    });
    expect(fake.entries.get('wgt-private/a.tmp')?.content).toBe('video');
  });

  it('rejects failed and cancelled downloads', async () => {
    await expect(download(URL_A, 'wgt-private', 'a')).rejects.toThrow(
      'Download failed: 404'
    );
    fake.onDownload = (_request, listener, id) => listener.oncanceled?.(id);
    await expect(download(URL_A, 'wgt-private', 'a')).rejects.toThrow(
      'Download was cancelled'
    );
  });

  it('rejects when the request cannot start', async () => {
    fake.onDownload = () => {
      throw { name: 'SecurityError' };
    };
    await expect(download(URL_A, 'wgt-private', 'a')).rejects.toThrow(
      'Download failed: SecurityError'
    );
  });

  it('cancels stalled downloads while progress keeps them alive', async () => {
    vi.useFakeTimers();
    let progress: (() => void) | undefined;
    fake.onDownload = (_request, listener, id) => {
      progress = () => listener.onprogress?.(id, 1, 2);
    };
    const pending = download(URL_A, 'wgt-private', 'a', 1000);
    const assertion = expect(pending).rejects.toThrow('Download stalled');
    await vi.advanceTimersByTimeAsync(800);
    progress!();
    await vi.advanceTimersByTimeAsync(800);
    expect(fake.canceled).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    await assertion;
    expect(fake.canceled).toEqual([1]);
  });

  it('still rejects a stalled download whose cancel throws', async () => {
    vi.useFakeTimers();
    fake.onDownload = () => undefined;
    const api = fake.api();
    api.download!.cancel = () => {
      throw new Error('already finished');
    };
    vi.stubGlobal('tizen', api);
    const pending = download(URL_A, 'wgt-private', 'a', 10);
    const assertion = expect(pending).rejects.toThrow('Download stalled');
    await vi.advanceTimersByTimeAsync(10);
    await assertion;
  });
});

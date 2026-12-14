import { vi, describe, it, beforeEach, afterEach, expect } from 'vitest';
import { StoreOptions } from '@castmill/cache';
import { EventEmitter } from 'events';
import { PassThrough, Writable } from 'stream';

import {
  DOWNLOAD_IDLE_TIMEOUT_MS,
  initStorage,
  listFiles,
  storeFile,
  retrieveFile,
  deleteFile,
  deleteAllFiles,
} from '../../src/main/api/file-system';

vi.mock('fs/promises', () => ({
  writeFile: vi.fn(() => Promise.resolve()),
  readFile: vi.fn(() => Promise.resolve('test data')),
  mkdir: vi.fn(() => Promise.resolve()),
  readdir: vi.fn(() => Promise.resolve([])), // No files initially
  rename: vi.fn(() => Promise.resolve()),
  unlink: vi.fn(() => Promise.resolve()),
  stat: vi.fn(() => Promise.resolve({ size: 9 })),
}));

vi.mock('fs', () => ({
  createWriteStream: vi.fn(() => ({ write: vi.fn(() => {}) })),
}));

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => '/mock/user/data'),
  },
  net: {
    request: vi.fn(() => ({})),
  },
}));

import { writeFile, readdir, stat, unlink } from 'fs/promises';
import { createWriteStream, Dirent, Stats, WriteStream } from 'fs';
import { net, ClientRequest } from 'electron';

type MockResponse = PassThrough & { statusCode: number };
type MockRequest = EventEmitter & {
  abort: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
  response?: MockResponse;
};

const flush = () => new Promise((r) => setTimeout(r, 0));

/* Mock net.request; `respond` emits a real Readable response. */
function mockRequest(statusCode = 200, autoRespond = true) {
  const request = new EventEmitter() as MockRequest;
  request.abort = vi.fn();
  const respond = () => {
    const response = new PassThrough() as MockResponse;
    response.statusCode = statusCode;
    request.response = response;
    request.emit('response', response);
    return response;
  };
  request.end = vi.fn(() => {
    if (autoRespond) queueMicrotask(respond);
  });
  vi.mocked(net.request).mockImplementation(
    () => request as unknown as ClientRequest
  );
  return { request, respond };
}

function memoryWriteStream(
  opts: { highWaterMark?: number; slow?: boolean } = {}
) {
  const chunks: string[] = [];
  const pendingCallbacks: (() => void)[] = [];
  const stream = new Writable({
    highWaterMark: opts.highWaterMark,
    write(chunk, _enc, cb) {
      chunks.push(String(chunk));
      if (opts.slow) pendingCallbacks.push(() => cb());
      else cb();
    },
  }) as unknown as WriteStream;
  vi.mocked(createWriteStream).mockImplementation(() => stream);
  return { stream, chunks, pendingCallbacks };
}

describe('File System', () => {
  const testDir = 'test-dir';

  beforeEach(async () => {
    vi.resetAllMocks();
  });

  it('should retrieve a file path if file exists', async () => {
    const url = 'http://example.com/image.png';
    const filePath = await retrieveFile(testDir, url);

    expect(filePath).to.include(testDir);
  });

  it('should return undefined if file does not exist', async () => {
    vi.mocked(stat).mockRejectedValueOnce(new Error('File not found'));
    const url = 'http://example.com/image.png';
    const filePath = await retrieveFile(testDir, url);

    expect(filePath).to.equal(undefined);
  });

  it('should list files with details', async () => {
    vi.mocked(readdir).mockResolvedValueOnce([
      'image.png',
    ] as unknown as Dirent[]);
    vi.mocked(stat).mockResolvedValueOnce({ size: 9 } as unknown as Stats);

    const fileList = await listFiles(testDir);

    expect(fileList.length).to.equal(1);
    expect(fileList[0].size).to.equal(9);
  });

  it('should delete a file', async () => {
    vi.mocked(unlink).mockResolvedValueOnce();
    const url = 'http://example.com/image.png';
    await deleteFile(testDir, url);

    expect(unlink).toHaveBeenCalled();
  });

  it('should delete all files in the directory', async () => {
    vi.mocked(readdir).mockResolvedValueOnce([
      'image.png',
      'image2.png',
    ] as unknown as Dirent[]);
    vi.mocked(unlink).mockResolvedValue();
    await deleteAllFiles(testDir);

    expect(unlink).toHaveBeenCalledTimes(2);
  });

  describe('initStorage', () => {
    it('removes stale temp files and ignores per-file errors', async () => {
      vi.mocked(readdir).mockResolvedValueOnce([
        'a.png',
        'b.png-123.tmp',
        'c.png-456.tmp',
      ] as unknown as Dirent[]);
      vi.mocked(unlink)
        .mockRejectedValueOnce(
          Object.assign(new Error('busy'), { code: 'EBUSY' })
        )
        .mockResolvedValueOnce();

      await expect(initStorage(testDir)).resolves.toBeUndefined();

      const unlinked = vi.mocked(unlink).mock.calls.map(([p]) => String(p));
      expect(unlinked).toHaveLength(2);
      expect(unlinked.every((p) => p.endsWith('.tmp'))).toBe(true);
      expect(unlinked.some((p) => p.endsWith('a.png'))).toBe(false);
    });

    it('does not delete the temp file of an in-flight download', async () => {
      const { request } = mockRequest();
      vi.mocked(createWriteStream).mockImplementation(
        () => new Writable({ write: (_c, _e, cb) => cb() }) as WriteStream
      );
      const pending = storeFile(testDir, 'http://example.com/a.png');
      await flush();
      const tempPath = String(vi.mocked(createWriteStream).mock.calls[0][0]);
      const tempName = tempPath.split('/').pop()!;
      vi.mocked(readdir).mockResolvedValueOnce([
        tempName,
      ] as unknown as Dirent[]);
      vi.mocked(unlink).mockResolvedValue();

      await initStorage(testDir);

      expect(unlink).not.toHaveBeenCalled();
      request.response!.end();
      vi.mocked(stat).mockResolvedValueOnce({ size: 1 } as unknown as Stats);
      await pending;
    });
  });

  describe('Downloading', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('should download a file from a URL and write it to the file system', async () => {
      vi.mocked(stat).mockResolvedValueOnce({ size: 9 } as unknown as Stats);
      const { request } = mockRequest();
      const { chunks } = memoryWriteStream();

      const pending = storeFile(testDir, 'http://example.com/image.png');
      await flush();
      request.response!.end('test data');
      const result = await pending;

      expect(result.result.code).to.equal('SUCCESS');
      expect(chunks.join('')).to.equal('test data');
      expect(request.abort).not.toHaveBeenCalled();
    });

    it('should return error if data cannot be stored', async () => {
      vi.mocked(writeFile).mockRejectedValueOnce(
        new Error('Failed to store file')
      );
      const opts: StoreOptions = {
        headers: {
          Authorization: 'Bearer token',
        },
      };
      const url = 'http://example.com/image.png';

      const result = await storeFile(testDir, url, opts);

      expect(result.result.code).to.equal('FAILURE');
      expect(unlink).toHaveBeenCalledOnce();
    });

    it('drains and aborts the response on a non-200 status', async () => {
      const { request } = mockRequest(404, false);
      memoryWriteStream();
      vi.mocked(net.request).mockImplementation(() => {
        queueMicrotask(() => {
          const response = new PassThrough() as MockResponse;
          response.statusCode = 404;
          response.write('Not Found');
          vi.spyOn(response, 'resume');
          request.response = response;
          request.emit('response', response);
        });
        return request as unknown as ClientRequest;
      });

      const result = await storeFile(testDir, 'http://example.com/image.png');

      expect(result.result.code).to.equal('FAILURE');
      expect(request.response!.resume).toHaveBeenCalled();
      expect(request.response!.isPaused()).toBe(false);
      expect(request.abort).toHaveBeenCalledOnce();
      expect(createWriteStream).not.toHaveBeenCalled();
    });

    it('should return error and destroy the file if the response errors', async () => {
      const { request } = mockRequest();
      const { stream } = memoryWriteStream();

      const pending = storeFile(testDir, 'http://example.com/image.png');
      await flush();
      request.response!.destroy(new Error('Failed to download file'));
      const result = await pending;

      expect(result.result.code).to.equal('FAILURE');
      expect(stream.destroyed).toBe(true);
      expect(request.abort).toHaveBeenCalledOnce();
    });

    it('destroys the response when the file cannot be written', async () => {
      const { request } = mockRequest();
      const { stream } = memoryWriteStream();

      const pending = storeFile(testDir, 'http://example.com/image.png');
      await flush();
      stream.destroy(Object.assign(new Error('full'), { code: 'ENOSPC' }));
      const result = await pending;

      expect(result.result.code).to.equal('FAILURE');
      expect(request.response!.destroyed).toBe(true);
      expect(request.abort).toHaveBeenCalledOnce();
      expect(unlink).toHaveBeenCalledOnce();
    });

    it('applies backpressure when the disk is slower than the network', async () => {
      const { request } = mockRequest();
      const { pendingCallbacks } = memoryWriteStream({
        highWaterMark: 4,
        slow: true,
      });

      const pending = storeFile(testDir, 'http://example.com/video.mp4');
      await flush();
      const response = request.response!;
      response.write('chunk-1');
      response.write('chunk-2');
      await flush();

      expect(response.isPaused()).toBe(true);

      vi.mocked(stat).mockResolvedValueOnce({ size: 14 } as unknown as Stats);
      response.end();
      for (let i = 0; i < 10; i++) {
        pendingCallbacks.splice(0).forEach((cb) => cb());
        await flush();
      }
      expect((await pending).result.code).toBe('SUCCESS');
    });

    it('aborts a download whose body stalls', async () => {
      vi.useFakeTimers();
      const { request } = mockRequest();
      const { stream } = memoryWriteStream();

      const pending = storeFile(testDir, 'http://example.com/image.png');
      await vi.advanceTimersByTimeAsync(0);
      request.response!.write('partial');
      await vi.advanceTimersByTimeAsync(DOWNLOAD_IDLE_TIMEOUT_MS - 1);
      // Data re-arms the idle timer
      request.response!.write('more');
      await vi.advanceTimersByTimeAsync(DOWNLOAD_IDLE_TIMEOUT_MS - 1);
      expect(request.abort).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      const result = await pending;

      expect(result.result.code).to.equal('FAILURE');
      expect(result.result.errMsg).toMatch(/timed out/);
      expect(request.abort).toHaveBeenCalledOnce();
      expect(stream.destroyed).toBe(true);
      expect(request.response!.destroyed).toBe(true);
      expect(unlink).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('aborts a request that never receives a response', async () => {
      vi.useFakeTimers();
      const { request } = mockRequest(200, false);

      const pending = storeFile(testDir, 'http://example.com/image.png');
      await vi.advanceTimersByTimeAsync(DOWNLOAD_IDLE_TIMEOUT_MS);
      const result = await pending;

      expect(result.result.code).to.equal('FAILURE');
      expect(request.abort).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});

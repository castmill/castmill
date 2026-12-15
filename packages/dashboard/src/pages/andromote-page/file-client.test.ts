import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FileClient,
  FsError,
  joinPath,
  parentPath,
  type FileTransport,
} from './file-client';
import { decodeFrame, FILE_CHUNK_SIZE } from './protocol';

const KiB = 1024;

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

class Transport implements FileTransport {
  sent: any[] = [];
  binary: Uint8Array[] = [];
  online = true;
  send = vi.fn((message: any) => {
    if (!this.online) return false;
    this.sent.push(message);
    return true;
  });
  sendBinary = vi.fn((bytes: Uint8Array) => {
    if (!this.online) return false;
    this.binary.push(bytes);
    return true;
  });
  last(t: string) {
    return [...this.sent].reverse().find((m) => m.t === t);
  }
}

describe('path helpers', () => {
  it('joins and splits paths', () => {
    expect(joinPath('/sdcard/', 'a')).toBe('/sdcard/a');
    expect(joinPath('/', 'a')).toBe('/a');
    expect(parentPath('/sdcard/a/b/')).toBe('/sdcard/a');
    expect(parentPath('/sdcard')).toBe('/');
    expect(parentPath('/')).toBe('/');
  });

  it('normalizes unknown error codes', () => {
    expect(new FsError('busy').code).toBe('busy');
    expect(new FsError('weird', 'msg')).toMatchObject({
      code: 'unknown',
      message: 'msg',
    });
  });
});

describe('FileClient', () => {
  let transport: Transport;
  let client: FileClient;

  beforeEach(() => {
    transport = new Transport();
    client = new FileClient(transport, 1000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('lists a directory with folders first', async () => {
    const listing = client.list('/sdcard');
    const request = transport.last('fs_list');
    expect(request).toEqual({ t: 'fs_list', path: '/sdcard', req: 1 });
    expect(client.handleEvent({ t: 'fs_result', req: 99, ok: true })).toBe(
      true
    );
    client.handleEvent({
      t: 'fs_result',
      req: 1,
      ok: true,
      entries: [
        { name: 'b.txt', dir: false, size: 1, mtime: 0 },
        { name: 'Zed', dir: true, size: 0, mtime: 0 },
        { name: 'A.txt', dir: false, size: 1, mtime: 0 },
        { name: 'alpha', dir: true, size: 0, mtime: 0 },
      ],
    });
    expect((await listing).map((e) => e.name)).toEqual([
      'alpha',
      'Zed',
      'A.txt',
      'b.txt',
    ]);
  });

  it('handles results without entries and non-file events', async () => {
    const listing = client.list('/');
    client.handleEvent({ t: 'fs_result', req: 1, ok: true });
    expect(await listing).toEqual([]);
    expect(client.handleEvent({ t: 'clipboard' })).toBe(false);
  });

  it('sends mkdir, delete and rename and rejects device errors', async () => {
    const mkdir = client.mkdir('/sdcard/new');
    client.handleEvent({ t: 'fs_result', req: 1, ok: true });
    await mkdir;

    const remove = client.remove('/sdcard/x');
    client.handleEvent({
      t: 'fs_result',
      req: 2,
      ok: false,
      error: 'permission_denied',
      message: 'nope',
    });
    await expect(remove).rejects.toMatchObject({ code: 'permission_denied' });

    const rename = client.rename('/a', '/b');
    expect(transport.last('fs_rename')).toEqual({
      t: 'fs_rename',
      from: '/a',
      to: '/b',
      req: 3,
    });
    client.handleEvent({ t: 'fs_result', req: 3, ok: true });
    await rename;
  });

  it('rejects requests when not connected', async () => {
    transport.online = false;
    await expect(client.list('/')).rejects.toMatchObject({
      code: 'disconnected',
    });
  });

  it('times out requests', async () => {
    vi.useFakeTimers();
    const listing = client.list('/');
    vi.advanceTimersByTime(1000);
    await expect(listing).rejects.toMatchObject({ code: 'timeout' });
  });

  it('downloads with an fs_ack every 256 KiB', async () => {
    const progress = vi.fn();
    const { id, promise } = client.download('/sdcard/big.bin', progress);
    expect(transport.last('fs_download')).toEqual({
      t: 'fs_download',
      req: 1,
      transfer: id,
      path: '/sdcard/big.bin',
    });
    const size = 600 * KiB;
    client.handleEvent({ t: 'fs_download_start', req: 1, transfer: id, size });
    await flush();
    expect(progress).toHaveBeenLastCalledWith(0, size);

    let offset = 0;
    while (offset < size) {
      const length = Math.min(FILE_CHUNK_SIZE, size - offset);
      client.handleFileData({
        transferId: id,
        offset,
        data: new Uint8Array(length).fill(offset / FILE_CHUNK_SIZE),
      });
      offset += length;
    }
    // Unknown transfers are ignored.
    client.handleFileData({
      transferId: 999,
      offset: 0,
      data: new Uint8Array(1),
    });

    const acks = transport.sent.filter((m) => m.t === 'fs_ack');
    expect(acks).toEqual([
      { t: 'fs_ack', transfer: id, offset: 256 * KiB },
      { t: 'fs_ack', transfer: id, offset: 512 * KiB },
    ]);

    client.handleEvent({ t: 'fs_download_end', transfer: id });
    const blob = await promise;
    expect(blob.size).toBe(size);
    expect(progress).toHaveBeenLastCalledWith(size, size);
  });

  it('fails a download whose size does not match', async () => {
    const { id, promise } = client.download('/a');
    client.handleEvent({
      t: 'fs_download_start',
      req: 1,
      transfer: id,
      size: 10,
    });
    await flush();
    client.handleFileData({
      transferId: id,
      offset: 0,
      data: new Uint8Array(4),
    });
    client.handleEvent({ t: 'fs_download_end', transfer: id });
    await expect(promise).rejects.toMatchObject({ code: 'io_error' });
    // A second end for the finished transfer is ignored.
    expect(client.handleEvent({ t: 'fs_download_end', transfer: id })).toBe(
      true
    );
  });

  it('cancels a download on an offset gap', async () => {
    const { id, promise } = client.download('/a');
    client.handleEvent({
      t: 'fs_download_start',
      req: 1,
      transfer: id,
      size: 10,
    });
    await flush();
    client.handleFileData({
      transferId: id,
      offset: 5,
      data: new Uint8Array(1),
    });
    await expect(promise).rejects.toMatchObject({ code: 'cancelled' });
    expect(transport.last('fs_cancel')).toEqual({
      t: 'fs_cancel',
      transfer: id,
    });
  });

  it('rejects downloads refused by the device or not sent', async () => {
    const refused = client.download('/missing');
    client.handleEvent({
      t: 'fs_result',
      req: 1,
      ok: false,
      error: 'not_found',
    });
    await expect(refused.promise).rejects.toMatchObject({ code: 'not_found' });

    transport.online = false;
    const offline = client.download('/a');
    await expect(offline.promise).rejects.toMatchObject({
      code: 'disconnected',
    });
  });

  it('fails a download on fs_transfer_error', async () => {
    const { id, promise } = client.download('/a');
    client.handleEvent({
      t: 'fs_download_start',
      req: 1,
      transfer: id,
      size: 1,
    });
    await flush();
    client.handleEvent({
      t: 'fs_transfer_error',
      transfer: id,
      error: 'io_error',
    });
    await expect(promise).rejects.toMatchObject({ code: 'io_error' });
  });

  it('uploads within a 1 MiB window driven by device acks', async () => {
    const size = 1536 * KiB;
    const blob = new Blob([new Uint8Array(size).fill(3)]);
    const progress = vi.fn();
    const { id, promise } = client.upload(
      blob,
      '/sdcard/b.apk',
      true,
      progress
    );
    expect(transport.last('fs_upload')).toEqual({
      t: 'fs_upload',
      req: 1,
      transfer: id,
      path: '/sdcard/b.apk',
      size,
      overwrite: true,
    });
    client.handleEvent({ t: 'fs_upload_ready', req: 1, transfer: id });

    // Stops after 1 MiB without acknowledgement.
    await vi.waitFor(() => expect(transport.binary).toHaveLength(16));
    await new Promise((r) => setTimeout(r, 20));
    expect(transport.binary).toHaveLength(16);
    const first = decodeFrame(transport.binary[0]);
    expect(first).toMatchObject({ file: { transferId: id, offset: 0 } });

    client.handleEvent({ t: 'fs_ack', transfer: id, offset: 512 * KiB });
    await vi.waitFor(() =>
      expect(transport.last('fs_upload_end')).toBeTruthy()
    );
    expect(transport.binary).toHaveLength(24);
    expect(transport.last('fs_upload_end')).toEqual({
      t: 'fs_upload_end',
      transfer: id,
    });
    expect(progress).toHaveBeenLastCalledWith(size, size);

    client.handleEvent({ t: 'fs_upload_done', transfer: id });
    await promise;
    // Acks for finished uploads are ignored.
    expect(client.handleEvent({ t: 'fs_ack', transfer: id, offset: 1 })).toBe(
      true
    );
  });

  it('rejects uploads refused by the device', async () => {
    const { promise } = client.upload(new Blob(['x']), '/sdcard/x', false);
    client.handleEvent({ t: 'fs_result', req: 1, ok: false, error: 'exists' });
    await expect(promise).rejects.toMatchObject({ code: 'exists' });
  });

  it('rejects uploads when offline or when sending data fails', async () => {
    transport.online = false;
    await expect(
      client.upload(new Blob(['x']), '/x').promise
    ).rejects.toMatchObject({ code: 'disconnected' });

    transport.online = true;
    const { id, promise } = client.upload(new Blob(['x']), '/y');
    client.handleEvent({ t: 'fs_upload_ready', req: 2, transfer: id });
    transport.sendBinary.mockReturnValueOnce(false);
    await expect(promise).rejects.toMatchObject({ code: 'disconnected' });
  });

  it('cancels an upload waiting for acknowledgements', async () => {
    const blob = new Blob([new Uint8Array(2048 * KiB)]);
    const { id, promise } = client.upload(blob, '/big');
    client.handleEvent({ t: 'fs_upload_ready', req: 1, transfer: id });
    await vi.waitFor(() => expect(transport.binary).toHaveLength(16));
    client.cancel(id);
    await expect(promise).rejects.toMatchObject({ code: 'cancelled' });
    expect(transport.last('fs_cancel')).toEqual({
      t: 'fs_cancel',
      transfer: id,
    });
    // Unknown transfers are ignored.
    client.cancel(12345);
  });

  it('fails an upload on fs_transfer_error', async () => {
    const { id, promise } = client.upload(new Blob(['abc']), '/y');
    client.handleEvent({ t: 'fs_upload_ready', req: 1, transfer: id });
    await flush();
    client.handleEvent({ t: 'fs_transfer_error', transfer: id, error: 'busy' });
    await expect(promise).rejects.toMatchObject({ code: 'busy' });
  });

  it('fails everything in flight on disconnect', async () => {
    const listing = client.list('/');
    const download = client.download('/a');
    const upload = client.upload(new Blob(['x']), '/b');
    client.handleDisconnect();
    await expect(listing).rejects.toMatchObject({ code: 'disconnected' });
    await expect(download.promise).rejects.toMatchObject({
      code: 'disconnected',
    });
    await expect(upload.promise).rejects.toMatchObject({
      code: 'disconnected',
    });
  });

  it('reads slices with FileReader when Blob.arrayBuffer is missing', async () => {
    const blob = new Blob(['hello']);
    const original = Blob.prototype.arrayBuffer;
    (Blob.prototype as any).arrayBuffer = undefined;
    try {
      const { id, promise } = client.upload(blob, '/h');
      client.handleEvent({ t: 'fs_upload_ready', req: 1, transfer: id });
      await vi.waitFor(() => expect(transport.binary).toHaveLength(1));
      await vi.waitFor(() =>
        expect(transport.last('fs_upload_end')).toBeTruthy()
      );
      client.handleEvent({ t: 'fs_upload_done', transfer: id });
      await promise;
      const frame = decodeFrame(transport.binary[0]) as any;
      expect(new TextDecoder().decode(frame.file.data)).toBe('hello');
    } finally {
      Blob.prototype.arrayBuffer = original;
    }
  });
});

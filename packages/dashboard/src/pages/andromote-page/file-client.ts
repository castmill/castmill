import {
  ControlMessage,
  encodeFileData,
  EventMessage,
  FILE_ACK_INTERVAL,
  FILE_CHUNK_SIZE,
  FILE_WINDOW_SIZE,
  FileData,
} from './protocol';

export interface FsEntry {
  name: string;
  dir: boolean;
  size: number;
  mtime: number;
  link?: boolean;
}

/** Error codes from the device plus local failures. */
export type FsErrorCode =
  | 'permission_denied'
  | 'not_found'
  | 'exists'
  | 'io_error'
  | 'invalid_path'
  | 'busy'
  | 'timeout'
  | 'cancelled'
  | 'disconnected'
  | 'unknown';

const KNOWN_CODES = new Set<FsErrorCode>([
  'permission_denied',
  'not_found',
  'exists',
  'io_error',
  'invalid_path',
  'busy',
  'timeout',
  'cancelled',
  'disconnected',
]);

export class FsError extends Error {
  readonly code: FsErrorCode;

  constructor(code: string, message?: string) {
    super(message || code);
    this.name = 'FsError';
    this.code = KNOWN_CODES.has(code as FsErrorCode)
      ? (code as FsErrorCode)
      : 'unknown';
  }
}

export interface FileTransport {
  send(message: ControlMessage): boolean;
  sendBinary(bytes: Uint8Array): boolean;
}

export interface Transfer<T> {
  id: number;
  promise: Promise<T>;
}

export type ProgressListener = (done: number, total: number) => void;

interface Waiter {
  accept: (message: EventMessage) => boolean;
  resolve: (message: EventMessage) => void;
  reject: (error: FsError) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface DownloadState {
  chunks: Uint8Array[];
  received: number;
  acked: number;
  size: number;
  started: boolean;
  onProgress?: ProgressListener;
  resolve: (blob: Blob) => void;
  reject: (error: FsError) => void;
}

interface UploadState {
  acked: number;
  ackWaiter?: () => void;
  cancelled: boolean;
  reject: (error: FsError) => void;
}

// Slow links (and large directory listings) need patience.
export const REQUEST_TIMEOUT_MS = 90_000;

const readSlice = (blob: Blob, start: number, end: number) => {
  const slice = blob.slice(start, end);
  if (typeof slice.arrayBuffer === 'function') return slice.arrayBuffer();
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(slice);
  });
};

/** Joins a directory and a name into an absolute path. */
export const joinPath = (dir: string, name: string) =>
  `${dir.replace(/\/+$/, '')}/${name}`;

/** Parent of an absolute path ("/" stays "/"). */
export const parentPath = (path: string) => {
  const trimmed = path.replace(/\/+$/, '');
  const index = trimmed.lastIndexOf('/');
  return index <= 0 ? '/' : trimmed.slice(0, index);
};

/**
 * Device file system over CONTROL/EVENT/FILE_DATA frames, with the flow
 * control described in ANDROMOTE.md: the sender keeps at most 1 MiB
 * unacknowledged and the receiver acknowledges every 256 KiB.
 */
export class FileClient {
  private nextReq = 1;
  private nextTransfer = 1;
  private waiters = new Set<Waiter>();
  private downloads = new Map<number, DownloadState>();
  private uploads = new Map<number, UploadState>();

  constructor(
    private readonly transport: FileTransport,
    private readonly timeoutMs = REQUEST_TIMEOUT_MS
  ) {}

  private wait(
    accept: (message: EventMessage) => boolean,
    timeout = this.timeoutMs
  ): Promise<EventMessage> {
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        accept,
        resolve: (message) => {
          this.removeWaiter(waiter);
          resolve(message);
        },
        reject: (error) => {
          this.removeWaiter(waiter);
          reject(error);
        },
      };
      if (timeout > 0) {
        waiter.timer = setTimeout(
          () => waiter.reject(new FsError('timeout')),
          timeout
        );
      }
      this.waiters.add(waiter);
    });
  }

  private removeWaiter(waiter: Waiter) {
    if (waiter.timer !== undefined) clearTimeout(waiter.timer);
    this.waiters.delete(waiter);
  }

  private sendOrThrow(message: ControlMessage) {
    if (!this.transport.send(message)) throw new FsError('disconnected');
  }

  /** Sends a request with a fresh `req` id and waits for its fs_result. */
  private async request(message: ControlMessage): Promise<EventMessage> {
    const req = this.nextReq++;
    const reply = this.wait(
      (event) => event.t === 'fs_result' && event.req === req
    );
    try {
      this.sendOrThrow({ ...message, req });
    } catch (error) {
      reply.catch(() => undefined);
      this.waiters.forEach((w) => {
        if (w.accept({ t: 'fs_result', req })) w.reject(error as FsError);
      });
      throw error;
    }
    const result = await reply;
    if (!result.ok) throw new FsError(result.error, result.message);
    return result;
  }

  async list(path: string): Promise<FsEntry[]> {
    const result = await this.request({ t: 'fs_list', path });
    const entries: FsEntry[] = Array.isArray(result.entries)
      ? result.entries
      : [];
    return [...entries].sort((a, b) =>
      a.dir === b.dir
        ? a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
        : a.dir
          ? -1
          : 1
    );
  }

  async mkdir(path: string) {
    await this.request({ t: 'fs_mkdir', path });
  }

  async remove(path: string) {
    await this.request({ t: 'fs_delete', path });
  }

  async rename(from: string, to: string) {
    await this.request({ t: 'fs_rename', from, to });
  }

  download(path: string, onProgress?: ProgressListener): Transfer<Blob> {
    const req = this.nextReq++;
    const transfer = this.nextTransfer++;
    const promise = new Promise<Blob>((resolve, reject) => {
      const state: DownloadState = {
        chunks: [],
        received: 0,
        acked: 0,
        size: 0,
        started: false,
        onProgress,
        resolve: (blob) => {
          this.downloads.delete(transfer);
          resolve(blob);
        },
        reject: (error) => {
          this.downloads.delete(transfer);
          reject(error);
        },
      };
      this.downloads.set(transfer, state);

      this.wait(
        (event) =>
          event.req === req &&
          (event.t === 'fs_download_start' || event.t === 'fs_result')
      ).then(
        (event) => {
          if (event.t === 'fs_result' && !event.ok) {
            state.reject(new FsError(event.error, event.message));
            return;
          }
          state.started = true;
          state.size = Number(event.size) || 0;
          onProgress?.(state.received, state.size);
        },
        (error) => state.reject(error)
      );

      if (!this.transport.send({ t: 'fs_download', req, transfer, path })) {
        this.waiters.forEach((w) => {
          if (w.accept({ t: 'fs_result', req })) {
            w.reject(new FsError('disconnected'));
          }
        });
      }
    });
    return { id: transfer, promise };
  }

  upload(
    blob: Blob,
    path: string,
    overwrite = false,
    onProgress?: ProgressListener
  ): Transfer<void> {
    const req = this.nextReq++;
    const transfer = this.nextTransfer++;
    const size = blob.size;
    let rejectUpload: (error: FsError) => void = () => undefined;
    const failed = new Promise<never>((_, reject) => {
      rejectUpload = reject;
    });
    failed.catch(() => undefined);
    const state: UploadState = {
      acked: 0,
      cancelled: false,
      reject: (error) => {
        state.cancelled = true;
        state.ackWaiter?.();
        rejectUpload(error);
      },
    };
    this.uploads.set(transfer, state);

    const run = async () => {
      const ready = this.wait(
        (event) =>
          event.req === req &&
          (event.t === 'fs_upload_ready' || event.t === 'fs_result')
      );
      if (
        !this.transport.send({
          t: 'fs_upload',
          req,
          transfer,
          path,
          size,
          overwrite,
        })
      ) {
        ready.catch(() => undefined);
        throw new FsError('disconnected');
      }
      const event = await Promise.race([ready, failed]);
      if (event.t === 'fs_result' && !event.ok) {
        throw new FsError(event.error, event.message);
      }

      let offset = 0;
      onProgress?.(0, size);
      while (offset < size) {
        if (state.cancelled) return;
        if (offset - state.acked >= FILE_WINDOW_SIZE) {
          await new Promise<void>((resolve) => {
            state.ackWaiter = resolve;
          });
          state.ackWaiter = undefined;
          continue;
        }
        const end = Math.min(size, offset + FILE_CHUNK_SIZE);
        const chunk = new Uint8Array(await readSlice(blob, offset, end));
        if (state.cancelled) return;
        if (
          !this.transport.sendBinary(encodeFileData(transfer, offset, chunk))
        ) {
          throw new FsError('disconnected');
        }
        offset = end;
        onProgress?.(offset, size);
      }

      const done = this.wait(
        (event) => event.t === 'fs_upload_done' && event.transfer === transfer,
        0
      );
      this.sendOrThrow({ t: 'fs_upload_end', transfer });
      await Promise.race([done, failed]);
    };

    const promise = Promise.race([run(), failed]).finally(() => {
      this.uploads.delete(transfer);
      this.waiters.forEach((w) => {
        if (
          w.accept({ t: 'fs_upload_done', transfer }) ||
          w.accept({ t: 'fs_upload_ready', req }) ||
          w.accept({ t: 'fs_result', req })
        ) {
          this.removeWaiter(w);
        }
      });
    }) as Promise<void>;
    return { id: transfer, promise };
  }

  /** Cancels a running download or upload. */
  cancel(transfer: number) {
    const download = this.downloads.get(transfer);
    const upload = this.uploads.get(transfer);
    if (!download && !upload) return;
    this.transport.send({ t: 'fs_cancel', transfer });
    download?.reject(new FsError('cancelled'));
    upload?.reject(new FsError('cancelled'));
  }

  /** Feeds an EVENT message; returns true when it was a file event. */
  handleEvent(event: EventMessage): boolean {
    if (!event.t?.startsWith('fs_')) return false;

    for (const waiter of this.waiters) {
      if (waiter.accept(event)) {
        waiter.resolve(event);
        return true;
      }
    }

    const transfer = Number(event.transfer);
    switch (event.t) {
      case 'fs_download_end': {
        const state = this.downloads.get(transfer);
        if (!state) break;
        if (state.size && state.received !== state.size) {
          state.reject(new FsError('io_error'));
        } else {
          state.onProgress?.(state.received, state.received);
          state.resolve(new Blob(state.chunks as BlobPart[]));
        }
        break;
      }
      case 'fs_ack': {
        const state = this.uploads.get(transfer);
        if (!state) break;
        state.acked = Math.max(state.acked, Number(event.offset) || 0);
        state.ackWaiter?.();
        break;
      }
      case 'fs_transfer_error': {
        const error = new FsError(event.error, event.message);
        this.downloads.get(transfer)?.reject(error);
        this.uploads.get(transfer)?.reject(error);
        break;
      }
    }
    return true;
  }

  /** Feeds a FILE_DATA frame for a download. */
  handleFileData(file: FileData) {
    const state = this.downloads.get(file.transferId);
    if (!state) return;
    if (file.offset !== state.received) {
      this.cancel(file.transferId);
      return;
    }
    state.chunks.push(file.data);
    state.received += file.data.length;
    if (state.received - state.acked >= FILE_ACK_INTERVAL) {
      state.acked = state.received;
      this.transport.send({
        t: 'fs_ack',
        transfer: file.transferId,
        offset: state.received,
      });
    }
    state.onProgress?.(state.received, state.size);
  }

  /** Fails everything in flight after the connection dropped. */
  handleDisconnect() {
    const error = new FsError('disconnected');
    [...this.waiters].forEach((waiter) => waiter.reject(error));
    [...this.downloads.values()].forEach((state) => state.reject(error));
    [...this.uploads.values()].forEach((state) => state.reject(error));
  }
}

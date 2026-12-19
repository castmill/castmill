import type {
  Tizen,
  TizenDownloadListener,
  TizenFile,
  TizenFileStream,
} from '../native/samsung';

/** URI prefix of the app's private storage on the fake display. */
export const PRIVATE_URI = 'file:///opt/usr/apps/CstmlPlay0/data';

interface Entry {
  directory: boolean;
  content: string;
}

export interface FakeDownloadRequest {
  url: string;
  destination: string;
  fileName: string;
}

type FailureKey =
  | 'resolve'
  | 'listFiles'
  | 'deleteFile'
  | 'deleteDirectory'
  | 'moveTo'
  | 'openStream'
  | 'createFile'
  | 'systeminfo';

/**
 * An in-memory Tizen filesystem, download manager, and system info, close
 * enough to the device APIs for storage and machine tests.
 */
export class FakeTizen {
  readonly entries = new Map<string, Entry>([
    ['wgt-private', { directory: true, content: '' }],
  ]);
  /** Content served to the download manager, keyed by URL. */
  readonly remote = new Map<string, string>();
  readonly requests: FakeDownloadRequest[] = [];
  readonly canceled: number[] = [];
  failures: Partial<Record<FailureKey, unknown>> = {};
  /** Replace to customise how downloads progress. */
  onDownload?: (
    request: FakeDownloadRequest,
    listener: TizenDownloadListener,
    id: number
  ) => void;
  storage: unknown = {
    units: [
      { type: 'USB_HOST', capacity: 1, availableCapacity: 1 },
      { type: 'INTERNAL', capacity: 8000, availableCapacity: 6000 },
    ],
  };
  cpu: unknown = { load: 0.25 };
  private nextId = 0;

  private fail(key: FailureKey, onError?: (error: unknown) => void): boolean {
    if (!(key in this.failures)) return false;
    onError?.(this.failures[key]);
    return true;
  }

  file(path: string): TizenFile {
    const entries = this.entries;
    const entry = () => {
      const value = entries.get(path);
      if (!value) throw { name: 'NotFoundError', message: `${path} missing` };
      return value;
    };
    return {
      name: path.split('/').pop()!,
      fullPath: path,
      get isDirectory() {
        return entry().directory;
      },
      get fileSize() {
        return new TextEncoder().encode(entry().content).length;
      },
      toURI: () => `${PRIVATE_URI}/${path.replace(/^wgt-private\/?/, '')}`,
      listFiles: (onSuccess, onError) => {
        if (this.fail('listFiles', onError)) return;
        const prefix = `${path}/`;
        onSuccess(
          Array.from(entries.keys())
            .filter(
              (key) =>
                key.startsWith(prefix) &&
                !key.slice(prefix.length).includes('/')
            )
            .map((key) => this.file(key))
        );
      },
      createDirectory: (name) => {
        const child = `${path}/${name}`;
        if (entries.has(child)) throw new Error('IOError: exists');
        entries.set(child, { directory: true, content: '' });
        return this.file(child);
      },
      createFile: (name) => {
        if ('createFile' in this.failures) throw this.failures.createFile;
        const child = `${path}/${name}`;
        if (entries.has(child)) throw new Error('IOError: exists');
        entries.set(child, { directory: false, content: '' });
        return this.file(child);
      },
      resolve: (name) => {
        const child = `${path}/${name}`;
        if (!entries.has(child)) {
          throw { name: 'NotFoundError', message: `${child} missing` };
        }
        return this.file(child);
      },
      deleteFile: (target, onSuccess, onError) => {
        if (this.fail('deleteFile', onError)) return;
        if (!entries.delete(target)) {
          onError?.({ name: 'NotFoundError' });
          return;
        }
        onSuccess?.();
      },
      deleteDirectory: (target, _recursive, onSuccess, onError) => {
        if (this.fail('deleteDirectory', onError)) return;
        for (const key of Array.from(entries.keys())) {
          if (key === target || key.startsWith(`${target}/`)) {
            entries.delete(key);
          }
        }
        onSuccess?.();
      },
      moveTo: (source, destination, _overwrite, onSuccess, onError) => {
        if (this.fail('moveTo', onError)) return;
        const value = entries.get(source);
        if (!value) {
          onError?.({ name: 'NotFoundError' });
          return;
        }
        entries.delete(source);
        entries.set(destination, value);
        onSuccess?.();
      },
      openStream: (mode, onSuccess, onError) => {
        if (this.fail('openStream', onError)) return;
        const value = entry();
        if (mode === 'w') value.content = '';
        const stream: TizenFileStream = {
          read: (count) => value.content.slice(0, count),
          write: (text) => {
            value.content += text;
          },
          close: () => undefined,
        };
        onSuccess(stream);
      },
    };
  }

  write(path: string, content: string): void {
    this.entries.set(path, { directory: false, content });
  }

  private complete(
    request: FakeDownloadRequest,
    listener: TizenDownloadListener,
    id: number
  ): void {
    queueMicrotask(() => {
      const body = this.remote.get(request.url);
      if (body === undefined) {
        listener.onfailed?.(id, { name: 'NetworkError', message: '404' });
        return;
      }
      this.write(`${request.destination}/${request.fileName}`, body);
      listener.onprogress?.(id, body.length, body.length);
      listener.oncompleted?.(id, `${request.destination}/${request.fileName}`);
    });
  }

  api(): Tizen {
    const requests = this.requests;
    function DownloadRequest(
      this: FakeDownloadRequest,
      url: string,
      destination = '',
      fileName = ''
    ) {
      this.url = url;
      this.destination = destination;
      this.fileName = fileName;
    }
    return {
      filesystem: {
        resolve: (location, onSuccess, onError) => {
          if (this.fail('resolve', onError)) return;
          if (!this.entries.has(location)) {
            onError?.({ name: 'NotFoundError' });
            return;
          }
          onSuccess(this.file(location));
        },
      },
      DownloadRequest: DownloadRequest as unknown as Tizen['DownloadRequest'],
      download: {
        start: (request, listener = {}) => {
          const id = ++this.nextId;
          const download = request as FakeDownloadRequest;
          requests.push(download);
          if (this.onDownload) this.onDownload(download, listener, id);
          else this.complete(download, listener, id);
          return id;
        },
        cancel: (id) => {
          this.canceled.push(id);
        },
      },
      systeminfo: {
        getPropertyValue: (property, onSuccess, onError) => {
          if (this.fail('systeminfo', onError)) return;
          onSuccess(property === 'STORAGE' ? this.storage : this.cpu);
        },
        getTotalMemory: () => 4000,
        getAvailableMemory: () => 1500,
      },
    };
  }
}

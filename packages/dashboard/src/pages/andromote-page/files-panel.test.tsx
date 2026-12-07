import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@solidjs/testing-library';
import { createSignal } from 'solid-js';
import { ToastProvider } from '@castmill/ui-common';
import { I18nProvider } from '../../i18n';
import { FileClient, FsEntry, FsError, Transfer } from './file-client';
import { breadcrumbs, FilesPanel, saveBlob } from './files-panel';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

const deferred = <T,>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const ENTRIES: FsEntry[] = [
  { name: 'Download', dir: true, size: 0, mtime: 0 },
  { name: 'notes.txt', dir: false, size: 2048, mtime: 1_700_000_000_000 },
];

describe('breadcrumbs', () => {
  it('splits a path into navigable segments', () => {
    expect(breadcrumbs('/')).toEqual([{ name: '/', path: '/' }]);
    expect(breadcrumbs('/sdcard/Download')).toEqual([
      { name: '/', path: '/' },
      { name: 'sdcard', path: '/sdcard' },
      { name: 'Download', path: '/sdcard/Download' },
    ]);
  });
});

describe('saveBlob', () => {
  it('downloads through a temporary anchor and revokes the URL later', () => {
    vi.useFakeTimers();
    const create = vi.fn(() => 'blob:url');
    const revoke = vi.fn();
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);
    saveBlob('a.txt', new Blob(['x']));
    expect(click).toHaveBeenCalled();
    expect(document.querySelector('a[download]')).toBeNull();
    vi.advanceTimersByTime(30_000);
    expect(revoke).toHaveBeenCalledWith('blob:url');
    click.mockRestore();
    vi.useRealTimers();
  });
});

describe('FilesPanel', () => {
  let client: {
    list: Mock<any[], any>;
    mkdir: Mock<any[], any>;
    rename: Mock<any[], any>;
    remove: Mock<any[], any>;
    download: Mock<any[], any>;
    upload: Mock<any[], any>;
    cancel: Mock<any[], any>;
  };
  let saveFile: Mock<any[], any>;
  let setConnected: (value: boolean) => void;
  let nextTransfer: number;

  const transfer = <T,>(pending: Deferred<T>, progress?: [number, number]) =>
    vi.fn((...args: any[]): Transfer<T> => {
      const onProgress = args.find((arg) => typeof arg === 'function');
      const id = ++nextTransfer;
      queueMicrotask(() => progress && onProgress?.(...progress));
      return { id, promise: pending.promise, cancel: vi.fn() } as any;
    });

  const setup = (connected = true) => {
    const [isConnected, _setConnected] = createSignal(connected);
    setConnected = _setConnected;
    return render(() => (
      <I18nProvider>
        <ToastProvider>
          <FilesPanel
            client={client as unknown as FileClient}
            connected={isConnected}
            onClose={vi.fn()}
            saveFile={saveFile}
          />
        </ToastProvider>
      </I18nProvider>
    ));
  };

  const rootShortcut = () =>
    within(screen.getByRole('group', { name: 'Common folders' })).getByRole(
      'button',
      { name: '/' }
    );

  beforeEach(() => {
    nextTransfer = 0;
    client = {
      list: vi.fn().mockResolvedValue(ENTRIES),
      mkdir: vi.fn().mockResolvedValue(undefined),
      rename: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
      download: vi.fn(),
      upload: vi.fn(),
      cancel: vi.fn(),
    };
    saveFile = vi.fn();
  });

  afterEach(() => cleanup());

  it('lists /sdcard on open and navigates folders', async () => {
    setup();
    expect(client.list).toHaveBeenCalledWith('/sdcard');
    expect(await screen.findByText('notes.txt')).toBeInTheDocument();
    expect(screen.getByText('2 KB', { exact: false })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    await waitFor(() =>
      expect(client.list).toHaveBeenLastCalledWith('/sdcard/Download')
    );
    await screen.findByRole('list', { name: 'Files in /sdcard/Download' });

    fireEvent.click(screen.getByRole('button', { name: '..' }));
    await waitFor(() =>
      expect(client.list).toHaveBeenLastCalledWith('/sdcard')
    );

    fireEvent.click(screen.getByRole('button', { name: '/data/local/tmp' }));
    await waitFor(() =>
      expect(client.list).toHaveBeenLastCalledWith('/data/local/tmp')
    );

    const crumbs = screen.getByRole('navigation', { name: 'Current folder' });
    fireEvent.click(
      await within(crumbs).findByRole('button', { name: 'data' })
    );
    await waitFor(() => expect(client.list).toHaveBeenLastCalledWith('/data'));

    client.list.mockResolvedValueOnce([]);
    fireEvent.click(rootShortcut());
    expect(
      await screen.findByText('This folder is empty.')
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '..' })).toBeNull();
  });

  it('shows list errors and ignores stale responses', async () => {
    const slow = deferred<FsEntry[]>();
    client.list.mockReturnValueOnce(slow.promise);
    client.list.mockRejectedValueOnce(new FsError('permission_denied'));
    setup();
    fireEvent.click(rootShortcut());
    expect(
      await screen.findByText('Permission denied on the device.')
    ).toBeInTheDocument();
    slow.resolve(ENTRIES);
    await Promise.resolve();
    expect(screen.queryByText('notes.txt')).toBeNull();

    client.list.mockRejectedValueOnce(new Error('boom'));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh folder' }));
    expect(
      await screen.findByText('The file operation failed.')
    ).toBeInTheDocument();
  });

  it('does not list while disconnected', () => {
    setup(false);
    expect(client.list).not.toHaveBeenCalled();
    expect(
      screen.getByText('Files are available while the device is connected.')
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Upload' })).toBeDisabled();
  });

  it('creates folders and validates names', async () => {
    setup();
    await screen.findByText('notes.txt');
    fireEvent.click(screen.getByRole('button', { name: 'New folder' }));
    const input = (await screen.findByLabelText('Name')) as HTMLInputElement;
    fireEvent.click(await screen.findByRole('button', { name: 'Create' }));
    expect(
      await screen.findByText('The name or path is not valid.')
    ).toBeInTheDocument();

    client.mkdir.mockRejectedValueOnce(new FsError('exists'));
    fireEvent.input(input, { target: { value: 'Photos' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Create' }));
    expect(
      await screen.findByText('A file or folder with that name already exists.')
    ).toBeInTheDocument();
    expect(client.mkdir).toHaveBeenCalledWith('/sdcard/Photos');

    fireEvent.click(await screen.findByRole('button', { name: 'Create' }));
    await waitFor(() => expect(screen.queryByLabelText('Name')).toBeNull());
    expect(client.mkdir).toHaveBeenCalledTimes(2);
  });

  it('renames entries and can cancel the prompt', async () => {
    setup();
    await screen.findByText('notes.txt');
    fireEvent.click(screen.getByRole('button', { name: 'Rename notes.txt' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByLabelText('Name')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: 'Rename notes.txt' }));
    const input = (await screen.findByLabelText('Name')) as HTMLInputElement;
    expect(input.value).toBe('notes.txt');
    fireEvent.input(input, { target: { value: 'todo.txt' } });
    fireEvent.submit(input.closest('form')!);
    await waitFor(() =>
      expect(client.rename).toHaveBeenCalledWith(
        '/sdcard/notes.txt',
        '/sdcard/todo.txt'
      )
    );
  });

  it('deletes after confirmation and reports failures', async () => {
    setup();
    await screen.findByText('notes.txt');
    fireEvent.click(screen.getByRole('button', { name: 'Delete Download' }));
    expect(
      await screen.findByText(/The folder "Download" and everything/)
    ).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(client.remove).not.toHaveBeenCalled();
    // ConfirmDialog calls onClose again after its 300 ms close animation.
    await new Promise((resolve) => setTimeout(resolve, 350));

    fireEvent.click(screen.getByRole('button', { name: 'Delete notes.txt' }));
    expect(
      await screen.findByText(/"notes.txt" will be permanently deleted/)
    ).toBeInTheDocument();
    client.remove.mockRejectedValueOnce(new FsError('io_error'));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    await waitFor(() =>
      expect(client.remove).toHaveBeenCalledWith('/sdcard/notes.txt')
    );
    expect(
      await screen.findByText('The device could not read or write the file.')
    ).toBeInTheDocument();
  });

  it('downloads files with progress and saves the result', async () => {
    const pending = deferred<Blob>();
    client.download = transfer(pending, [512, 2048]);
    setup();
    await screen.findByText('notes.txt');
    fireEvent.click(screen.getByRole('button', { name: 'Download notes.txt' }));
    expect(client.download.mock.calls[0][0]).toBe('/sdcard/notes.txt');
    expect(
      await screen.findByText('Downloading notes.txt')
    ).toBeInTheDocument();
    expect(await screen.findByText('512 B of 2 KB')).toBeInTheDocument();
    const progress = screen.getByLabelText(
      'Progress of notes.txt'
    ) as HTMLProgressElement;
    expect(progress.value).toBe(25);

    const blob = new Blob(['data']);
    pending.resolve(blob);
    expect(await screen.findByText('Completed')).toBeInTheDocument();
    expect(saveFile).toHaveBeenCalledWith('notes.txt', blob);

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText('Downloading notes.txt')).toBeNull();
  });

  it('cancels a running transfer and shows the result', async () => {
    const pending = deferred<Blob>();
    client.download = transfer(pending);
    setup();
    await screen.findByText('notes.txt');
    fireEvent.click(screen.getByRole('button', { name: 'Download notes.txt' }));
    fireEvent.click(
      await screen.findByRole('button', { name: 'Cancel transfer' })
    );
    expect(client.cancel).toHaveBeenCalledWith(1);
    pending.reject(new FsError('cancelled'));
    expect(await screen.findByText('Cancelled')).toBeInTheDocument();
    expect(saveFile).not.toHaveBeenCalled();
  });

  it('uploads from the file input and refreshes the folder', async () => {
    const pending = deferred<void>();
    client.upload = transfer(pending);
    setup();
    await screen.findByText('notes.txt');
    const file = new File(['hello'], 'hello.txt');
    const input = screen.getByTestId('files-upload-input') as HTMLInputElement;
    const click = vi.spyOn(input, 'click');
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    expect(click).toHaveBeenCalled();
    Object.defineProperty(input, 'files', {
      configurable: true,
      value: [file],
    });
    fireEvent.change(input);
    expect(client.upload).toHaveBeenCalledWith(
      file,
      '/sdcard/hello.txt',
      false,
      expect.any(Function)
    );
    expect(await screen.findByText('Uploading hello.txt')).toBeInTheDocument();
    const listCalls = client.list.mock.calls.length;
    pending.resolve();
    await waitFor(() =>
      expect(client.list.mock.calls.length).toBe(listCalls + 1)
    );
  });

  it('uploads dropped files and asks before replacing', async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    client.upload = vi
      .fn()
      .mockImplementationOnce(() => ({ id: 1, promise: first.promise }))
      .mockImplementationOnce(() => ({ id: 2, promise: second.promise }));
    setup();
    await screen.findByText('notes.txt');
    const panel = screen.getByTestId('files-panel');
    const file = new File(['x'], 'notes.txt');
    fireEvent.dragOver(panel);
    expect(panel).toHaveClass('dragging');
    fireEvent.dragLeave(panel);
    expect(panel).not.toHaveClass('dragging');
    fireEvent.drop(panel, { dataTransfer: { files: [file] } });
    expect(client.upload).toHaveBeenCalledTimes(1);

    first.reject(new FsError('exists'));
    expect(
      await screen.findByText(/"notes.txt" already exists in this folder/)
    ).toBeInTheDocument();
    expect(screen.queryByText('Uploading notes.txt')).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Replace' }));
    expect(client.upload).toHaveBeenLastCalledWith(
      file,
      '/sdcard/notes.txt',
      true,
      expect.any(Function)
    );
    second.reject(new FsError('busy'));
    expect(
      await screen.findByText('The device is busy. Try again in a moment.')
    ).toBeInTheDocument();
  });

  it('ignores drops while disconnected', async () => {
    setup();
    await screen.findByText('notes.txt');
    setConnected(false);
    fireEvent.drop(screen.getByTestId('files-panel'), {
      dataTransfer: { files: [new File(['x'], 'a.txt')] },
    });
    expect(client.upload).not.toHaveBeenCalled();
  });
});

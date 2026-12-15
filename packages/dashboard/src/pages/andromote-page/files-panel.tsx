import { Component, createSignal, For, onMount, Show } from 'solid-js';
import { createStore, produce } from 'solid-js/store';
import {
  Button,
  ConfirmDialog,
  Drawer,
  formatBytes,
  Modal,
} from '@castmill/ui-common';
import {
  BsArrowClockwise,
  BsDownload,
  BsFileEarmark,
  BsFolderFill,
  BsFolderPlus,
  BsPencil,
  BsTrash,
  BsUpload,
  BsXCircle,
} from 'solid-icons/bs';
import { useI18n } from '../../i18n';
import {
  FileClient,
  FsEntry,
  FsError,
  joinPath,
  parentPath,
  Transfer,
} from './file-client';

export const FILE_SHORTCUTS = ['/sdcard', '/data/local/tmp', '/'];

export interface TransferItem {
  id: number;
  name: string;
  direction: 'download' | 'upload';
  done: number;
  total: number;
  status: 'running' | 'done' | 'error' | 'cancelled';
  error?: string;
}

export interface FilesPanelProps {
  client: FileClient;
  connected: () => boolean;
  onClose: () => void;
  /** Saves a downloaded file; defaults to an anchor download. */
  saveFile?: (name: string, blob: Blob) => void;
}

export const saveBlob = (name: string, blob: Blob) => {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
};

const errorCode = (error: unknown) =>
  error instanceof FsError ? error.code : 'unknown';

/** Path segments for the breadcrumb, starting at the root. */
export const breadcrumbs = (path: string) => {
  const parts = path.split('/').filter(Boolean);
  return [
    { name: '/', path: '/' },
    ...parts.map((name, index) => ({
      name,
      path: `/${parts.slice(0, index + 1).join('/')}`,
    })),
  ];
};

export const FilesPanel: Component<FilesPanelProps> = (props) => {
  const { t, formatDate } = useI18n();
  const [path, setPath] = createSignal('/sdcard');
  const [entries, setEntries] = createSignal<FsEntry[]>([]);
  const [loading, setLoading] = createSignal(false);
  const [listError, setListError] = createSignal<string | null>(null);
  const [transfers, setTransfers] = createStore<TransferItem[]>([]);
  const [dragging, setDragging] = createSignal(false);
  const [prompt, setPrompt] = createSignal<
    | { kind: 'mkdir'; value: string }
    | { kind: 'rename'; entry: FsEntry; value: string }
    | null
  >(null);
  const [promptError, setPromptError] = createSignal<string | null>(null);
  const [toDelete, setToDelete] = createSignal<FsEntry | null>(null);
  const [overwrite, setOverwrite] = createSignal<File | null>(null);
  let fileInput!: HTMLInputElement;
  let pathRequest = 0;

  const errorText = (code: string) => t(`andromote.files.errors.${code}`);

  const load = async (target = path()) => {
    const request = ++pathRequest;
    setLoading(true);
    setListError(null);
    try {
      const list = await props.client.list(target);
      if (request !== pathRequest) return;
      setPath(target);
      setEntries(list);
    } catch (error) {
      if (request !== pathRequest) return;
      setPath(target);
      setEntries([]);
      setListError(errorText(errorCode(error)));
    } finally {
      if (request === pathRequest) setLoading(false);
    }
  };

  onMount(() => {
    if (props.connected()) void load();
  });

  const formatTime = (mtime: number) => {
    if (!mtime) return '';
    return formatDate(new Date(mtime), 'PPp');
  };

  const updateTransfer = (id: number, patch: Partial<TransferItem>) =>
    setTransfers(
      (item) => item.id === id,
      produce((item) => Object.assign(item, patch))
    );

  const track = <T,>(
    name: string,
    direction: TransferItem['direction'],
    start: (onProgress: (done: number, total: number) => void) => Transfer<T>
  ): Promise<T> => {
    let id = 0;
    const transfer = start((done, total) => {
      if (id) updateTransfer(id, { done, total });
    });
    id = transfer.id;
    setTransfers((items) => [
      ...items,
      { id, name, direction, done: 0, total: 0, status: 'running' },
    ]);
    return transfer.promise.then(
      (value) => {
        updateTransfer(id, { status: 'done' });
        return value;
      },
      (error) => {
        const code = errorCode(error);
        updateTransfer(id, {
          status: code === 'cancelled' ? 'cancelled' : 'error',
          error: code,
        });
        throw error;
      }
    );
  };

  const download = async (entry: FsEntry) => {
    try {
      const blob = await track(entry.name, 'download', (onProgress) =>
        props.client.download(joinPath(path(), entry.name), onProgress)
      );
      (props.saveFile ?? saveBlob)(entry.name, blob);
    } catch {
      // Shown in the transfer list.
    }
  };

  const upload = async (file: File, replace = false) => {
    const dir = path();
    try {
      await track(file.name, 'upload', (onProgress) =>
        props.client.upload(file, joinPath(dir, file.name), replace, onProgress)
      );
      if (dir === path()) void load(dir);
    } catch (error) {
      if (errorCode(error) === 'exists' && !replace) {
        setTransfers((items) =>
          items.filter(
            (item) => !(item.status === 'error' && item.error === 'exists')
          )
        );
        setOverwrite(file);
      }
    }
  };

  const uploadFiles = (files: FileList | File[] | null | undefined) => {
    if (!files) return;
    Array.from(files).forEach((file) => void upload(file));
  };

  const submitPrompt = async () => {
    const current = prompt();
    if (!current) return;
    const name = current.value.trim();
    if (!name || name.includes('/')) {
      setPromptError(errorText('invalid_path'));
      return;
    }
    try {
      if (current.kind === 'mkdir') {
        await props.client.mkdir(joinPath(path(), name));
      } else {
        await props.client.rename(
          joinPath(path(), current.entry.name),
          joinPath(path(), name)
        );
      }
      setPrompt(null);
      void load();
    } catch (error) {
      setPromptError(errorText(errorCode(error)));
    }
  };

  const confirmDelete = async () => {
    const entry = toDelete();
    setToDelete(null);
    if (!entry) return;
    try {
      await props.client.remove(joinPath(path(), entry.name));
      void load();
    } catch (error) {
      setListError(errorText(errorCode(error)));
    }
  };

  const progress = (item: TransferItem) =>
    item.total > 0
      ? Math.min(100, Math.round((item.done / item.total) * 100))
      : 0;

  return (
    <Drawer
      title={t('andromote.files.title')}
      description={t('andromote.files.description')}
      closeButtonTitle={t('common.close')}
      size="md"
      onClose={props.onClose}
      closeOnEscape={!prompt() && !toDelete() && !overwrite()}
      contentClass="andromote-panel-drawer"
    >
      <div
        class="andromote-files"
        classList={{ dragging: dragging() }}
        data-testid="files-panel"
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          if (props.connected()) uploadFiles(event.dataTransfer?.files);
        }}
      >
        <div
          class="andromote-row andromote-files-shortcuts"
          role="group"
          aria-label={t('andromote.files.shortcuts')}
        >
          <For each={FILE_SHORTCUTS}>
            {(shortcut) => (
              <button
                type="button"
                class="andromote-chip"
                aria-pressed={path() === shortcut}
                disabled={!props.connected()}
                onClick={() => void load(shortcut)}
              >
                {shortcut}
              </button>
            )}
          </For>
        </div>

        <nav
          class="andromote-breadcrumbs"
          aria-label={t('andromote.files.location')}
        >
          <For each={breadcrumbs(path())}>
            {(crumb, index) => (
              <>
                <Show when={index() > 1}>
                  <span aria-hidden="true">/</span>
                </Show>
                <button
                  type="button"
                  class="andromote-crumb"
                  aria-current={crumb.path === path() ? 'location' : undefined}
                  disabled={!props.connected()}
                  onClick={() => void load(crumb.path)}
                >
                  {crumb.name}
                </button>
              </>
            )}
          </For>
        </nav>

        <div class="andromote-row">
          <Button
            label={t('andromote.files.upload')}
            icon={BsUpload}
            disabled={!props.connected()}
            onClick={() => fileInput.click()}
          />
          <Button
            label={t('andromote.files.newFolder')}
            icon={BsFolderPlus}
            color="secondary"
            disabled={!props.connected()}
            onClick={() => {
              setPromptError(null);
              setPrompt({ kind: 'mkdir', value: '' });
            }}
          />
          <Button
            title={t('andromote.files.refresh')}
            icon={BsArrowClockwise}
            color="secondary"
            disabled={!props.connected() || loading()}
            onClick={() => void load()}
          />
          <input
            ref={fileInput}
            type="file"
            multiple
            hidden
            data-testid="files-upload-input"
            onChange={(event) => {
              uploadFiles(event.currentTarget.files);
              event.currentTarget.value = '';
            }}
          />
        </div>
        <p class="andromote-muted">{t('andromote.files.dropHint')}</p>

        <Show when={transfers.length > 0}>
          <ul
            class="andromote-transfers"
            aria-label={t('andromote.files.transfers')}
          >
            <For each={transfers}>
              {(item) => (
                <li class="andromote-transfer" data-status={item.status}>
                  <div class="andromote-transfer-head">
                    <span class="andromote-transfer-name">
                      {item.direction === 'upload'
                        ? t('andromote.files.uploading', { name: item.name })
                        : t('andromote.files.downloading', { name: item.name })}
                    </span>
                    <Show when={item.status === 'running'}>
                      <Button
                        title={t('andromote.files.cancel')}
                        icon={BsXCircle}
                        color="secondary"
                        onClick={() => props.client.cancel(item.id)}
                      />
                    </Show>
                    <Show when={item.status !== 'running'}>
                      <button
                        type="button"
                        class="andromote-link"
                        onClick={() =>
                          setTransfers((items) =>
                            items.filter((x) => x.id !== item.id)
                          )
                        }
                      >
                        {t('andromote.files.dismiss')}
                      </button>
                    </Show>
                  </div>
                  <progress
                    max={100}
                    value={item.status === 'done' ? 100 : progress(item)}
                    aria-label={t('andromote.files.progress', {
                      name: item.name,
                    })}
                  />
                  <span class="andromote-muted">
                    {item.status === 'running'
                      ? item.total > 0
                        ? t('andromote.files.progressValue', {
                            done: formatBytes(item.done),
                            total: formatBytes(item.total),
                          })
                        : ''
                      : item.status === 'done'
                        ? t('andromote.files.transferDone')
                        : errorText(item.error || 'unknown')}
                  </span>
                </li>
              )}
            </For>
          </ul>
        </Show>

        <Show when={!props.connected()}>
          <p class="andromote-muted" role="status">
            {t('andromote.files.notConnected')}
          </p>
        </Show>
        <Show when={listError()}>
          <p class="andromote-error" role="alert">
            {listError()}
          </p>
        </Show>
        <Show when={loading()}>
          <p class="andromote-muted" role="status">
            {t('common.loading')}
          </p>
        </Show>

        <ul
          class="andromote-file-list"
          aria-label={t('andromote.files.listLabel', { path: path() })}
        >
          <Show when={path() !== '/'}>
            <li class="andromote-file">
              <button
                type="button"
                class="andromote-file-name"
                disabled={!props.connected()}
                onClick={() => void load(parentPath(path()))}
              >
                <BsFolderFill aria-hidden="true" />
                <span>..</span>
              </button>
            </li>
          </Show>
          <For each={entries()}>
            {(entry) => (
              <li class="andromote-file">
                <Show
                  when={entry.dir}
                  fallback={
                    <span class="andromote-file-name">
                      <BsFileEarmark aria-hidden="true" />
                      <span>{entry.name}</span>
                    </span>
                  }
                >
                  <button
                    type="button"
                    class="andromote-file-name"
                    disabled={!props.connected()}
                    onClick={() => void load(joinPath(path(), entry.name))}
                  >
                    <BsFolderFill aria-hidden="true" />
                    <span>{entry.name}</span>
                  </button>
                </Show>
                <span class="andromote-file-meta">
                  {entry.dir ? '' : formatBytes(Math.max(0, entry.size))}
                  <Show when={entry.mtime}>
                    <span>{formatTime(entry.mtime)}</span>
                  </Show>
                </span>
                <span class="andromote-file-actions">
                  <Show when={!entry.dir}>
                    <Button
                      title={t('andromote.files.downloadName', {
                        name: entry.name,
                      })}
                      icon={BsDownload}
                      color="secondary"
                      disabled={!props.connected()}
                      onClick={() => void download(entry)}
                    />
                  </Show>
                  <Button
                    title={t('andromote.files.renameName', {
                      name: entry.name,
                    })}
                    icon={BsPencil}
                    color="secondary"
                    disabled={!props.connected()}
                    onClick={() => {
                      setPromptError(null);
                      setPrompt({ kind: 'rename', entry, value: entry.name });
                    }}
                  />
                  <Button
                    title={t('andromote.files.deleteName', {
                      name: entry.name,
                    })}
                    icon={BsTrash}
                    color="danger"
                    disabled={!props.connected()}
                    onClick={() => setToDelete(entry)}
                  />
                </span>
              </li>
            )}
          </For>
          <Show when={!loading() && !listError() && entries().length === 0}>
            <li class="andromote-muted">{t('andromote.files.emptyFolder')}</li>
          </Show>
        </ul>
      </div>

      <Show when={prompt()}>
        {(current) => (
          <Modal
            title={
              current().kind === 'mkdir'
                ? t('andromote.files.newFolder')
                : t('common.rename')
            }
            description={
              current().kind === 'mkdir'
                ? t('andromote.files.newFolderDescription', { path: path() })
                : t('andromote.files.renameDescription')
            }
            closeLabel={t('common.close')}
            onClose={() => setPrompt(null)}
          >
            <form
              class="andromote-prompt"
              onSubmit={(event) => {
                event.preventDefault();
                void submitPrompt();
              }}
            >
              <label class="andromote-label" for="andromote-prompt-input">
                {t('common.name')}
              </label>
              <input
                id="andromote-prompt-input"
                class="andromote-input"
                value={current().value}
                autofocus
                onInput={(event) =>
                  setPrompt({
                    ...current(),
                    value: event.currentTarget.value,
                  } as any)
                }
              />
              <Show when={promptError()}>
                <p class="andromote-error" role="alert">
                  {promptError()}
                </p>
              </Show>
              <div class="andromote-row" data-modal-actions>
                <Button
                  type="submit"
                  label={
                    current().kind === 'mkdir'
                      ? t('common.create')
                      : t('common.rename')
                  }
                  onClick={() => undefined}
                />
                <Button
                  label={t('common.cancel')}
                  color="secondary"
                  onClick={() => setPrompt(null)}
                />
              </div>
            </form>
          </Modal>
        )}
      </Show>

      <ConfirmDialog
        show={!!toDelete()}
        title={t('andromote.files.deleteTitle')}
        message={
          toDelete()?.dir
            ? t('andromote.files.deleteFolderMessage', {
                name: toDelete()?.name ?? '',
              })
            : t('andromote.files.deleteFileMessage', {
                name: toDelete()?.name ?? '',
              })
        }
        confirmLabel={t('common.delete')}
        cancelLabel={t('common.cancel')}
        closeLabel={t('common.close')}
        onConfirm={() => void confirmDelete()}
        onClose={() => setToDelete(null)}
      />

      <ConfirmDialog
        show={!!overwrite()}
        title={t('andromote.files.overwriteTitle')}
        message={t('andromote.files.overwriteMessage', {
          name: overwrite()?.name ?? '',
        })}
        confirmLabel={t('andromote.files.overwrite')}
        cancelLabel={t('common.cancel')}
        closeLabel={t('common.close')}
        onConfirm={() => {
          const file = overwrite();
          setOverwrite(null);
          if (file) void upload(file, true);
        }}
        onClose={() => setOverwrite(null)}
      />
    </Drawer>
  );
};

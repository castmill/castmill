import { Accessor, batch, createSignal } from 'solid-js';
import { DRAFT_SECTIONS, applyOps } from '@castmill/player/lint';
import { applyWithInverse } from '../model/inverse';
import type {
  Draft,
  DraftOp,
  DraftPush,
  ValidationReport,
} from '../model/types';
import {
  AuthoringApi,
  AuthoringError,
  DraftResponse,
  WriteResult,
} from '../services/authoring.service';

/**
 * The designer's document: the server draft plus the user's pending edits.
 *
 * - Every edit is a list of ops, applied locally right away (the player's
 *   `applyOps` mirror) and sent with `PATCH .../draft` after a short debounce,
 *   one request at a time, against the last confirmed revision.
 * - A `409` refetches the draft and re-applies the unsent edits guarded by
 *   `test` ops of the values they replaced, so an edit someone else changed in
 *   the meantime is dropped instead of overwriting theirs.
 * - Undo/redo are inverse ops, sent like any edit.
 * - Remote writes (`draft` pushes of the designer channel) apply in place when
 *   they follow the confirmed revision; anything else refetches.
 */

export type SaveStatus = 'loading' | 'saved' | 'saving' | 'error';

/** A user-facing notice: an i18n key under `widgets.designer.notices`. */
export type StoreNotice =
  | 'conflictDropped'
  | 'editRejected'
  | 'undoFailed'
  | 'saveFailed'
  | 'loadFailed';

export interface DocChange {
  /** Keys written (`#<$id>/style/color`, `/settings/x`); empty means "everything". */
  touched: string[];
  source: 'local' | 'remote' | 'reset';
  seq: number;
}

export interface RemoteEdit {
  actor: string;
  /** Node ids the remote write changed. */
  nodeIds: string[];
  at: number;
}

interface Batch {
  ops: DraftOp[];
  guards: DraftOp[];
}

interface UndoEntry {
  /** The ops that revert this step. */
  inverse: DraftOp[];
  coalesce?: string;
  at: number;
}

export interface DraftStoreOptions {
  api: Pick<AuthoringApi, 'getDraft' | 'patchDraft'>;
  widgetId: number;
  /** Debounce of edits before they are sent (ms). */
  debounceMs?: number;
  /** Retry delay after a failed save (ms). */
  retryMs?: number;
}

export interface DraftStore {
  doc: Accessor<Draft | undefined>;
  revision: Accessor<number>;
  report: Accessor<ValidationReport | undefined>;
  status: Accessor<SaveStatus>;
  notice: Accessor<StoreNotice | null>;
  clearNotice: () => void;
  change: Accessor<DocChange>;
  remoteEdit: Accessor<RemoteEdit | null>;
  canUndo: Accessor<boolean>;
  canRedo: Accessor<boolean>;
  load: () => Promise<void>;
  /** Applies an edit locally and queues it; false when an op doesn't apply. */
  edit: (ops: DraftOp[], options?: { coalesce?: string }) => boolean;
  undo: () => void;
  redo: () => void;
  /** Sends queued edits now. */
  flush: () => Promise<void>;
  /** Handles a `draft` push of the designer channel. */
  receive: (push: DraftPush) => void;
  /** After another endpoint wrote (fixtures, assets, publish): catch up. */
  wrote: (result: Pick<WriteResult, 'revision' | 'report'>) => Promise<void>;
  refetch: () => Promise<void>;
  dispose: () => void;
}

const COALESCE_MS = 1500;
const UNDO_LIMIT = 100;

const nodeIdsOf = (touched: string[]) =>
  Array.from(
    new Set(
      touched
        .filter((key) => key[0] === '#')
        .map((key) => key.slice(1).split('/')[0])
    )
  );

export function createDraftStore(options: DraftStoreOptions): DraftStore {
  const { api, widgetId } = options;
  const debounceMs = options.debounceMs ?? 300;
  const retryMs = options.retryMs ?? 3000;

  const [doc, setDoc] = createSignal<Draft | undefined>(undefined, {
    equals: false,
  });
  const [revision, setRevision] = createSignal(0);
  const [report, setReport] = createSignal<ValidationReport>();
  const [status, setStatus] = createSignal<SaveStatus>('loading');
  const [notice, setNotice] = createSignal<StoreNotice | null>(null);
  const [change, setChange] = createSignal<DocChange>({
    touched: [],
    source: 'reset',
    seq: 0,
  });
  const [remoteEdit, setRemoteEdit] = createSignal<RemoteEdit | null>(null);
  const [undoSize, setUndoSize] = createSignal(0);
  const [redoSize, setRedoSize] = createSignal(0);

  let confirmed: Draft | undefined;
  let pending: Batch[] = [];
  let inflight: Batch[] | null = null;
  let buffered: DraftPush[] = [];
  let undoStack: UndoEntry[] = [];
  let redoStack: UndoEntry[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let seq = 0;
  let disposed = false;

  const emit = (touched: string[], source: DocChange['source']) =>
    setChange({ touched, source, seq: ++seq });

  const syncStatus = () =>
    setStatus(inflight || pending.length ? 'saving' : 'saved');

  const setStacks = () => {
    setUndoSize(undoStack.length);
    setRedoSize(redoStack.length);
  };

  /** The local document: confirmed plus every unconfirmed batch that still applies. */
  const rebuild = (batches: Batch[], guarded: boolean): Batch[] => {
    let current = confirmed as Draft;
    const kept: Batch[] = [];
    for (const item of batches) {
      const ops = guarded ? item.guards.concat(item.ops) : item.ops;
      const result = applyOps(current, ops);
      if (result.ok) {
        current = result.document as Draft;
        kept.push(guarded ? { ops, guards: [] } : item);
      }
    }
    setDoc(current);
    return kept;
  };

  const reset = (response: DraftResponse) => {
    const document: Record<string, unknown> = {};
    for (const section of DRAFT_SECTIONS)
      document[section] = (response as any)[section];
    confirmed = document as Draft;
    batch(() => {
      setRevision(response.revision);
      if (response.report) setReport(response.report);
    });
  };

  const load = async () => {
    setStatus('loading');
    try {
      const response = await api.getDraft(widgetId);
      if (disposed) return;
      reset(response);
      batch(() => {
        setDoc(confirmed);
        undoStack = [];
        redoStack = [];
        setStacks();
        syncStatus();
        emit([], 'reset');
      });
    } catch (error) {
      setStatus('error');
      setNotice('loadFailed');
      throw error;
    }
  };

  let refetching: Promise<void> | null = null;

  /**
   * Refetches the draft and re-applies what isn't confirmed yet. Saves wait
   * for it (see `flush`), so a response never predates a save it overwrites.
   */
  const refetch = (guarded = false): Promise<void> => {
    const run = fetchDraft(guarded).finally(() => {
      if (refetching !== run) return;
      refetching = null;
      // Pushes that arrived meanwhile and are newer than the response.
      if (!inflight) drainBuffer();
    });
    refetching = run;
    return run;
  };

  const fetchDraft = async (guarded: boolean) => {
    const response = await api.getDraft(widgetId);
    if (disposed) return;
    reset(response);
    batch(() => {
      const unsent = (inflight || []).concat(pending);
      const kept = rebuild(unsent, guarded);
      if (kept.length < unsent.length) setNotice('conflictDropped');
      pending = kept;
      inflight = null;
      buffered = buffered.filter((push) => push.revision > revision());
      emit([], 'reset');
      syncStatus();
    });
  };

  const schedule = (delay = debounceMs) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void flush();
    }, delay);
  };

  let flushing: Promise<void> | null = null;

  const flush = (): Promise<void> => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (flushing) return flushing;
    if (refetching) return refetching.then(flush, flush);
    if (pending.length === 0 || !confirmed || disposed)
      return Promise.resolve();
    flushing = send().finally(() => {
      flushing = null;
      // A failed save already scheduled its retry.
      if (pending.length && !disposed && status() !== 'error') schedule(0);
    });
    return flushing;
  };

  const send = async (): Promise<void> => {
    inflight = pending;
    pending = [];
    syncStatus();
    const ops = inflight.flatMap((item) => item.ops);
    const base = revision();
    try {
      const result = await api.patchDraft(widgetId, base, ops);
      if (disposed) return;
      const applied = applyOps(confirmed as Draft, ops);
      inflight = null;
      if (
        !applied.ok ||
        result.revision !== base + 1 ||
        (result.assigned_ids || []).length
      ) {
        // The server rebased onto writes we haven't seen, or chose other ids.
        setReport(result.report);
        await refetch();
      } else {
        confirmed = applied.document as Draft;
        batch(() => {
          setRevision(result.revision);
          setReport(result.report);
        });
        drainBuffer();
      }
    } catch (error) {
      if (disposed) return;
      const failed = inflight || [];
      inflight = null;
      if (error instanceof AuthoringError && error.code === 'conflict') {
        pending = failed.concat(pending);
        await refetch(true);
      } else if (
        error instanceof AuthoringError &&
        error.status < 500 &&
        error.status !== 0
      ) {
        // The edit itself is invalid: drop it and show the document without it.
        setNotice('editRejected');
        pending = rebuild(pending, false);
        emit([], 'reset');
      } else {
        pending = failed.concat(pending);
        setStatus('error');
        setNotice('saveFailed');
        schedule(retryMs);
        return;
      }
    }
    syncStatus();
  };

  const edit = (ops: DraftOp[], opts: { coalesce?: string } = {}) =>
    commit(ops, opts, 'edit');

  const commit = (
    ops: DraftOp[],
    opts: { coalesce?: string },
    kind: 'edit' | 'undo' | 'redo'
  ): boolean => {
    const current = doc();
    if (!current || ops.length === 0) return false;
    const result = applyWithInverse(current, ops);
    if ('error' in result) return false;
    batch(() => {
      setDoc(result.document as Draft);
      pending.push({ ops, guards: result.guards });
      const entry: UndoEntry = {
        inverse: result.inverse,
        coalesce: opts.coalesce,
        at: Date.now(),
      };
      if (kind === 'undo') {
        redoStack.push(entry);
      } else {
        const top = undoStack[undoStack.length - 1];
        if (
          kind === 'edit' &&
          opts.coalesce &&
          top &&
          top.coalesce === opts.coalesce &&
          entry.at - top.at < COALESCE_MS
        ) {
          top.inverse = result.inverse.concat(top.inverse);
          top.at = entry.at;
        } else {
          undoStack.push(entry);
          if (undoStack.length > UNDO_LIMIT) undoStack.shift();
        }
        if (kind === 'edit') redoStack = [];
      }
      setStacks();
      emit(result.touched, 'local');
      syncStatus();
    });
    schedule();
    return true;
  };

  const step = (from: UndoEntry[], kind: 'undo' | 'redo') => {
    const entry = from.pop();
    if (!entry) return;
    // Both stacks keep each step with the ops that revert it.
    if (!commit(entry.inverse, {}, kind)) {
      setNotice('undoFailed');
      setStacks();
    }
  };

  const undo = () => step(undoStack, 'undo');
  const redo = () => step(redoStack, 'redo');

  const applyRemote = (push: DraftPush): boolean => {
    if (!confirmed || !push.ops) return false;
    const result = applyOps(confirmed, push.ops);
    if (!result.ok) return false;
    confirmed = result.document as Draft;
    batch(() => {
      setRevision(push.revision);
      pending = rebuild(pending, false);
      const nodeIds = nodeIdsOf(result.touched);
      setRemoteEdit({ actor: push.actor_name || '', nodeIds, at: Date.now() });
      emit(result.touched, 'remote');
    });
    return true;
  };

  const drainBuffer = () => {
    const queue = buffered.sort((a, b) => a.revision - b.revision);
    buffered = [];
    for (const push of queue) receive(push);
  };

  const receive = (push: DraftPush) => {
    if (disposed || !confirmed || push.revision <= revision()) return;
    if (inflight || refetching) {
      buffered.push(push);
      return;
    }
    if (push.revision === revision() + 1 && applyRemote(push)) return;
    refetch().then(
      () => {
        if (push.actor_name) {
          setRemoteEdit({
            actor: push.actor_name,
            nodeIds: [],
            at: Date.now(),
          });
        }
      },
      () => setNotice('loadFailed')
    );
  };

  const wrote = async (result: Pick<WriteResult, 'revision' | 'report'>) => {
    if (flushing) await flushing;
    if (result.report) setReport(result.report);
    if (result.revision > revision()) await refetch();
  };

  return {
    doc,
    revision,
    report,
    status,
    notice,
    clearNotice: () => setNotice(null),
    change,
    remoteEdit,
    canUndo: () => undoSize() > 0,
    canRedo: () => redoSize() > 0,
    load,
    edit,
    undo,
    redo,
    flush,
    receive,
    wrote,
    refetch: async () => {
      if (flushing) await flushing;
      await refetch();
    },
    dispose: () => {
      // Send what is queued (the request starts now); ignore its response.
      void flush();
      disposed = true;
      if (timer) clearTimeout(timer);
    },
  };
}

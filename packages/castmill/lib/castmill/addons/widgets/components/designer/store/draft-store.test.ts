import { describe, expect, it, vi } from 'vitest';
import { createRoot } from 'solid-js';
import { applyOps } from '@castmill/player/lint';

import { AuthoringError, DraftResponse } from '../services/authoring.service';
import type { DraftOp } from '../model/types';
import { createDraftStore } from './draft-store';

const report = { valid: true, errors: 0, warnings: 0, findings: [] };

/** An in-memory authoring server: sequential revisions, 409 on a stale base. */
function fakeServer() {
  let doc: any = {
    template: {
      $id: 'root0001',
      type: 'group',
      components: [
        {
          $id: 'text0001',
          type: 'text',
          opts: { text: 'Hi' },
          style: { color: '#fff' },
        },
      ],
    },
    options_schema: {},
    data_schema: {},
    translations: {},
    fonts: [],
    assets: {},
    fixtures: [],
    active_fixture: null,
    settings: {},
  };
  let revision = 1;
  const server = {
    get doc() {
      return doc;
    },
    get revision() {
      return revision;
    },
    /** Another client's write. */
    write(ops: DraftOp[]) {
      const result = applyOps(doc, ops);
      if (!result.ok) throw new Error(result.message);
      doc = result.document;
      revision += 1;
      return {
        widget_id: 1,
        revision,
        ops,
        actor_id: 'agent',
        actor_name: 'Agent',
      };
    },
    getDraft: vi.fn(async (): Promise<DraftResponse> => ({
      ...JSON.parse(JSON.stringify(doc)),
      widget_id: 1,
      revision,
      report,
    })),
    patchDraft: vi.fn(async (_id: number, base: number, ops: DraftOp[]) => {
      if (base !== revision)
        throw new AuthoringError('conflict', 409, 'conflict', { revision });
      const result = applyOps(doc, ops);
      if (!result.ok)
        throw new AuthoringError(result.message, 422, 'invalid_op');
      doc = result.document;
      revision += 1;
      return { revision, report, assigned_ids: result.assignedIds };
    }),
  };
  return server;
}

const setup = () => {
  const server = fakeServer();
  let dispose!: () => void;
  const store = createRoot((d) => {
    dispose = d;
    return createDraftStore({
      api: server,
      widgetId: 1,
      debounceMs: 10,
      retryMs: 10,
    });
  });
  return { server, store, dispose };
};

const color = (doc: any) => doc.template.components[0].style.color;
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

describe('createDraftStore', () => {
  it('applies edits at once and sends them debounced, in one request', async () => {
    const { server, store } = setup();
    await store.load();
    expect(store.status()).toBe('saved');
    store.edit(
      [{ op: 'replace', path: 'node:text0001/style/color', value: '#f00' }],
      { coalesce: 'c' }
    );
    store.edit(
      [{ op: 'replace', path: 'node:text0001/style/color', value: '#0f0' }],
      { coalesce: 'c' }
    );
    expect(color(store.doc())).toBe('#0f0');
    expect(store.status()).toBe('saving');
    expect(store.change().touched).toEqual(['#text0001/style/color']);
    await settle();
    expect(server.patchDraft).toHaveBeenCalledTimes(1);
    expect(server.patchDraft.mock.calls[0][1]).toBe(1);
    expect(store.revision()).toBe(2);
    expect(store.status()).toBe('saved');
    expect(color(server.doc)).toBe('#0f0');
  });

  it('undoes and redoes (coalesced typing is one step), sending inverse ops', async () => {
    const { server, store } = setup();
    await store.load();
    store.edit(
      [{ op: 'replace', path: 'node:text0001/opts/text', value: 'H' }],
      { coalesce: 't' }
    );
    store.edit(
      [{ op: 'replace', path: 'node:text0001/opts/text', value: 'He' }],
      { coalesce: 't' }
    );
    store.undo();
    expect(store.doc()!.template.components![0].opts!.text).toBe('Hi');
    expect(store.canUndo()).toBe(false);
    expect(store.canRedo()).toBe(true);
    store.redo();
    expect(store.doc()!.template.components![0].opts!.text).toBe('He');
    await settle();
    expect(server.doc.template.components[0].opts.text).toBe('He');
  });

  it('applies remote writes in place and reports the changed nodes', async () => {
    const { server, store } = setup();
    await store.load();
    store.receive(
      server.write([
        { op: 'replace', path: 'node:text0001/style/color', value: '#123' },
      ])
    );
    expect(color(store.doc())).toBe('#123');
    expect(store.revision()).toBe(2);
    expect(store.remoteEdit()).toMatchObject({
      actor: 'Agent',
      nodeIds: ['text0001'],
    });
    expect(store.change().source).toBe('remote');
    expect(server.getDraft).toHaveBeenCalledTimes(1);
  });

  it('keeps local edits on top of remote writes', async () => {
    const { server, store } = setup();
    await store.load();
    store.edit([
      { op: 'add', path: 'node:text0001/style/font-size', value: '3em' },
    ]);
    store.receive(
      server.write([
        { op: 'replace', path: 'node:text0001/style/color', value: '#123' },
      ])
    );
    expect(store.doc()!.template.components![0].style).toEqual({
      color: '#123',
      'font-size': '3em',
    });
    await settle();
    // The stale base conflicted; the edit was re-applied on the new revision.
    expect(server.doc.template.components[0].style).toEqual({
      color: '#123',
      'font-size': '3em',
    });
  });

  it('refetches on a gap in revisions', async () => {
    const { server, store } = setup();
    await store.load();
    server.write([
      { op: 'replace', path: 'node:text0001/style/color', value: '#111' },
    ]);
    store.receive(
      server.write([
        { op: 'replace', path: 'node:text0001/style/color', value: '#222' },
      ])
    );
    await settle();
    expect(server.getDraft).toHaveBeenCalledTimes(2);
    expect(color(store.doc())).toBe('#222');
  });

  it('on a conflict, drops edits whose guarded values changed', async () => {
    const { server, store } = setup();
    await store.load();
    store.edit([
      { op: 'replace', path: 'node:text0001/style/color', value: '#mine' },
    ]);
    // Someone else changes the same value; the push hasn't arrived yet.
    server.write([
      { op: 'replace', path: 'node:text0001/style/color', value: '#theirs' },
    ]);
    await settle();
    expect(color(server.doc)).toBe('#theirs');
    expect(color(store.doc())).toBe('#theirs');
    expect(store.notice()).toBe('conflictDropped');
  });

  it('drops an edit the server rejects', async () => {
    const { server, store } = setup();
    await store.load();
    server.patchDraft.mockRejectedValueOnce(
      new AuthoringError('bad', 422, 'invalid_document')
    );
    store.edit([
      { op: 'replace', path: 'node:text0001/style/color', value: '#bad' },
    ]);
    await settle();
    expect(color(store.doc())).toBe('#fff');
    expect(store.notice()).toBe('editRejected');
  });

  it('retries after a network failure without losing the edit', async () => {
    const { server, store } = setup();
    await store.load();
    server.patchDraft.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    store.edit([
      { op: 'replace', path: 'node:text0001/style/color', value: '#abc' },
    ]);
    await settle();
    await settle();
    expect(color(server.doc)).toBe('#abc');
    expect(store.status()).toBe('saved');
  });

  it('buffers pushes while a write is in flight and skips its own', async () => {
    const { server, store } = setup();
    await store.load();
    let release!: () => void;
    const original = server.patchDraft.getMockImplementation()!;
    server.patchDraft.mockImplementationOnce(async (...args) => {
      const result = await original(...args);
      await new Promise<void>((resolve) => (release = resolve));
      return result;
    });
    store.edit([
      { op: 'replace', path: 'node:text0001/opts/text', value: 'Mine' },
    ]);
    await settle();
    // Our own write's push arrives before the response.
    store.receive({
      widget_id: 1,
      revision: 2,
      ops: [{ op: 'replace', path: 'node:text0001/opts/text', value: 'Mine' }],
      actor_id: 'me',
    });
    release();
    await settle();
    expect(store.revision()).toBe(2);
    expect(store.doc()!.template.components![0].opts!.text).toBe('Mine');
    expect(store.remoteEdit()).toBeNull();
  });
  it('does not send an edit twice when it is saved during a refetch', async () => {
    const { server, store } = setup();
    await store.load();
    // A gap in revisions starts a refetch that answers slowly.
    let answer!: () => void;
    const original = server.getDraft.getMockImplementation()!;
    server.getDraft.mockImplementationOnce(async () => {
      const response = await original();
      await new Promise<void>((resolve) => (answer = resolve));
      return response;
    });
    // The real server rebases writes that don't overlap newer ones.
    const patch = server.patchDraft.getMockImplementation()!;
    server.patchDraft.mockImplementation((id, _base, ops) =>
      patch(id, server.revision, ops)
    );
    server.write([
      { op: 'replace', path: 'node:text0001/style/color', value: '#111' },
    ]);
    store.receive(
      server.write([
        { op: 'replace', path: 'node:text0001/style/color', value: '#222' },
      ])
    );
    store.edit([
      {
        op: 'add',
        path: 'node:root0001/components/-',
        value: { $id: 'new00001', type: 'text', opts: { text: 'New' } },
      },
    ]);
    await settle();
    answer();
    await settle();
    await settle();
    const added = (doc: any) =>
      doc.template.components.filter((c: any) => c.$id === 'new00001').length;
    expect(added(server.doc)).toBe(1);
    expect(added(store.doc())).toBe(1);
    expect(color(store.doc())).toBe('#222');
    expect(store.status()).toBe('saved');
  });
  it('applies pushes that arrive during a refetch after it', async () => {
    const { server, store } = setup();
    await store.load();
    let answer!: () => void;
    const original = server.getDraft.getMockImplementation()!;
    server.getDraft.mockImplementationOnce(async () => {
      const response = await original();
      await new Promise<void>((resolve) => (answer = resolve));
      return response;
    });
    server.write([
      { op: 'replace', path: 'node:text0001/style/color', value: '#111' },
    ]);
    store.receive(
      server.write([
        { op: 'replace', path: 'node:text0001/style/color', value: '#222' },
      ])
    );
    await settle();
    store.receive(
      server.write([
        { op: 'replace', path: 'node:text0001/opts/text', value: 'Later' },
      ])
    );
    answer();
    await settle();
    expect(store.revision()).toBe(4);
    expect(color(store.doc())).toBe('#222');
    expect(store.doc()!.template.components![0].opts!.text).toBe('Later');
  });
});

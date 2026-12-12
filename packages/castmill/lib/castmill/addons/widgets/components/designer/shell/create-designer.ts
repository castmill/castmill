import {
  Accessor,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
} from 'solid-js';

import type { AddonStore } from '../../../../common/interfaces/addon-store';
import { createNode, PaletteType } from '../model/node-factory';
import {
  duplicateNode,
  insertNode,
  insertTarget,
  moveNode,
  removeNode,
  setKeys,
} from '../model/node-ops';
import { SHAPES } from '../model/preview';
import { indexNodes, NodeEntry } from '../model/tree';
import type { DraftOp, WidgetSummary } from '../model/types';
import { AuthoringApi, AuthoringError } from '../services/authoring.service';
import { useDesignerChannel } from '../store/designer-channel';
import { createDraftStore } from '../store/draft-store';

type T = (key: string, params?: Record<string, unknown>) => string;

export interface DesignerToast {
  success: (message: string) => void;
  error: (message: string) => void;
}

const HIGHLIGHT_MS = 1500;

/**
 * The designer's state and actions, shared by its panes: the draft store,
 * live channel, selection, previewed shape, and the node and publish actions.
 */
export function createDesigner(options: {
  store: AddonStore;
  api: AuthoringApi;
  widgetId: number;
  t: T;
  toast: DesignerToast;
}) {
  const { store, api, widgetId, t, toast } = options;
  const draft = createDraftStore({ api, widgetId });
  const channel = useDesignerChannel(store.socket, widgetId, draft.receive);
  const [selected, setSelected] = createSignal<string | null>(null);
  const [hover, setHover] = createSignal<string | null>(null);
  const [shape, setShape] = createSignal<string>(SHAPES[0]);
  const [publishing, setPublishing] = createSignal(false);
  const [problemsOpen, setProblemsOpen] = createSignal(false);
  const [widget, setWidget] = createSignal<WidgetSummary>();
  const [highlightIds, setHighlightIds] = createSignal<string[]>([]);

  onCleanup(() => draft.dispose());

  const nodes = createMemo(() => {
    const doc = draft.doc();
    return doc ? indexNodes(doc.template) : new Map<string, NodeEntry>();
  });
  const selectedEntry: Accessor<NodeEntry | undefined> = () => {
    const id = selected();
    return id ? nodes().get(id) : undefined;
  };

  // The first load previews the widget's own shape.
  createEffect(
    on(
      () => draft.doc()?.settings?.aspect_ratio,
      (ratio, previous) => {
        if (
          previous === undefined &&
          ratio &&
          (SHAPES as readonly string[]).indexOf(ratio) >= 0
        )
          setShape(ratio);
      }
    )
  );

  // A node removed (here or remotely) is no longer selected.
  createEffect(() => {
    const id = selected();
    if (id && draft.doc() && !nodes().has(id)) setSelected(null);
  });

  createEffect(
    on(draft.remoteEdit, (edit) => {
      if (!edit) return;
      setHighlightIds(edit.nodeIds);
      const timer = setTimeout(() => setHighlightIds([]), HIGHLIGHT_MS);
      onCleanup(() => clearTimeout(timer));
    })
  );

  createEffect(() =>
    channel.setView({
      selected: selected(),
      fixture: draft.doc()?.active_fixture ?? null,
      shape: shape(),
    })
  );

  createEffect(
    on(draft.notice, (notice) => {
      if (!notice) return;
      toast.error(t(`widgets.designer.notices.${notice}`));
      draft.clearNotice();
    })
  );

  const edit = (ops: DraftOp[], coalesce?: string) => {
    if (ops.length && !draft.edit(ops, { coalesce }))
      toast.error(t('widgets.designer.notices.editRejected'));
  };

  const doc = () => draft.doc()!;

  const actions = {
    edit,
    add(type: PaletteType) {
      const node = createNode(type, {
        name: (kind) => t(`widgets.designer.types.${kind}`),
        text: t('widgets.designer.defaults.text'),
        items: [1, 2, 3].map((n) => t('widgets.designer.defaults.item', { n })),
        url: 'https://example.com',
      });
      const { ops, id } = insertNode(
        doc(),
        node,
        insertTarget(doc(), selected())
      );
      edit(ops);
      if (ops.length) setSelected(id);
    },
    remove(id: string) {
      edit(removeNode(id));
    },
    duplicate(id: string) {
      const { ops, id: copy } = duplicateNode(doc(), id);
      edit(ops);
      if (ops.length) setSelected(copy);
    },
    move(id: string, to: { parentId: string | null; index: number }) {
      edit(moveNode(doc(), id, to));
    },
    geometry(id: string, style: Record<string, string | undefined>) {
      edit(setKeys(doc(), `node:${id}/style`, style));
    },
    async rename(name: string) {
      try {
        await api.rename(widgetId, name);
        const current = widget();
        if (current) setWidget({ ...current, name });
      } catch {
        toast.error(t('widgets.designer.notices.renameFailed'));
      }
    },
    async publish() {
      setPublishing(true);
      try {
        // Publish only what the server has: every edit saved first.
        for (let i = 0; i < 5 && draft.status() === 'saving'; i++)
          await draft.flush();
        if (draft.status() !== 'saved') {
          toast.error(t('widgets.designer.notices.saveFailed'));
          return;
        }
        const result = await api.publish(widgetId, draft.revision());
        const current = widget();
        if (current) setWidget({ ...current, published: true });
        toast.success(
          t('widgets.designer.published', { version: result.version })
        );
      } catch (error) {
        const code = error instanceof AuthoringError ? error.code : '';
        if (code === 'conflict') {
          await draft.refetch();
          toast.error(t('widgets.designer.publishErrors.conflict'));
        } else if (code === 'incompatible') {
          toast.error(
            t('widgets.designer.publishErrors.incompatible', {
              count: (error as AuthoringError).body.total ?? 0,
            })
          );
        } else if (code === 'invalid') {
          setProblemsOpen(true);
          toast.error(t('widgets.designer.publishErrors.invalid'));
        } else {
          toast.error(t('widgets.designer.publishErrors.failed'));
        }
      } finally {
        setPublishing(false);
      }
    },
  };

  return {
    draft,
    channel,
    nodes,
    selected,
    select: setSelected,
    selectedEntry,
    hover,
    setHover,
    shape,
    setShape,
    publishing,
    problemsOpen,
    setProblemsOpen,
    widget,
    setWidget,
    highlightIds,
    actions,
  };
}

export type Designer = ReturnType<typeof createDesigner>;

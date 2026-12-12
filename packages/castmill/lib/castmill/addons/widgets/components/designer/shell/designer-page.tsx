import {
  Component,
  For,
  Match,
  Show,
  Switch,
  createSignal,
  onCleanup,
  onMount,
} from 'solid-js';
import {
  Button,
  ChecklistCard,
  LoadingOverlay,
  Modal,
  Notice,
  WIDE_LAYOUT_QUERY,
  tabKeyTarget,
  useCoarsePointer,
  usePhoneLayout,
  useToast,
  useWideLayout,
} from '@castmill/ui-common';
import { BsPencil } from 'solid-icons/bs';

import type { AddonStore } from '../../../../common/interfaces/addon-store';
import { WidgetsService } from '../../../services/widgets.service';
import { DesignerCanvas } from '../canvas/designer-canvas';
import { nudgeStyle } from '../canvas/geometry';
import { setKeys } from '../model/node-ops';
import { Inspector } from '../inspector/inspector';
import { LayersPanel } from '../layers/layers-panel';
import type { WidgetSummary } from '../model/types';
import { WidgetPanels } from '../panels/widget-panels';
import { ProblemsDrawer } from '../problems/problems-drawer';
import {
  AuthoringError,
  createAuthoringApi,
} from '../services/authoring.service';
import { CHECKLIST_STEPS, createChecklist } from './checklist';
import { createDesigner } from './create-designer';
import { DesignerTopbar } from './designer-topbar';
import { shortcutFor } from './shortcuts';
import './designer.scss';

export interface DesignerPageProps {
  store: AddonStore;
  widgetId: number;
  /** Back to the widgets list. */
  onExit: () => void;
  /** Opens another widget's designer (after a clone). */
  onOpen: (widgetId: number) => void;
}

const WIDE_MIN_EM = 60;
type Pane = 'canvas' | 'layers' | 'inspector' | 'widget';

/**
 * The widget designer (`/org/:orgId/content/widgets/:id/design`). Wide
 * screens show Layers | Canvas | Inspector (or the widget panels); narrow
 * ones switch between them with tabs, and phones edit the selection in a
 * bottom sheet.
 */
export const DesignerPage: Component<DesignerPageProps> = (props) => {
  const t = (key: string, params?: Record<string, unknown>) =>
    props.store.i18n?.t(key, params) || key;
  const toast = useToast();
  const api = createAuthoringApi(
    props.store.env.baseUrl,
    props.store.organizations.selectedId
  );
  const designer = createDesigner({
    store: props.store,
    api,
    widgetId: props.widgetId,
    t,
    toast,
  });
  const { draft, actions } = designer;
  const layout = useWideLayout({
    query: WIDE_LAYOUT_QUERY,
    minEm: WIDE_MIN_EM,
  });
  const phone = usePhoneLayout();
  const coarse = useCoarsePointer();
  const [pane, setPane] = createSignal<Pane>('canvas');
  const [side, setSide] = createSignal<'inspector' | 'widget'>('inspector');
  const [sheet, setSheet] = createSignal(false);
  const [failure, setFailure] = createSignal<'readonly' | 'failed' | null>(
    null
  );

  const checklist = createChecklist({
    widgetId: props.widgetId,
    change: draft.change,
    shape: designer.shape,
    published: () => !!designer.widget()?.published,
  });

  const load = async () => {
    setFailure(null);
    try {
      const widget = await WidgetsService.getWidgetById(
        props.store.env.baseUrl,
        props.store.organizations.selectedId,
        props.widgetId
      );
      if (widget) designer.setWidget(widget as unknown as WidgetSummary);
      await draft.load();
    } catch (error) {
      setFailure(
        error instanceof AuthoringError && error.status === 404
          ? 'readonly'
          : 'failed'
      );
    }
  };
  onMount(load);

  const beforeUnload = (event: BeforeUnloadEvent) => {
    if (draft.status() !== 'saving') return;
    void draft.flush();
    event.preventDefault();
    event.returnValue = '';
  };
  window.addEventListener('beforeunload', beforeUnload);
  onCleanup(() => window.removeEventListener('beforeunload', beforeUnload));

  let shell!: HTMLDivElement;
  // Shortcuts work while the focus is in the designer or nowhere (after a
  // click on the canvas); not in dialogs and menus portalled outside it.
  const onKeyDown = (event: KeyboardEvent) => {
    const target = event.target as Node | null;
    if (
      event.defaultPrevented ||
      !draft.doc() ||
      !(target === document.body || shell?.contains(target))
    )
      return;
    const action = shortcutFor(event);
    if (!action) return;
    const entry = designer.selectedEntry();
    // The root can't be moved, duplicated or deleted.
    const node = entry?.parentId ? entry : undefined;
    switch (action.kind) {
      case 'undo':
        draft.undo();
        break;
      case 'redo':
        draft.redo();
        break;
      case 'delete':
        if (!node) return;
        actions.remove(node.id);
        break;
      case 'duplicate':
        if (!node) return;
        actions.duplicate(node.id);
        break;
      case 'deselect':
        if (!entry) return;
        designer.select(null);
        break;
      case 'nudge': {
        const style =
          node &&
          nudgeStyle(node.node.style, action.dx, action.dy, action.large);
        if (!node || !style) return;
        actions.edit(
          setKeys(draft.doc()!, `node:${node.id}/style`, style),
          `nudge:${node.id}`
        );
        break;
      }
    }
    event.preventDefault();
  };
  document.addEventListener('keydown', onKeyDown);
  onCleanup(() => document.removeEventListener('keydown', onKeyDown));

  const clone = async () => {
    try {
      const created = await api.clone(props.widgetId);
      props.onOpen(created.widget.id);
    } catch {
      toast.error(t('widgets.designer.notices.cloneFailed'));
    }
  };

  const panes = (): Pane[] =>
    phone()
      ? ['canvas', 'layers', 'widget']
      : ['canvas', 'layers', 'inspector', 'widget'];
  const visible = (target: Pane) => layout.wide() || pane() === target;
  const sideVisible = () =>
    layout.wide() ||
    pane() === 'widget' ||
    (pane() === 'inspector' && !phone());
  const sideView = () =>
    layout.wide() ? side() : pane() === 'widget' ? 'widget' : 'inspector';
  const paneTabs: HTMLButtonElement[] = [];

  /** Where a checklist step takes the user. */
  const stepAction = (step: string) => {
    if (step === 'option')
      return () => (layout.wide() ? setSide('widget') : setPane('widget'));
    if (step === 'portrait') return () => designer.setShape('9:16');
    if (step === 'content')
      return () => (layout.wide() ? setSide('inspector') : setPane('layers'));
    return undefined;
  };

  const select = (id: string | null) => {
    designer.select(id);
    if (id && phone() && pane() === 'canvas') setSheet(true);
  };

  const inspector = () => (
    <Inspector
      t={t}
      draft={draft.doc()!}
      entry={designer.selectedEntry()}
      edit={actions.edit}
      select={(id) => designer.select(id)}
    />
  );

  const panels = () => (
    <WidgetPanels
      store={props.store}
      t={t}
      draft={draft.doc()!}
      widget={designer.widget() || { id: props.widgetId, name: '' }}
      edit={actions.edit}
      api={api}
      wrote={(result) => void draft.wrote(result)}
      notify={(kind, message) =>
        kind === 'success' ? toast.success(message) : toast.error(message)
      }
    />
  );

  return (
    <div
      class="widget-designer"
      ref={(el) => {
        shell = el;
        layout.ref(el);
      }}
    >
      <DesignerTopbar
        t={t}
        name={designer.widget()?.name || ''}
        onRename={actions.rename}
        onBack={props.onExit}
        status={draft.status()}
        revision={draft.revision()}
        remoteEdit={draft.remoteEdit()}
        others={designer.channel.others()}
        canUndo={draft.canUndo()}
        canRedo={draft.canRedo()}
        onUndo={draft.undo}
        onRedo={draft.redo}
        report={draft.report()}
        onProblems={() => designer.setProblemsOpen(true)}
        shape={designer.shape()}
        onShape={designer.setShape}
        publishing={designer.publishing()}
        onPublish={actions.publish}
      />
      <Switch
        fallback={
          <div class="widget-designer__loading">
            <LoadingOverlay show label={t('common.loading')} />
          </div>
        }
      >
        <Match when={failure() === 'readonly'}>
          <Notice tone="info" class="widget-designer__notice">
            <p>{t('widgets.designer.readonly')}</p>
            <Button
              label={t('widgets.designer.clone')}
              color="success"
              onClick={clone}
            />
          </Notice>
        </Match>
        <Match when={failure() === 'failed'}>
          <Notice tone="error" class="widget-designer__notice">
            <p>{t('widgets.designer.notices.loadFailed')}</p>
            <Button
              label={t('widgets.designer.retry')}
              color="secondary"
              onClick={load}
            />
          </Notice>
        </Match>
        <Match when={draft.doc()}>
          <Show when={layout.narrow()}>
            <div
              class="widget-designer__tabs"
              role="tablist"
              aria-label={t('common.sections')}
            >
              <For each={panes()}>
                {(target, index) => (
                  <button
                    ref={(el) => (paneTabs[index()] = el)}
                    type="button"
                    role="tab"
                    class="widget-designer__tab"
                    classList={{ 'is-active': pane() === target }}
                    aria-selected={pane() === target}
                    tabIndex={pane() === target ? 0 : -1}
                    onClick={() => setPane(target)}
                    onKeyDown={(event) => {
                      const next = tabKeyTarget(event, index(), panes().length);
                      if (next === undefined) return;
                      paneTabs[next]?.focus();
                      setPane(panes()[next]);
                    }}
                  >
                    {t(`widgets.designer.panes.${target}`)}
                  </button>
                )}
              </For>
            </div>
          </Show>
          <div
            class="widget-designer__body"
            classList={{ 'is-wide': layout.wide() }}
          >
            <aside
              class="widget-designer__layers"
              classList={{ 'is-hidden': !visible('layers') }}
            >
              <LayersPanel
                t={t}
                template={draft.doc()!.template}
                selectedId={designer.selected()}
                highlightIds={designer.highlightIds()}
                onSelect={(id) => designer.select(id)}
                onHover={designer.setHover}
                onMove={actions.move}
                onAdd={actions.add}
                onDuplicate={actions.duplicate}
                onRemove={actions.remove}
              />
            </aside>
            <main
              class="widget-designer__canvas"
              classList={{ 'is-hidden': !visible('canvas') }}
            >
              <Show when={!checklist.dismissed()}>
                <ChecklistCard
                  class="widget-designer__checklist"
                  title={t('widgets.designer.checklist.title')}
                  items={CHECKLIST_STEPS.map((step) => ({
                    id: step,
                    label: t(`widgets.designer.checklist.${step}`),
                    done: checklist.done(step),
                    action: stepAction(step),
                  }))}
                  labels={{
                    dismiss: t('widgets.designer.checklist.dismiss'),
                    done: t('widgets.designer.checklist.done'),
                    progress: (done, total) =>
                      t('widgets.designer.checklist.progress', {
                        done,
                        total,
                      }),
                  }}
                  onDismiss={checklist.dismiss}
                />
              </Show>
              <Show when={phone() && designer.selectedEntry()}>
                {(entry) => (
                  <div class="widget-designer__edit">
                    <Button
                      icon={BsPencil}
                      color="secondary"
                      label={t('widgets.designer.editSelected', {
                        name:
                          entry().node.name ||
                          t(`widgets.designer.types.${entry().node.type}`),
                      })}
                      onClick={() => setSheet(true)}
                    />
                  </div>
                )}
              </Show>
              <DesignerCanvas
                store={props.store}
                t={t}
                draft={draft.doc()!}
                widget={designer.widget() || { id: props.widgetId, name: '' }}
                change={draft.change()}
                shape={designer.shape()}
                selectedId={designer.selected()}
                hoverId={designer.hover()}
                highlightIds={designer.highlightIds()}
                manipulate={!coarse()}
                movable={(id) => !!designer.nodes().get(id)?.parentId}
                onSelect={select}
                onHover={designer.setHover}
                onGeometry={actions.geometry}
              />
            </main>
            <aside
              class="widget-designer__side"
              classList={{ 'is-hidden': !sideVisible() }}
            >
              <Show when={layout.wide()}>
                <div
                  class="widget-designer__side-switch"
                  role="tablist"
                  aria-label={t('common.sections')}
                >
                  <For each={['inspector', 'widget'] as const}>
                    {(target) => (
                      <button
                        type="button"
                        role="tab"
                        class="widget-designer__tab"
                        classList={{ 'is-active': side() === target }}
                        aria-selected={side() === target}
                        onClick={() => setSide(target)}
                      >
                        {t(`widgets.designer.panes.${target}`)}
                      </button>
                    )}
                  </For>
                </div>
              </Show>
              <div class="widget-designer__side-body">
                <Show when={sideView() === 'inspector'} fallback={panels()}>
                  {inspector()}
                </Show>
              </div>
            </aside>
          </div>
          <Show when={phone() && sheet() && designer.selectedEntry()}>
            <Modal
              title={t('widgets.designer.panes.inspector')}
              description=""
              closeLabel={t('common.close')}
              onClose={() => setSheet(false)}
              contentClass="widget-designer__sheet"
            >
              {inspector()}
            </Modal>
          </Show>
          <Show when={designer.problemsOpen()}>
            <ProblemsDrawer
              t={t}
              report={draft.report()}
              draft={draft.doc()!}
              onClose={() => designer.setProblemsOpen(false)}
              onSelect={(id) => {
                designer.select(id);
                designer.setProblemsOpen(false);
                if (layout.narrow()) setPane(phone() ? 'canvas' : 'inspector');
              }}
              edit={actions.edit}
            />
          </Show>
        </Match>
      </Switch>
    </div>
  );
};

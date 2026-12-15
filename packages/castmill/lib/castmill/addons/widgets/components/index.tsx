import {
  BsBraces,
  BsDatabase,
  BsEye,
  BsFiles,
  BsImages,
  BsPencilSquare,
  BsPlug,
  BsPlusLg,
  BsSliders,
  BsTranslate,
  BsTrash,
} from 'solid-icons/bs';
import { AiOutlineUpload } from 'solid-icons/ai';
import {
  Component,
  createSignal,
  createEffect,
  createMemo,
  Show,
  For,
  onMount,
  onCleanup,
  batch,
} from 'solid-js';

import {
  Button,
  Modal,
  Drawer,
  TableAction,
  Column,
  SortOptions,
  TableView,
  TableViewRef,
  ModalRef,
  TabItem,
  ConfirmDialog,
  ToastProvider,
  useToast,
  closeDetailUrl,
  detailUrlOptions,
  tableCardLabels,
  filtersLabel,
  TableCardContent,
  EntityCardIcon,
  EntityCardThumbnail,
  resolveWidgetIcon,
  formatInterval,
} from '@castmill/ui-common';
import { JsonWidget } from '@castmill/player';
import { WidgetsService, WidgetUsage } from '../services/widgets.service';
import { UploadComponent } from './upload';
import { JsonHighlight } from './json-highlight';
import { AssetsList } from './assets-list';
import { WidgetDetailsView } from './widget-details-view';
import { IntegrationsList } from '../../common/components/integrations-list';
import {
  parseWidgetsRoute,
  widgetsPath,
  WidgetsRoute,
} from './designer/routes';
import { DesignerPage } from './designer/shell/designer-page';
import { NewWidgetDialog } from './designer/new-widget/new-widget-dialog';
import { createAuthoringApi } from './designer/services/authoring.service';

import { DEFAULT_WIDGET_ICON } from '../../common/constants';
import './widgets.scss';
import { AddonStore } from '../../common/interfaces/addon-store';
import {
  getTranslatedWidgetName,
  getTranslatedWidgetDescription,
} from '../../common/utils/widget-catalog-utils';

// Widget type with required ID and slug for table display and API calls
type WidgetWithId = JsonWidget & { id: number; slug: string };

const WidgetsPage: Component<{
  store: AddonStore;
  params: any;
  /** Router location (route props); reactive, unlike window.location. */
  location?: { pathname: string; search: string };
}> = (props) => {
  // Get i18n functions from store
  const t = (key: string, params?: Record<string, any>) =>
    props.store.i18n?.t(key, params) || key;
  const locale = () => props.store.i18n?.locale() || 'en';
  const toast = useToast();

  const renderJson = (json: unknown) => (
    <JsonHighlight
      json={json}
      copyLabel={t('widgets.json.copy')}
      copiedMessage={t('widgets.json.copied')}
      onCopyError={() => toast.error(t('widgets.json.copyFailed'))}
    />
  );

  const getWidgetName = (widget: WidgetWithId): string =>
    getTranslatedWidgetName(widget, locale());

  const getWidgetDescription = (widget: WidgetWithId): string | undefined =>
    getTranslatedWidgetDescription(widget, locale());

  // Helper function to check permissions
  const canPerformAction = (resource: string, action: string): boolean => {
    if (!props.store.permissions?.matrix) return false;
    const allowedActions =
      props.store.permissions.matrix[
        resource as keyof typeof props.store.permissions.matrix
      ];
    return allowedActions?.includes(action as any) ?? false;
  };

  const itemsPerPage = 10;

  const [showDrawer, setShowDrawer] = createSignal(false);
  const [currentWidget, setCurrentWidget] = createSignal<
    WidgetWithId | undefined
  >();
  const [initialTabIndex, setInitialTabIndex] = createSignal(0);
  const [widgetHasIntegrations, setWidgetHasIntegrations] = createSignal(false);

  // Delete confirmation state
  const [showDeleteConfirm, setShowDeleteConfirm] = createSignal(false);
  const [widgetToDelete, setWidgetToDelete] = createSignal<
    WidgetWithId | undefined
  >();
  const [widgetUsage, setWidgetUsage] = createSignal<WidgetUsage[]>([]);
  const [isLoadingUsage, setIsLoadingUsage] = createSignal(false);
  const [isDeleting, setIsDeleting] = createSignal(false);

  // Flag to prevent URL effect from interfering while opening drawer programmatically
  let isOpeningDrawer = false;

  const [showUploadModal, setShowUploadModal] = createSignal(false);
  let uploadModalRef: ModalRef | undefined = undefined;
  const [showNewWidget, setShowNewWidget] = createSignal(false);

  const [tableRef, setRef] = createSignal<TableViewRef<number, WidgetWithId>>();

  // Memoized tabs array that reacts to widgetHasIntegrations changes
  const detailsTabs = createMemo(() => {
    const widget = currentWidget();
    const hasIntegrations = widgetHasIntegrations();

    if (!widget) return [];

    const tabs: TabItem[] = [
      {
        title: t('widgets.template'),
        icon: BsBraces,
        content: () => renderJson(widget.template),
      },
    ];

    if (widget.options_schema) {
      tabs.push({
        title: t('widgets.optionsSchema'),
        icon: BsSliders,
        content: () => renderJson(widget.options_schema),
      });
    }

    if (widget.data_schema) {
      tabs.push({
        title: t('widgets.dataSchema'),
        icon: BsDatabase,
        content: () => renderJson(widget.data_schema),
      });
    }

    tabs.push({
      title: t('widgets.translations'),
      icon: BsTranslate,
      content: () => renderJson(widget.translations || {}),
    });

    // Add assets tab if widget has assets
    if (widget.assets && Object.keys(widget.assets).length > 0) {
      tabs.push({
        title: t('widgets.assets.title'),
        icon: BsImages,
        content: () => (
          <AssetsList
            assets={widget.assets}
            widgetSlug={widget.slug}
            baseUrl={props.store.env.baseUrl}
            t={t}
          />
        ),
      });
    }

    if (hasIntegrations) {
      tabs.push({
        title: t('widgets.integrations.title'),
        icon: BsPlug,
        content: () => (
          <IntegrationsList
            store={props.store}
            widgetId={widget.id}
            widgetSlug={widget.slug}
            baseUrl={props.store.env.baseUrl}
          />
        ),
      });
    }

    return tabs;
  });

  const refreshData = () => {
    tableRef()?.reloadData();
  };

  // Helper to open widget drawer by ID with optional tab selection
  const openWidgetDrawerById = async (widgetId: number, tab?: string) => {
    try {
      const widget = await WidgetsService.getWidgetById(
        props.store.env.baseUrl,
        props.store.organizations.selectedId,
        widgetId
      );

      if (widget) {
        // Check if widget has integrations
        const integrations = await WidgetsService.getWidgetIntegrations(
          props.store.env.baseUrl,
          props.store.organizations.selectedId,
          (widget as WidgetWithId).slug
        );
        const hasIntegrations = integrations.length > 0;

        // Calculate tab index based on available tabs
        let tabIndex = 0;
        if (tab) {
          // The tab indices depend on which schemas exist for the widget
          const tabNames = ['template'];
          if (widget.options_schema) tabNames.push('options');
          if (widget.data_schema) tabNames.push('data');
          tabNames.push('translations');
          if (widget.assets && Object.keys(widget.assets).length > 0)
            tabNames.push('assets');
          if (hasIntegrations) tabNames.push('integrations');

          const foundIndex = tabNames.indexOf(tab);
          if (foundIndex >= 0) {
            tabIndex = foundIndex;
          }
        }

        batch(() => {
          setWidgetHasIntegrations(hasIntegrations);
          setInitialTabIndex(tabIndex);
          setCurrentWidget(widget as WidgetWithId);
          setShowDrawer(true);
        });
      }
    } catch (err) {
      console.error('Failed to open widget:', err);
    }
  };

  const widgetsUrl = (widgetId?: number) => {
    const url = `/org/${props.store.organizations.selectedId}/content/widgets`;
    return widgetId === undefined ? url : `${url}/${widgetId}`;
  };

  // Navigate through the dashboard router so its location (and browser/swipe
  // back) stays in sync with the open widget.
  const navigateTo = (
    url: string,
    options: { replace?: boolean; state?: Record<string, unknown> }
  ) => {
    const navigate = props.store.router?.navigate;
    if (navigate) {
      navigate(url, options);
    } else if (options.replace) {
      window.history.replaceState(options.state ?? null, '', url);
    } else {
      window.history.pushState(options.state ?? null, '', url);
    }
  };

  // Open widget drawer and update URL
  const openWidgetDrawer = async (
    widget: WidgetWithId,
    tabIndex: number = 0
  ) => {
    // Set flag to prevent URL effect from interfering
    isOpeningDrawer = true;

    // Check if widget has integrations
    const integrations = await WidgetsService.getWidgetIntegrations(
      props.store.env.baseUrl,
      props.store.organizations.selectedId,
      widget.slug
    );
    const hasIntegrations = integrations.length > 0;

    // Update URL FIRST to prevent the createEffect from closing the drawer
    // The effect checks lastProcessedUrl to avoid duplicate processing
    const newUrl = widgetsUrl(widget.id);
    lastProcessedUrl = newUrl;
    navigateTo(
      newUrl,
      detailUrlOptions(window.location.pathname !== widgetsUrl())
    );

    batch(() => {
      setWidgetHasIntegrations(hasIntegrations);
      setInitialTabIndex(tabIndex);
      setCurrentWidget(widget);
      setShowDrawer(true);
    });

    // Reset flag after a microtask to ensure effect has run
    queueMicrotask(() => {
      isOpeningDrawer = false;
    });
  };

  // Close widget drawer and update URL
  const closeWidgetDrawer = () => {
    setShowDrawer(false);
    setCurrentWidget(undefined);
    setInitialTabIndex(0);
    setWidgetHasIntegrations(false);
    closeDetailUrl(() => navigateTo(widgetsUrl(), { replace: true }));
  };

  // Track last processed URL to avoid duplicate processing
  let lastProcessedUrl = '';

  // Sync the drawer with the URL on load and on browser back/forward.
  // URL pattern: /org/:orgId/content/widgets/:widgetId?tab=integrations
  const syncDrawerWithUrl = () => {
    // Skip if we're in the middle of programmatically opening a drawer
    if (isOpeningDrawer) return;

    const path = props.location?.pathname ?? window.location.pathname;
    const search = props.location?.search ?? window.location.search;
    const fullUrl = path + search;

    // Skip if we already processed this URL
    if (fullUrl === lastProcessedUrl) return;

    // Check if this is a widgets path
    if (!path.includes('/content/widgets')) return;

    const route = parseWidgetsRoute(path);
    setShowNewWidget(route.kind === 'new');

    if (route.kind === 'details') {
      // Get tab from query params
      const urlParams = new URLSearchParams(search);
      const tab = urlParams.get('tab') || undefined;
      lastProcessedUrl = fullUrl;
      openWidgetDrawerById(route.id, tab);
    } else {
      // No widget ID in URL - close drawer if open
      lastProcessedUrl = fullUrl;
      if (showDrawer()) {
        setShowDrawer(false);
        setCurrentWidget(undefined);
        setInitialTabIndex(0);
      }
    }
  };

  createEffect(() => {
    // Track before syncDrawerWithUrl's early returns so menu links to this
    // page (no popstate) still close the drawer.
    void props.location?.pathname;
    void props.location?.search;
    syncDrawerWithUrl();
  });

  // Addons don't share the dashboard router's reactivity, so listen directly.
  onMount(() => {
    window.addEventListener('popstate', syncDrawerWithUrl);
    onCleanup(() => window.removeEventListener('popstate', syncDrawerWithUrl));
  });

  // Register keyboard shortcuts
  onMount(() => {
    if (props.store.keyboardShortcuts) {
      const { registerShortcutAction } = props.store.keyboardShortcuts;

      registerShortcutAction(
        'generic-create',
        () => {
          if (canPerformAction('widgets', 'create')) {
            openNewWidget();
          }
        },
        () => window.location.pathname.includes('/widgets')
      );

      registerShortcutAction(
        'generic-search',
        () => {
          const currentTableRef = tableRef();
          if (currentTableRef) {
            currentTableRef.focusSearch();
          }
        },
        () => window.location.pathname.includes('/widgets')
      );
    }
  });

  const openUploadModal = () => {
    setShowUploadModal(true);
  };

  const goTo = (route: WidgetsRoute, replace = false) =>
    navigateTo(widgetsPath(props.store.organizations.selectedId, route), {
      replace,
    });

  // Like the details drawer: Back closes the dialog instead of leaving the list.
  const openNewWidget = () =>
    navigateTo(
      widgetsPath(props.store.organizations.selectedId, { kind: 'new' }),
      detailUrlOptions(window.location.pathname !== widgetsUrl())
    );

  const openDesigner = (widget: WidgetWithId) =>
    goTo({ kind: 'design', id: widget.id });

  const cloneWidget = async (widget: WidgetWithId) => {
    try {
      const api = createAuthoringApi(
        props.store.env.baseUrl,
        props.store.organizations.selectedId
      );
      const created = await api.clone(widget.id);
      goTo({ kind: 'design', id: created.widget.id });
    } catch {
      toast.error(t('widgets.designer.notices.cloneFailed'));
    }
  };

  // Delete handlers
  const openDeleteConfirm = async (widget: WidgetWithId) => {
    setWidgetToDelete(widget);
    setIsLoadingUsage(true);
    setShowDeleteConfirm(true);

    try {
      const usage = await WidgetsService.getWidgetUsage(
        props.store.env.baseUrl,
        props.store.organizations.selectedId,
        widget.id
      );
      setWidgetUsage(usage.data);
    } catch (error) {
      console.error('Failed to fetch widget usage:', error);
      setWidgetUsage([]);
    } finally {
      setIsLoadingUsage(false);
    }
  };

  const closeDeleteConfirm = () => {
    setShowDeleteConfirm(false);
    setWidgetToDelete(undefined);
    setWidgetUsage([]);
    setIsDeleting(false);
  };

  const handleDeleteWidget = async () => {
    const widget = widgetToDelete();
    if (!widget) return;

    setIsDeleting(true);
    try {
      await WidgetsService.removeWidget(
        props.store.env.baseUrl,
        props.store.organizations.selectedId,
        String(widget.id)
      );
      refreshData();
      closeDeleteConfirm();
    } catch (error) {
      console.error('Failed to delete widget:', error);
      setIsDeleting(false);
    }
  };

  const fetchData = async ({
    page,
    sortOptions,
    search,
    filters,
  }: {
    page: { num: number; size: number };
    sortOptions: SortOptions;
    search?: string;
    filters?: Record<string, string | boolean>;
  }) => {
    const result = await WidgetsService.fetchWidgets(
      props.store.env.baseUrl,
      props.store.organizations.selectedId,
      {
        page: page.num,
        page_size: page.size,
        sortOptions,
        search,
        filters,
      }
    );

    // Cast to WidgetWithId since widgets from the server always have IDs
    return {
      data: result.data as WidgetWithId[],
      count: result.count,
    };
  };

  // Compact mobile card: icon, description, type · availability · interval
  const widgetCard = (widget: WidgetWithId): TableCardContent => {
    const icon = resolveWidgetIcon(widget.icon, props.store.env.baseUrl);
    const scope = widget.scope || 'system';
    return {
      visual: icon.src ? (
        <EntityCardThumbnail
          src={icon.src}
          alt=""
          fit="cover"
          fallbackGlyph={DEFAULT_WIDGET_ICON}
        />
      ) : (
        <EntityCardIcon glyph={icon.glyph || DEFAULT_WIDGET_ICON} />
      ),
      title: getWidgetName(widget),
      titleText: getWidgetName(widget),
      subtitle: getWidgetDescription(widget),
      meta: [
        widget.template?.type,
        t(`widgets.scope.${scope}`),
        !!widget.update_interval_seconds && (
          <span title={t('widgets.updateInterval')}>
            {formatInterval(widget.update_interval_seconds, locale())}
          </span>
        ),
      ],
    };
  };

  // Use function to make columns reactive to i18n changes
  const columns = (): Column<number, WidgetWithId>[] => [
    {
      key: 'name',
      title: t('common.name'),
      sortable: true,
      render: (widget: WidgetWithId) => {
        const icon = resolveWidgetIcon(widget.icon, props.store.env.baseUrl);

        return (
          <div style="display: flex; align-items: flex-start; gap: 8px;">
            <div style="font-size: 1.5em; min-width: 32px; line-height: 1; display: flex; align-items: center; justify-content: center;">
              {icon.src ? (
                <img
                  src={icon.src}
                  alt={widget.name}
                  style="width: 32px; height: 32px; object-fit: contain; border-radius: 4px;"
                  onError={(e) => {
                    // Fallback to emoji if image fails to load
                    (e.target as HTMLImageElement).style.display = 'none';
                    const fallback =
                      document.createTextNode(DEFAULT_WIDGET_ICON);
                    e.target.parentNode?.appendChild(fallback);
                  }}
                />
              ) : (
                <span>{icon.glyph || DEFAULT_WIDGET_ICON}</span>
              )}
            </div>
            <div style="text-align: left; flex: 1;">
              <div style="font-weight: 500;">{getWidgetName(widget)}</div>
              {(() => {
                const desc = getWidgetDescription(widget);
                return (
                  desc && (
                    <div style="font-size: 0.85em; color: var(--cm-text-tertiary); margin-top: 2px;">
                      {desc}
                    </div>
                  )
                );
              })()}
            </div>
          </div>
        );
      },
    },
    {
      key: 'template',
      title: t('common.type'),
      render: (widget: WidgetWithId) => {
        const type = widget.template?.type || t('common.unknown');
        return (
          <span
            style={`
            display: inline-block;
            padding: 4px 10px;
            border-radius: 4px;
            font-size: 0.85em;
            font-weight: 500;
            background: #e8f4f8;
            color: #0066cc;
            border: 1px solid #b3d9f2;
          `}
          >
            {type}
          </span>
        );
      },
    },
    {
      key: 'scope',
      title: t('widgets.scope.title'),
      render: (widget: WidgetWithId) => (
        <span class={`widget-scope widget-scope--${widget.scope || 'system'}`}>
          {t(`widgets.scope.${widget.scope || 'system'}`)}
        </span>
      ),
    },
    {
      key: 'update_interval_seconds',
      title: t('widgets.updateInterval'),
      sortable: true,
      render: (widget: WidgetWithId) =>
        widget.update_interval_seconds
          ? `${widget.update_interval_seconds}s`
          : t('common.notAvailable'),
    },
  ];

  // Use function to make actions reactive to i18n changes
  const actions = (): TableAction<WidgetWithId>[] => [
    {
      label: t('widgets.viewDetails'),
      icon: BsEye,
      handler: (widget: WidgetWithId) => openWidgetDrawer(widget),
    },
    ...(canPerformAction('widgets', 'update')
      ? [
          {
            label: t('widgets.designer.design'),
            icon: BsPencilSquare,
            handler: openDesigner,
            // Only the organization's own widgets have drafts.
            hidden: (widget: WidgetWithId) => !widget.can_manage,
          },
        ]
      : []),
    ...(canPerformAction('widgets', 'create')
      ? [
          {
            label: t('widgets.designer.clone'),
            icon: BsFiles,
            handler: cloneWidget,
          },
        ]
      : []),
    // Only include delete action if user has delete permission
    ...(canPerformAction('widgets', 'delete')
      ? [
          {
            label: t('widgets.delete'),
            icon: BsTrash,
            handler: (widget: WidgetWithId) => openDeleteConfirm(widget),
            // Only the organization's own widgets can be deleted.
            disabled: (widget: WidgetWithId) => !widget.can_manage,
          },
        ]
      : []),
  ];

  return (
    <div class="widgets-page">
      {/* Delete confirmation dialog */}
      <ConfirmDialog
        show={showDeleteConfirm()}
        title={t('widgets.deleteConfirmTitle')}
        message={
          widgetUsage().length > 0
            ? t('widgets.deleteConfirmUsageWarning', {
                widget: widgetToDelete()?.name,
                count: widgetUsage().length,
              })
            : t('widgets.deleteConfirmMessage', {
                widget: widgetToDelete()?.name,
              })
        }
        onConfirm={handleDeleteWidget}
        onClose={closeDeleteConfirm}
      >
        <Show when={isLoadingUsage()}>
          <div class="usage-loading">{t('common.loading')}</div>
        </Show>
        <Show when={!isLoadingUsage() && widgetUsage().length > 0}>
          <div class="usage-warning">
            <p class="usage-warning-text">{t('widgets.usedInPlaylists')}</p>
            <ul class="usage-list">
              <For each={widgetUsage()}>
                {(usage) => <li class="usage-item">{usage.playlist_name}</li>}
              </For>
            </ul>
            <p class="usage-cascade-note">{t('widgets.deleteCascadeNote')}</p>
          </div>
        </Show>
        <Show when={isDeleting()}>
          <div class="deleting-indicator">{t('common.deleting')}</div>
        </Show>
      </ConfirmDialog>

      <Show when={showUploadModal()}>
        <Modal
          ref={(ref: ModalRef) => (uploadModalRef = ref)}
          title={t('widgets.uploadWidget')}
          description={t('widgets.uploadDescription')}
          onClose={() => setShowUploadModal(false)}
          contentClass="widget-upload-modal"
        >
          <UploadComponent
            baseUrl={props.store.env.baseUrl}
            organizationId={props.store.organizations.selectedId}
            t={t}
            onFileUpload={() => {
              // File upload started
            }}
            onUploadComplete={() => {
              refreshData();
            }}
            onCancel={() => {
              uploadModalRef?.close();
            }}
          />
        </Modal>
      </Show>

      <Show when={showNewWidget()}>
        <NewWidgetDialog
          store={props.store}
          onClose={() => {
            setShowNewWidget(false);
            closeDetailUrl(() => goTo({ kind: 'list' }, true));
          }}
          onCreated={(id) => goTo({ kind: 'design', id }, true)}
        />
      </Show>

      <Show when={showDrawer()}>
        <Drawer
          title={getWidgetName(currentWidget()!)}
          onClose={closeWidgetDrawer}
          placement="right"
          size="lg"
          closeOnOutsideClick
          outsideClickIgnoreSelector="tbody tr, [data-testid='table-card']"
        >
          <WidgetDetailsView
            widget={currentWidget()!}
            description={getWidgetDescription(currentWidget()!)}
            tabs={detailsTabs()}
            initialIndex={initialTabIndex()}
            t={t}
            onCopyError={() => toast.error(t('widgets.details.copySlugFailed'))}
          />
        </Drawer>
      </Show>

      <TableView<number, WidgetWithId>
        title={t('widgets.title')}
        resource="widgets"
        params={props.params}
        fetchData={fetchData}
        ref={setRef}
        toolbar={{
          description: () => t('pageDescriptions.widgets'),
          filtersLabel: filtersLabel(t),
          searchPlaceholder: t('common.search'),
          mainAction: (
            <div class="widgets-page__actions">
              <Button
                label={t('widgets.uploadWidget')}
                onClick={openUploadModal}
                icon={AiOutlineUpload}
                color="secondary"
                disabled={!canPerformAction('widgets', 'create')}
              />
              <Button
                label={t('widgets.designer.new.title')}
                onClick={openNewWidget}
                icon={BsPlusLg}
                color="success"
                disabled={!canPerformAction('widgets', 'create')}
              />
            </div>
          ),
        }}
        table={{
          cardLabels: tableCardLabels(t),
          card: widgetCard,
          columns,
          actions,
          actionsLabel: t('common.actions'),
          defaultRowAction: {
            icon: BsEye,
            handler: (widget: WidgetWithId) => openWidgetDrawer(widget),
            label: t('widgets.viewDetails'),
          },
        }}
        pagination={{ itemsPerPage }}
      />
    </div>
  );
};

/**
 * The widgets addon: the list (with the details drawer and the "New widget"
 * dialog) or, at `/:id/design`, the widget designer.
 */
const WidgetsRoot: Component<{
  store: AddonStore;
  params: any;
  location?: { pathname: string; search: string };
}> = (props) => {
  const [fallbackPath, setFallbackPath] = createSignal(
    window.location.pathname
  );
  onMount(() => {
    const update = () => setFallbackPath(window.location.pathname);
    window.addEventListener('popstate', update);
    onCleanup(() => window.removeEventListener('popstate', update));
  });
  const route = createMemo(() =>
    parseWidgetsRoute(props.location?.pathname ?? fallbackPath())
  );
  const designId = createMemo(() => {
    const current = route();
    return current.kind === 'design' ? current.id : null;
  });
  const go = (path: string) => {
    if (props.store.router?.navigate) props.store.router.navigate(path);
    else {
      window.history.pushState(null, '', path);
      setFallbackPath(path);
    }
  };
  const orgId = () => props.store.organizations.selectedId;

  return (
    <Show when={designId()} keyed fallback={<WidgetsPage {...props} />}>
      {(id) => (
        <DesignerPage
          store={props.store}
          widgetId={id}
          onExit={() => go(widgetsPath(orgId(), { kind: 'list' }))}
          onOpen={(next) =>
            go(widgetsPath(orgId(), { kind: 'design', id: next }))
          }
        />
      )}
    </Show>
  );
};

export default (props: {
  store: AddonStore;
  params: any;
  location?: { pathname: string; search: string };
}) => (
  <ToastProvider>
    <WidgetsRoot {...props} />
  </ToastProvider>
);

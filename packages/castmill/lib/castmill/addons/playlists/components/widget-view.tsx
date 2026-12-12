import {
  Component,
  onMount,
  createEffect,
  onCleanup,
  createSignal,
  createMemo,
  on,
  untrack,
} from 'solid-js';
import { Socket, Channel } from 'phoenix';
import { authFetch } from '../../common/services/auth-fetch';

import {
  Playlist,
  PlayerUI,
  PlayerUIControls,
  JsonPlaylistItem,
  JsonPlaylist,
  JsonWidgetConfig,
  JsonWidget,
  OptionsDict,
  parseAspectRatio,
  previewScreenScale,
} from '@castmill/player';
import { ResourceManager, Cache, StorageDummy } from '@castmill/cache';

import styles from './widget-view.module.scss';
import { safeStringify } from './utils';
import { getDefaultDataFromSchema } from '../utils/schema-utils';

interface WidgetViewProps {
  widget: JsonWidget;
  config: JsonWidgetConfig;
  options: OptionsDict;
  baseUrl?: string;
  socket?: Socket;
  locale?: string;
  previewDiscriminatorId?: string | null;
  onPreviewDataUpdate?: (data: Record<string, any>) => void;
  /**
   * When provided, the parent controls the integration data shown in the
   * preview (e.g. the widget config dialog fetches data based on the live,
   * in-progress options). Supplying this prop (even as `null`) disables the
   * internal config-id based fetch so the preview reflects unsaved option
   * changes such as switching temperature units.
   */
  previewData?: Record<string, any> | null;
  /** Stops playback, e.g. while texts are edited in the preview. */
  paused?: boolean;
  /**
   * Width / height of the screen the item plays on (the playlist's), used
   * when neither a layout option nor the widget fixes an aspect ratio.
   */
  fallbackAspectRatio?: number;
  /**
   * Renders `data-cm-id` attributes from the template's draft node `$id`s
   * (the player's `designer` global), for the widget designer.
   */
  designer?: boolean;
  /**
   * Called with the root element of each new render once it is shown (after
   * every rebuild), e.g. to map rendered elements to template nodes.
   */
  onRendered?: (element: HTMLElement) => void;
}

/**
 * Resolves which data set the widget preview should render, in priority order:
 * parent-provided preview data (live, unsaved options) > fetched integration
 * data > saved config data > schema defaults.
 */
export const resolveEffectiveWidgetData = (
  previewData: Record<string, any> | null | undefined,
  integrationData: Record<string, any> | null,
  configData: Record<string, any> | null,
  defaultData: Record<string, any>
): Record<string, any> => {
  return previewData ?? (integrationData || configData || defaultData);
};

/**
 * The feed shown by a widget whose options pick a data feed
 * (`"choices": {"list": "feeds"}`), or undefined.
 */
export const getWidgetFeedId = (
  widget: JsonWidget,
  options?: OptionsDict
): string | undefined => {
  const schema = (widget.options_schema || {}) as Record<string, any>;
  if (Array.isArray(schema) || !options) return undefined;
  const key = Object.keys(schema).find(
    (field) => schema[field]?.choices?.list === 'feeds'
  );
  const value = key ? options[key] : undefined;
  return typeof value === 'string' && value !== '' ? value : undefined;
};

export interface WidgetFeedSnapshot {
  feedId: string;
  data: Record<string, any>;
}

export const feedSnapshotForSelection = (
  snapshot: WidgetFeedSnapshot | null,
  feedId: string | undefined
): WidgetFeedSnapshot | null => (snapshot?.feedId === feedId ? snapshot : null);

export const matchesWidgetDataUpdate = (
  payload: { widget_id: string; discriminator_id: string },
  widgetId: number,
  discriminatorId: string | null
): boolean =>
  discriminatorId !== null &&
  payload.widget_id === String(widgetId) &&
  payload.discriminator_id === discriminatorId;

export const applyWidgetMaxItemsFilter = (
  data: Record<string, any>,
  options: OptionsDict
): Record<string, any> => {
  const maxItems = options.max_items || 10;

  if (
    Array.isArray(data.items) &&
    typeof maxItems === 'number' &&
    Number.isInteger(maxItems) &&
    maxItems > 0
  ) {
    return { ...data, items: data.items.slice(0, maxItems) };
  }

  return data;
};

export const getWidgetViewAspectRatio = (
  widget: JsonWidget,
  options?: OptionsDict,
  fallback?: number
): number | null => {
  if (options) {
    for (const value of Object.values(options)) {
      if (
        value &&
        typeof value === 'object' &&
        'aspectRatio' in value &&
        'layoutId' in value
      ) {
        const ratio = parseAspectRatio(
          (value as { aspectRatio: string }).aspectRatio
        );
        if (ratio) return ratio;
      }
    }
  }

  return (
    parseAspectRatio(widget.aspect_ratio) ??
    (fallback && isFinite(fallback) && fallback > 0 ? fallback : null)
  );
};

export const getWidgetViewContainerStyle = (
  size: { width: number; height: number },
  aspectRatio: number | null
) => {
  if (size.width > 0 && size.height > 0) {
    if (aspectRatio === null) {
      return {
        width: `${size.width}px`,
        height: `${size.height}px`,
      };
    }

    const dims = calculateContainDimensions(
      size.width,
      size.height,
      aspectRatio
    );

    return {
      width: `${dims.width}px`,
      height: `${dims.height}px`,
    };
  }

  if (aspectRatio === null) {
    return { width: '100%', height: '100%' };
  }

  return { 'aspect-ratio': `${aspectRatio}`, width: '100%', height: 'auto' };
};

const calculateContainDimensions = (
  containerWidth: number,
  containerHeight: number,
  aspectRatio: number
) => {
  const containerAspect = containerWidth / containerHeight;

  if (aspectRatio > containerAspect) {
    return {
      width: containerWidth,
      height: containerWidth / aspectRatio,
    };
  } else {
    return {
      width: containerHeight * aspectRatio,
      height: containerHeight,
    };
  }
};

export const WidgetView: Component<WidgetViewProps> = (props) => {
  const cache = new Cache(
    new StorageDummy('widget-editor'),
    'widget-editor-cache',
    100
  );
  const resourceManager = new ResourceManager(cache);

  let controls: PlayerUIControls;
  let playerUI: PlayerUI;
  let notificationChannel: Channel | null = null;
  let integrationUpdateRef: number | null = null;
  let containerRef: HTMLDivElement | undefined;
  // Element refs, not ids, so several previews can share a page.
  let playerRef!: HTMLDivElement;
  let controlsRef!: HTMLDivElement;
  let shownSubscription: { unsubscribe(): void } | undefined;
  let resizeObserver: ResizeObserver | undefined;

  // Signal for calculated dimensions based on container and aspect ratio
  const [containerSize, setContainerSize] = createSignal<{
    width: number;
    height: number;
  }>({ width: 0, height: 0 });

  // Signal to store integration data
  const [integrationData, setIntegrationData] = createSignal<Record<
    string,
    any
  > | null>(null);
  // Latest data pushed for the feed this widget shows. It wins over fetched or
  // parent-provided data until the selected feed changes.
  const [feedData, setFeedData] = createSignal<WidgetFeedSnapshot | null>(null);
  createEffect(
    on(
      () => getWidgetFeedId(props.widget, props.options),
      (feedId) =>
        setFeedData((snapshot) => feedSnapshotForSelection(snapshot, feedId))
    )
  );
  const [integrationDiscriminatorId, setIntegrationDiscriminatorId] =
    createSignal<string | null>(null);
  // Start with dataLoaded=true so preview renders immediately with defaults
  // The fetch effect will set it to false only when actually fetching
  const [dataLoaded, setDataLoaded] = createSignal(true);

  // Track the current seek position to restore it when options change
  // Start at 0 on first render; user can manually seek to skip intro animations
  let currentSeekPosition = 0;
  let isFirstRender = true;

  // Fetch integration data if widget config has an ID
  const fetchIntegrationData = async () => {
    if (props.config.id && props.baseUrl) {
      try {
        const url = `${props.baseUrl}/dashboard/widget-configs/${props.config.id}/data`;
        const response = await authFetch(url);

        if (response.ok) {
          const result = await response.json();
          setIntegrationDiscriminatorId(result.discriminator_id ?? null);
          if (result.data) {
            setIntegrationData(result.data);
          }
        }
      } catch (error) {
        console.warn('Failed to fetch integration data:', error);
      }
    }
    setDataLoaded(true);
  };

  // Subscribe to real-time widget config data updates via the notifications channel.
  // Security: Users only receive updates for organizations they belong to,
  // as they only subscribe to organization channels they're members of.
  const subscribeToWidgetConfigUpdates = () => {
    if (!props.socket) {
      return;
    }

    // Get channels from the socket - the notifications channel should already be joined
    const channels = (props.socket as any).channels as Channel[];
    notificationChannel =
      channels?.find((ch: Channel) => ch.topic.startsWith('notifications:')) ||
      null;

    if (!notificationChannel) {
      return;
    }

    // Listen for widget config data updates and store the ref for cleanup
    integrationUpdateRef = notificationChannel.on(
      'widget_config_data_update',
      (payload: {
        type: string;
        widget_id: string;
        integration_id: number;
        discriminator_id: string;
        data: Record<string, any>;
        updated_at: string;
        feed_id?: string;
      }) => {
        if (payload.feed_id) {
          if (
            payload.feed_id === getWidgetFeedId(props.widget, props.options)
          ) {
            setFeedData({ feedId: payload.feed_id, data: payload.data });
          }
          return;
        }
        const discriminatorId =
          props.previewData !== undefined
            ? (props.previewDiscriminatorId ?? null)
            : integrationDiscriminatorId();

        if (
          matchesWidgetDataUpdate(payload, props.widget.id, discriminatorId)
        ) {
          const filteredData = applyWidgetMaxItemsFilter(
            payload.data,
            props.options
          );

          if (props.onPreviewDataUpdate) {
            props.onPreviewDataUpdate(filteredData);
          } else {
            setIntegrationData(filteredData);
          }
        }
      }
    );
  };

  onMount(async () => {
    await cache.init();
    subscribeToWidgetConfigUpdates();
  });

  // Fetch integration data reactively when config changes
  // This ensures data is fetched:
  // 1. On initial mount when config.id is available
  // 2. When a new widget is added and receives its widget_config_id
  // 3. When config.options change after a save (affects the discriminator)
  createEffect(() => {
    // Track these props for reactivity - accessing them inside the effect
    // ensures SolidJS tracks them as dependencies
    const configId = props.config.id;
    const configOptions = props.config.options;

    // When previewData is supplied, the parent drives the integration data
    // based on the live (possibly unsaved) options, so skip the config-id
    // fetch which would otherwise read the previously saved options.
    if (props.previewData !== undefined) {
      setDataLoaded(true);
      return;
    }

    setIntegrationDiscriminatorId(null);

    // Only set loading state if we have something to fetch
    // For new widgets without an ID, we skip fetching and use defaults
    if (configId && props.baseUrl) {
      setDataLoaded(false);
    }

    // Trigger async fetch (will be a no-op if no configId)
    (async () => {
      await fetchIntegrationData();
    })();
  });

  createEffect(() => {
    // Wait until data loading is complete
    if (!dataLoaded()) return;

    // IMPORTANT: Explicitly access these props at the top level for proper
    // SolidJS dependency tracking. Accessing them inside nested objects or
    // spreads may not register them as dependencies.
    const currentWidget = props.widget;
    const currentConfig = props.config;
    const currentOptions = props.options;

    // Force SolidJS to track deep changes in options by serializing
    // This ensures the effect re-runs when any nested property changes
    // (e.g., when a playlist reference is selected in a Layout widget)
    const _optionsFingerprint = safeStringify(currentOptions);

    // Generate default data from data_schema for preview mode
    const defaultData = getDefaultDataFromSchema(currentWidget.data_schema);

    // Priority: parent-provided preview data > integration data > config data > default data
    const integration = integrationData();
    const configData =
      currentConfig.data && Object.keys(currentConfig.data).length > 0
        ? currentConfig.data
        : null;
    const pushed = feedSnapshotForSelection(
      feedData(),
      getWidgetFeedId(currentWidget, currentOptions)
    );
    const effectiveData =
      pushed !== null
        ? pushed.data
        : resolveEffectiveWidgetData(
            props.previewData,
            integration,
            configData,
            defaultData
          );

    // Calculate duration from options (supports 'duration' or 'display_duration')
    // Convert from seconds to milliseconds, default to 10 seconds
    const durationFromOptions =
      currentOptions.duration ?? currentOptions.display_duration ?? null;
    const previewDuration =
      typeof durationFromOptions === 'number' ? durationFromOptions * 1000 : 0;

    const dummyJsonPlaylistItem: JsonPlaylistItem = {
      id: 123, // Dummy ID
      duration: previewDuration, // Use duration from options, or let widget determine it
      offset: 0, // Dummy offset
      widget: currentWidget,
      slack: 0, // No slack for preview
      name: 'widget-layer', // Dummy name
      config: {
        ...currentConfig,
        options: currentOptions,
        data: effectiveData,
      },
    };

    const jsonPlaylist: JsonPlaylist = {
      id: 123, // Dummy ID
      name: 'widget-playlist', // Dummy name
      items: [dummyJsonPlaylistItem],
      status: 'live',
      locale: props.locale,
    };

    const playlist = Playlist.fromJSON(jsonPlaylist, resourceManager, {
      target: 'preview',
      baseUrl: props.baseUrl,
      freezePreviewDuringLoad: true,
      // Paused, a widget parked at 0:00 shows its settled preview frame.
      showPreviewFrames: () => !playerUI?.isPlaying,
      screenScale: previewScreenScale(() => playerRef),
      designer: props.designer,
    });

    // Preserve current playback position before swapping instances
    // Use controls.seek (slider value) as it's more reliable than playerUI.position
    if (controls) {
      const sliderValue = controls.seek;
      if (typeof sliderValue === 'number' && sliderValue > 0) {
        currentSeekPosition = sliderValue;
      }
    }

    const previousPlayerUI = playerUI;
    const previousControls = controls;

    controls = new PlayerUIControls(controlsRef, {
      position: {
        bottom: '0',
      },
    });

    // On first render start at 0; on subsequent renders (option edits) restore saved position
    const initialPosition = isFirstRender ? 0 : currentSeekPosition;
    isFirstRender = false;

    playerUI = new PlayerUI(playerRef, playlist, {
      controls,
      controlsMaster: true,
      initialSeekPosition: initialPosition,
    });

    shownSubscription?.unsubscribe();
    const shownPlayer = playerUI;
    shownSubscription = shownPlayer.shown$?.subscribe(() =>
      untrack(() => props.onRendered)?.(shownPlayer.ui)
    );

    // After seek completes, clean up old instances
    if (untrack(() => props.paused)) {
      playerUI.stop();
    }
    playerUI.seek(initialPosition).subscribe({
      complete: () => {
        previousPlayerUI?.destroy();
        previousControls?.destroy();
      },
      error: () => {
        previousPlayerUI?.destroy();
        previousControls?.destroy();
      },
    });
  });

  createEffect(() => {
    if (props.paused) {
      playerUI?.stop();
    }
  });

  onCleanup(() => {
    shownSubscription?.unsubscribe();

    // Remove widget config data update listener
    if (notificationChannel && integrationUpdateRef !== null) {
      notificationChannel.off(
        'widget_config_data_update',
        integrationUpdateRef
      );
    }

    if (playerUI) {
      playerUI.destroy();
    }

    if (controls) {
      controls.destroy();
    }

    if (resizeObserver) {
      resizeObserver.disconnect();
    }
  });

  // Helper to update container size from parent
  const updateContainerSize = () => {
    const parent = containerRef?.parentElement;
    if (parent) {
      const parentRect = parent.getBoundingClientRect();
      const style = getComputedStyle(parent);
      const paddingX =
        parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
      const paddingY =
        parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
      const availableWidth = parentRect.width - paddingX;
      const controlsHeight =
        parseFloat(getComputedStyle(containerRef).paddingBottom) || 0;
      const availableHeight = parentRect.height - paddingY - controlsHeight;

      if (availableWidth > 0 && availableHeight > 0) {
        setContainerSize({ width: availableWidth, height: availableHeight });
      }
    }
  };

  // Set up ResizeObserver to track parent container size
  onMount(() => {
    // Schedule for next frame to ensure DOM is ready
    requestAnimationFrame(() => {
      if (containerRef?.parentElement) {
        resizeObserver = new ResizeObserver(() => {
          updateContainerSize();
        });
        resizeObserver.observe(containerRef.parentElement);
        updateContainerSize(); // Initial measurement
      }
    });
  });

  // Calculate container style based on aspect ratio and available space
  // This is reactive to both containerSize and props.options changes
  const containerStyle = createMemo(() => {
    const size = containerSize();
    return {
      ...getWidgetViewContainerStyle(
        size,
        getWidgetViewAspectRatio(
          props.widget,
          props.options,
          props.fallbackAspectRatio
        )
      ),
      '--preview-available-width': size.width > 0 ? `${size.width}px` : '100%',
    };
  });

  return (
    <div class={styles.widgetView}>
      <div
        ref={containerRef}
        class={styles.widgetFrame}
        style={containerStyle()}
      >
        <div
          ref={playerRef}
          class={styles.widgetPlayer}
          data-preview-player=""
        ></div>
        <div
          ref={controlsRef}
          class={styles.widgetControls}
          data-preview-controls=""
        ></div>
      </div>
    </div>
  );
};

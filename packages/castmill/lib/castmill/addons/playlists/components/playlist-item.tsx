import {
  draggable,
  dropTargetForElements,
} from '@atlaskit/pragmatic-drag-and-drop/element/adapter';
import { setCustomNativeDragPreview } from '@atlaskit/pragmatic-drag-and-drop/element/set-custom-native-drag-preview';
import { pointerOutsideOfPreview } from '@atlaskit/pragmatic-drag-and-drop/element/pointer-outside-of-preview';

import { debounce } from 'lodash';

import {
  IconWrapper,
  Slider,
  formatDuration,
  getIconUrl,
  isImageIcon,
} from '@castmill/ui-common';
import { RiEditorDraggable } from 'solid-icons/ri';
import { AiOutlineEdit, AiOutlineWarning } from 'solid-icons/ai';
import {
  BsChevronDown,
  BsChevronUp,
  BsPencilSquare,
  BsTrash3,
} from 'solid-icons/bs';

import { DEFAULT_WIDGET_ICON } from '../../common/constants';
import { hasDynamicDuration } from '../utils/duration-utils';
import { isMessagesWidget } from '../utils/messages';
import {
  getTranslatedWidgetName,
  getTranslatedWidgetDescription,
} from '../../common/utils/widget-catalog-utils';
import styles from './playlist-item.module.scss';
import { countOverrides } from './text-overrides';
import {
  ItemTransition,
  ItemTransitionGroup,
  ItemTransitionValue,
} from './item-transition';

import {
  Component,
  onMount,
  createSignal,
  createEffect,
  on,
  onCleanup,
  Show,
} from 'solid-js';
import { JsonPlaylistItem } from '@castmill/player';

// get thumbnail uri from playlist item
const getThumbnailUri = (item: JsonPlaylistItem) => {
  // TODO improve typing
  const image = item.config.options.image as any;
  const video = item.config.options.video as any;

  // Return video thumbnail if available, otherwise image thumbnail
  return video?.files?.thumbnail?.uri || image?.files?.thumbnail?.uri;
};

// Regex for matching hex color values
const HEX_COLOR_REGEX = /^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$/;

// Keywords that indicate a color-related option key
const COLOR_KEYWORDS = [
  'color',
  'background',
  'bg',
  'fill',
  'stroke',
  'border',
];

/**
 * Checks if a value looks like a hex color (#RGB, #RRGGBB, or #RRGGBBAA)
 */
export const isColorValue = (value: string): boolean => {
  return HEX_COLOR_REGEX.test(value);
};

/**
 * Checks if a key name suggests it's for a color option
 */
export const isColorKey = (key: string): boolean => {
  const lowerKey = key.toLowerCase();
  return COLOR_KEYWORDS.some((keyword) => lowerKey.includes(keyword));
};

/**
 * Extracts a display-friendly name from a URL (hostname without www)
 */
export const getUrlDisplayName = (url: string): string => {
  try {
    const urlObj = new URL(url);
    return urlObj.hostname.replace(/^www\./, '');
  } catch {
    return url.length > 40 ? url.substring(0, 37) + '...' : url;
  }
};

// get subtitle from playlist item options
// This function automatically extracts a meaningful subtitle from widget options
const getWidgetSubtitle = (item: JsonPlaylistItem): string | null => {
  const options = item.config.options;
  const schema = item.widget.options_schema;
  const widgetSlug = item.widget.slug;

  if (!options || Object.keys(options).length === 0) {
    return null;
  }

  if (isMessagesWidget(item.widget)) {
    const first = Array.isArray(options.messages) && options.messages[0];
    return typeof first?.text === 'string' ? first.text.trim() : null;
  }

  // Special handling for layout-widget: show aspect ratio and zone count
  if (widgetSlug === 'layout-widget') {
    const layoutRef = options.layoutRef as any;
    if (layoutRef) {
      const parts: string[] = [];
      if (layoutRef.aspectRatio) {
        parts.push(layoutRef.aspectRatio);
      }
      if (layoutRef?.zones?.zones) {
        const zoneCount = layoutRef.zones.zones.length;
        parts.push(`${zoneCount} zone${zoneCount !== 1 ? 's' : ''}`);
      }
      return parts.length > 0 ? parts.join(' • ') : null;
    }
    return null;
  }

  // Special handling for stock-ticker: show symbols
  if (widgetSlug === 'stock-ticker' && options.symbols) {
    const symbols = options.symbols as string;
    return symbols.length > 40 ? symbols.substring(0, 37) + '...' : symbols;
  }

  // Special handling for RSS/feed widgets: show feed URL domain
  if (options.feed_url && typeof options.feed_url === 'string') {
    return getUrlDisplayName(options.feed_url);
  }

  // Priority 1: Check for media references (image, video, etc.) and use their names
  if (schema) {
    for (const [key, schemaField] of Object.entries(schema)) {
      const field = schemaField as any;
      if (field.type === 'ref' && options[key]) {
        const ref = options[key] as any;
        // Check if it's a media reference with a name
        if (ref?.name) {
          return ref.name;
        }
      }
    }
  }

  // Priority 2: Look for common field names that would make good subtitles
  const priorityFields = [
    'title',
    'name',
    'text',
    'label',
    'heading',
    'description',
    'message',
    'content',
    'url',
    'symbols',
  ];

  for (const field of priorityFields) {
    if (options[field] && typeof options[field] === 'string') {
      const value = options[field] as string;
      // Skip color values
      if (isColorValue(value)) continue;
      // For URL fields, show just the domain
      if (field === 'url') {
        return getUrlDisplayName(value);
      }
      // Truncate if too long
      return value.length > 40 ? value.substring(0, 37) + '...' : value;
    }
  }

  // Priority 3: Use the first non-color string value we find
  for (const [key, value] of Object.entries(options)) {
    // Skip color-related keys
    if (isColorKey(key)) continue;

    if (typeof value === 'string' && value.trim().length > 0) {
      const stringValue = value.trim();
      // Skip color values
      if (isColorValue(stringValue)) continue;
      return stringValue.length > 40
        ? stringValue.substring(0, 37) + '...'
        : stringValue;
    }
  }

  return null;
};

const Thumbnail: Component<{
  item: JsonPlaylistItem;
  baseUrl: string;
  locale?: string;
  /** Label of the indicator shown when the item has edited texts. */
  editedLabel: string;
}> = (props) => {
  const thumbnailUri = getThumbnailUri(props.item);
  const widgetName = getTranslatedWidgetName(props.item.widget, props.locale);
  const widgetSubtitle = () =>
    getWidgetSubtitle(props.item) ||
    getTranslatedWidgetDescription(props.item.widget, props.locale);
  const widgetIcon = props.item.widget.icon;
  const iconUrl = getIconUrl(widgetIcon, props.baseUrl);
  const integrationError = () => props.item.integration_error;

  return (
    <div class={styles.thumbnailContainer}>
      <Show
        when={thumbnailUri}
        fallback={
          <div class={styles.widgetIconContainer}>
            <Show
              when={isImageIcon(iconUrl)}
              fallback={
                <span class={styles.iconSymbol}>
                  {widgetIcon || DEFAULT_WIDGET_ICON}
                </span>
              }
            >
              <img
                draggable={false}
                src={iconUrl}
                alt={widgetName}
                class={styles.iconImage}
                onError={(e) => {
                  (e.target as HTMLImageElement).style.display = 'none';
                  const fallback = document.createTextNode(DEFAULT_WIDGET_ICON);
                  e.target.parentNode?.appendChild(fallback);
                }}
              />
            </Show>
          </div>
        }
      >
        <div class={styles.thumbnailWrapper}>
          <img
            draggable={false}
            src={thumbnailUri}
            class={styles.thumbnailImage}
          />
        </div>
      </Show>
      <div class={styles.widgetInfo}>
        <div class={styles.widgetTitle}>
          <Show when={countOverrides(props.item.config?.options) > 0}>
            <span
              class={styles.editedBadge}
              title={props.editedLabel}
              aria-label={props.editedLabel}
              role="img"
              data-testid="edited-texts-indicator"
            >
              <BsPencilSquare />
            </span>
          </Show>
          {widgetName}
        </div>
        <Show when={!integrationError() && widgetSubtitle()}>
          {(subtitle) => <div class={styles.widgetSubtitle}>{subtitle()}</div>}
        </Show>
        <Show when={integrationError()}>
          <div class={styles.integrationError} title={integrationError()}>
            <IconWrapper icon={AiOutlineWarning} />
            <span>{integrationError()}</span>
          </div>
        </Show>
      </div>
    </div>
  );
};

export const PlaylistItem: Component<{
  item: JsonPlaylistItem;
  index: number;
  baseUrl: string;
  locale?: string;
  t?: (key: string, params?: Record<string, any>) => string;
  dynamicDuration?: number;
  onEdit: () => void;
  onRemove: (item: JsonPlaylistItem) => void;
  onChangeDuration: (item: JsonPlaylistItem, duration: number) => void;
  onDragStart: () => void;
  onClick?: () => void;
  /** Touch/keyboard alternative to dragging; buttons render when provided. */
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  isFirst?: boolean;
  isLast?: boolean;
  /** 1-based position and list length shown in the reorder stepper. */
  position?: number;
  total?: number;
  /** False on touch devices: native drag conflicts with scrolling. */
  dragEnabled?: boolean;
  /** Briefly highlights the item after it has been moved. */
  highlighted?: boolean;
  animate: boolean;
  /**
   * Shows the connector above the item for the transition into it from the
   * previous item; null resets the item to the playlist default.
   */
  transition?: {
    playlistDefault: ItemTransitionValue;
    onChange: (
      item: JsonPlaylistItem,
      transition: ItemTransitionValue | null
    ) => Promise<boolean>;
    /** A choice still waiting to be saved; shown instead of the item's. */
    pending?: { value: ItemTransitionValue | null };
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    focusGroup?: () => ItemTransitionGroup;
    onFocusGroup?: (group: ItemTransitionGroup) => void;
  };
}> = (props) => {
  const t = (key: string, params?: Record<string, any>) =>
    props.t?.(key, params) || key;

  let itemRef: HTMLDivElement | undefined = undefined;
  let draggingRef: HTMLDivElement | undefined = undefined;
  let handleRef: HTMLDivElement | undefined = undefined;
  let moveUpRef!: HTMLButtonElement;
  let moveDownRef!: HTMLButtonElement;

  const dragEnabled = () => props.dragEnabled !== false;
  const hasReorderButtons = () => !!(props.onMoveUp || props.onMoveDown);

  const [isDragging, setIsDragging] = createSignal(false);
  const [animationEnabled, setAnimationEnabled] = createSignal(true);
  const [isDraggedOver, setIsDraggedOver] = createSignal(false);

  onMount(() => {
    if (itemRef) {
      const cleanupDrop = dropTargetForElements({
        element: itemRef!,
        getData: () => ({ index: props.index }),
        onDragEnter({ source }) {
          if (source.data.index !== props.index) {
            setIsDraggedOver(true);
          }
          setAnimationEnabled(true);
        },
        onDragLeave() {
          setIsDraggedOver(false);
        },
        onDrop: (args) => {
          setIsDraggedOver(false);
          setAnimationEnabled(false);
        },
      });

      onCleanup(() => {
        cleanupDrop();
      });
    }

    if (draggingRef && handleRef) {
      const cleanupDrag = draggable({
        element: draggingRef,
        dragHandle: handleRef,
        canDrag: dragEnabled,
        getInitialData: () => ({
          item: props.item,
          index: props.index,
        }),
        onDragStart: () => {
          setIsDragging(true);
          setAnimationEnabled(false);
          props.onDragStart();
        },
        onDrop: () => setIsDragging(false),
      });

      onCleanup(() => {
        cleanupDrag();
      });
    }
  });

  // Keep keyboard focus on the stepper when an edge disables the used button.
  createEffect(
    on(
      () => [props.isFirst, props.isLast],
      () => {
        const active = document.activeElement;
        if (props.isFirst && active === moveUpRef) moveDownRef?.focus();
        if (props.isLast && active === moveDownRef) moveUpRef?.focus();
      },
      { defer: true }
    )
  );

  createEffect(
    on(
      () => props.highlighted,
      (highlighted) => {
        if (highlighted) {
          (draggingRef as HTMLDivElement | undefined)?.scrollIntoView?.({
            block: 'nearest',
            behavior: 'smooth',
          });
        }
      },
      { defer: true }
    )
  );

  const handleRemove = () => {
    props.onRemove(props.item);
  };

  const handleDurationChange = debounce((value: number) => {
    props.onChangeDuration(props.item, value);
  }, 500);

  const isDynamicDuration = () => hasDynamicDuration(props.item);

  const resolvedDuration = () => {
    if (typeof props.item.duration === 'number' && props.item.duration > 0) {
      return props.item.duration;
    }

    if (
      typeof props.dynamicDuration === 'number' &&
      props.dynamicDuration > 0
    ) {
      return props.dynamicDuration;
    }

    return 0;
  };

  const readableDuration = () => {
    const duration = resolvedDuration();
    // For dynamic duration widgets, show "Auto" while waiting for actual duration
    if (duration === 0 && isDynamicDuration()) {
      return 'Auto';
    }
    return formatDuration(duration);
  };

  const wrapperClasses = () => {
    return `${styles.playlistItemWrapper} ${isDraggedOver() ? styles.draggedOver : ''}`;
  };

  return (
    <div
      ref={itemRef}
      class={wrapperClasses()}
      style={{ display: isDragging() ? 'none' : 'block' }}
    >
      <div
        class={`item-placeholder ${animationEnabled() && props.animate ? 'animate' : ''}`}
        style={{
          height: isDraggedOver() ? '6em' : props.transition ? '0.6em' : '1em',
        }}
      ></div>
      <Show when={props.transition}>
        {(transition) => (
          <ItemTransition
            t={t}
            override={
              transition().pending
                ? transition().pending!.value
                : props.item.transition
            }
            playlistDefault={transition().playlistDefault}
            isFirst={props.index === 0}
            onChange={(value) => transition().onChange(props.item, value)}
            open={transition().open}
            onOpenChange={(open) => transition().onOpenChange?.(open)}
            focusGroup={transition().focusGroup?.()}
            onFocusGroup={(group) => transition().onFocusGroup?.(group)}
          />
        )}
      </Show>
      <div
        ref={draggingRef}
        class={styles.playlistItem}
        classList={{
          [styles.highlighted]: !!props.highlighted,
          [styles.withStepper]: hasReorderButtons(),
        }}
      >
        <Show when={hasReorderButtons()}>
          <div
            class={styles.reorderStepper}
            role="group"
            aria-label={t('playlists.editor.itemPosition', {
              position: props.position ?? props.index + 1,
              total: props.total ?? '',
            })}
          >
            <button
              ref={moveUpRef}
              type="button"
              class={styles.reorderButton}
              disabled={props.isFirst}
              onClick={() => props.onMoveUp?.()}
              title={t('playlists.editor.moveUp')}
              aria-label={t('playlists.editor.moveUp')}
            >
              <IconWrapper icon={BsChevronUp} />
            </button>
            <button
              ref={moveDownRef}
              type="button"
              class={styles.reorderButton}
              disabled={props.isLast}
              onClick={() => props.onMoveDown?.()}
              title={t('playlists.editor.moveDown')}
              aria-label={t('playlists.editor.moveDown')}
            >
              <IconWrapper icon={BsChevronDown} />
            </button>
          </div>
        </Show>
        <div
          ref={handleRef}
          class={styles.playlistItemDragHandle}
          classList={{ [styles.dragDisabled]: !dragEnabled() }}
        >
          <Show when={dragEnabled() && !hasReorderButtons()}>
            <span class={styles.playlistItemGrip} aria-hidden="true">
              <IconWrapper icon={RiEditorDraggable} />
            </span>
          </Show>
          <div
            class={styles.playlistItemMain}
            onClick={(e) => {
              // Only trigger onClick if not dragging
              if (!isDragging()) {
                e.stopPropagation();
                props.onClick?.();
              }
            }}
            style={{ cursor: props.onClick ? 'pointer' : 'default' }}
          >
            <Thumbnail
              item={props.item}
              baseUrl={props.baseUrl}
              locale={props.locale}
              editedLabel={t('widgets.editableTexts.editedIndicator')}
            />
          </div>
        </div>
        <div class={styles.playlistItemControls}>
          <div class={styles.playlistItemDuration}>
            <Show
              when={!isDynamicDuration()}
              fallback={
                <div class={styles.autoDuration}>
                  <span class={styles.autoDurationLabel}>
                    {t('playlists.duration')}
                  </span>
                  <span class={styles.autoDurationValue}>
                    {readableDuration()}
                  </span>
                </div>
              }
            >
              <Slider
                name={t('playlists.duration')}
                value={props.item.duration || 10000}
                min={1000}
                max={Math.max(60000, props.item.duration || 10000)}
                step={1000}
                onSlideStop={handleDurationChange}
                formatValue={formatDuration}
              />
            </Show>
          </div>
          <div class={styles.playlistItemActions}>
            <button
              type="button"
              class={styles.playlistItemAction}
              onClick={() => props.onEdit()}
              title={t('playlists.editor.editItem')}
              aria-label={t('playlists.editor.editItem')}
            >
              <IconWrapper icon={AiOutlineEdit} />
            </button>
            <button
              type="button"
              class={`${styles.playlistItemAction} ${styles.danger}`}
              onClick={handleRemove}
              title={t('playlists.editor.removeItem')}
              aria-label={t('playlists.editor.removeItem')}
            >
              <IconWrapper icon={BsTrash3} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

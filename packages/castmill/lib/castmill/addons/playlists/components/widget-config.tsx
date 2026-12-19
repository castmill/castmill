import {
  Component,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  on,
  Show,
  untrack,
} from 'solid-js';
import { authFetch } from '../../common/services/auth-fetch';
import {
  JsonPlaylistItem,
  JsonMedia,
  FieldAttributes,
  OptionsDict,
  JsonWidgetConfig,
} from '@castmill/player';
import { BsCheckLg, BsPlusLg } from 'solid-icons/bs';
import { Button, useToast, Timestamp, SaveBar } from '@castmill/ui-common';
import { PlaylistsService } from '../services/playlists.service';
import { AddonStore } from '../../common/interfaces/addon-store';
import {
  SchemaForm,
  isSchemaFormValid,
  normalizeSchemaEntries,
  normalizeWidgetOptionsForApi,
  normalizeWidgetOptionsForIntegration,
  withoutHiddenOptions,
} from '../../common/components/schema-form';

import './widget-config.scss';
import { WidgetView } from './widget-view';
import { EditableTextStage, EditableTextLabels } from './editable-text-stage';
import {
  TextOverridesList,
  TextOverridesListLabels,
} from './text-overrides-list';
import {
  TextOverride,
  describeOverrides,
  getOverrides,
  setOverride,
  shouldShowTextOverrides,
  supportsTextOverrides,
  templateEditables,
  translateEditableLabel,
} from './text-overrides';

/**
 * WidgetConfig: a playlist item's options form (`SchemaForm`, built from the
 * widget's options_schema), its edited texts and a live preview.
 */

interface WidgetConfigProps {
  store: AddonStore;
  baseUrl: string;
  item: JsonPlaylistItem;
  organizationId: string;
  playlistId: number;
  /** Width / height of the playlist's screen, for the preview. */
  aspectRatio?: number;
  onSubmit: (value: {
    config: Partial<JsonWidgetConfig>;
    expandedOptions: OptionsDict;
  }) => Promise<void>;
  onMediaUpload?: (media: JsonMedia) => void;
  processedMedias?: () => ReadonlyMap<JsonMedia['id'], JsonMedia>;
  /** Shows a Cancel button; the parent decides whether to confirm discarding. */
  onCancel?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
}

/** Options whose value (in seconds) sets how long a playlist item plays. */
export const DURATION_OPTION_KEYS = ['duration', 'display_duration'];

/**
 * The value, in seconds, for a duration option that an item already in the
 * playlist lacks (for example one added to the widget after the item was
 * created). Saving the item recalculates its duration from this option, so it
 * starts from the item's current duration rather than the schema default.
 * New items and items with a dynamic duration (0) keep the default.
 */
export const savedDurationOption = (
  item: JsonPlaylistItem,
  key: string,
  schema: unknown
): number | undefined => {
  if (item.id === undefined || item.id === null) return undefined;
  if (!DURATION_OPTION_KEYS.includes(key)) return undefined;
  const type =
    typeof schema === 'string'
      ? schema
      : (schema as FieldAttributes | undefined)?.type;
  if (type !== 'number' && type !== 'integer') return undefined;
  if (typeof item.duration !== 'number' || !(item.duration > 0)) {
    return undefined;
  }
  // The server rejects options outside the schema's range, so a duration set
  // outside it (for example in the playlist list) takes the nearest bound.
  const { min, max } =
    typeof schema === 'object' && schema !== null
      ? (schema as FieldAttributes)
      : ({} as Partial<FieldAttributes>);
  let seconds = item.duration / 1000;
  if (typeof min === 'number' && seconds < min) seconds = min;
  if (typeof max === 'number' && seconds > max) seconds = max;
  return seconds;
};

export const resolvePlaybackLocale = (defaultLocale?: string) =>
  defaultLocale || 'en';

// The schema helpers moved to SchemaForm; re-exported for existing callers.
export * from '../../common/components/schema-form/schema-utils';

export const WidgetConfig: Component<WidgetConfigProps> = (props) => {
  const toast = useToast();
  const [widgetConfig, setWidgetConfig] = createSignal(props.item.config);
  const [isFormModified, setIsFormModified] = createSignal(false);
  // Items that are not yet in the playlist are added rather than saved.
  const isNewItem = () => props.item.id === undefined || props.item.id === null;
  createEffect(() => props.onDirtyChange?.(isFormModified()));
  const [isFormValid, setIsFormValid] = createSignal(false);
  const [errors, setErrors] = createSignal(new Map<string, string>());
  // Initialize with current playlist ID to prevent self-selection immediately
  const [excludedPlaylistIds, setExcludedPlaylistIds] = createSignal<number[]>([
    props.playlistId,
  ]);

  // Get i18n functions from store
  const t = (key: string, params?: Record<string, any>) =>
    props.store.i18n?.t(key, params) || key;
  const locale = () => props.store.i18n?.locale() || 'en';
  const displayLocale = () =>
    resolvePlaybackLocale(props.store.networkSettings?.defaultLocale);

  // Fetch ancestor playlist IDs to prevent circular references
  createEffect(async () => {
    try {
      const response = await authFetch(
        `${props.baseUrl}/dashboard/organizations/${props.organizationId}/playlists/${props.playlistId}/ancestors`
      );
      if (response.ok) {
        const data = await response.json();
        // Include the current playlist and its ancestors in the exclusion list
        setExcludedPlaylistIds([
          props.playlistId,
          ...(data.ancestor_ids || []),
        ]);
      }
    } catch (error) {
      console.error('Failed to fetch playlist ancestors:', error);
      // At minimum, exclude the current playlist itself
      setExcludedPlaylistIds([props.playlistId]);
    }
  });

  const rawOptionsSchema = props.item.widget.options_schema || {};

  const schemaEntries = normalizeSchemaEntries(rawOptionsSchema);
  const textOverridesEnabled = supportsTextOverrides(props.item.widget);
  const showTextOverrides = shouldShowTextOverrides(
    props.item.widget,
    props.item.config.options
  );

  if ((!rawOptionsSchema || schemaEntries.length === 0) && !showTextOverrides) {
    return <div>{t('common.noConfigurationAvailable')}</div>;
  }

  const copyOptions = (options: Record<string, any>) => {
    // Use a safe deep clone that handles circular references
    const seen = new WeakSet();
    const safeClone = (obj: any): any => {
      if (obj === null || typeof obj !== 'object') return obj;
      if (seen.has(obj)) return undefined; // Skip circular references
      seen.add(obj);
      if (Array.isArray(obj)) return obj.map(safeClone);
      const result: Record<string, any> = {};
      for (const key in obj) {
        if (Object.prototype.hasOwnProperty.call(obj, key)) {
          result[key] = safeClone(obj[key]);
        }
      }
      return result;
    };
    return safeClone(options);
  };

  const setDefaultOptions = (options: Record<string, any>) => {
    const entries = schemaEntries;
    for (const [key, schema] of entries) {
      if (typeof options[key] !== 'undefined') continue;
      const savedDuration = savedDurationOption(props.item, key, schema);
      if (savedDuration !== undefined) {
        options[key] = savedDuration;
      } else if (typeof (schema as FieldAttributes).default !== 'undefined') {
        options[key] = (schema as FieldAttributes).default;
      }
    }
    return options;
  };

  const originalOptions = setDefaultOptions(
    copyOptions(props.item.config.options || {})
  );

  const [widgetOptions, setWidgetOptions] =
    createSignal<OptionsDict>(originalOptions);

  createEffect(() => {
    const processedMedias = props.processedMedias?.();
    if (!processedMedias?.size) return;

    const currentOptions = untrack(widgetOptions);
    let updatedOptions: OptionsDict | undefined;
    for (const [key, value] of Object.entries(currentOptions)) {
      if (
        !value ||
        typeof value !== 'object' ||
        !('id' in value) ||
        !('mimetype' in value) ||
        !('files' in value)
      ) {
        continue;
      }

      const media = processedMedias.get((value as JsonMedia).id);
      if (!media || media === value) continue;

      if (!updatedOptions) updatedOptions = { ...currentOptions };
      updatedOptions[key] = media;
    }

    if (updatedOptions) setWidgetOptions(updatedOptions);
  });

  // Integration data shown in the live preview. Unlike the playlist item view,
  // the preview must reflect the options currently being edited (e.g. toggling
  // the temperature unit on the Weather widget) before they are saved. We fetch
  // it via the prefetch endpoint, which computes the data from the supplied
  // options rather than the previously persisted ones.
  const [previewData, setPreviewData] = createSignal<Record<
    string,
    any
  > | null>(null);
  const [previewDiscriminatorId, setPreviewDiscriminatorId] = createSignal<
    string | null
  >(null);

  let previewFetchTimer: ReturnType<typeof setTimeout> | undefined;
  // Monotonic id used to discard responses from superseded requests, so that a
  // slow request cannot overwrite the preview of a newer one.
  let previewRequestId = 0;

  const previewFetchInput = createMemo(() => {
    const currentOptions = widgetOptions();
    const options = normalizeWidgetOptionsForIntegration(
      currentOptions,
      schemaEntries,
      showTextOverrides
    );
    return JSON.stringify({
      options,
      displayLocale: displayLocale(),
      widgetId: props.item.widget?.id,
      widgetConfigId: props.item.config.id,
      baseUrl: props.baseUrl,
      organizationId: props.organizationId,
    });
  });

  createEffect(
    on(previewFetchInput, (serialized) => {
      const {
        options: fetchOptions,
        displayLocale: locale,
        widgetId,
        widgetConfigId,
        baseUrl,
        organizationId,
      } = JSON.parse(serialized);
      const options = { ...fetchOptions, display_locale: locale };
      setPreviewDiscriminatorId(null);

      if (!widgetId || !baseUrl || !organizationId) {
        return;
      }

      // Debounce to avoid hammering the integration endpoint while the user is
      // still editing (e.g. typing into text fields).
      if (previewFetchTimer) {
        clearTimeout(previewFetchTimer);
      }

      const requestId = ++previewRequestId;
      previewFetchTimer = setTimeout(async () => {
        const result = await PlaylistsService.prefetchWidgetData(
          baseUrl,
          organizationId,
          widgetId,
          options,
          // Live preview fetches are ephemeral: they must not register background
          // polling schedulers for option combinations that may never be saved.
          { preview: true, widgetConfigId }
        );

        // Ignore out-of-order responses from superseded requests.
        if (requestId !== previewRequestId) {
          return;
        }

        setPreviewDiscriminatorId(result.discriminator_id ?? null);
        setPreviewData(result && result.data ? result.data : null);
      }, 500);
    })
  );

  onCleanup(() => {
    if (previewFetchTimer) {
      clearTimeout(previewFetchTimer);
    }
    // Discard any in-flight response once the component goes away.
    previewRequestId++;
  });

  // Re-validate the form whenever the options or errors change.
  createEffect(() => {
    setIsFormValid(
      isSchemaFormValid(schemaEntries, widgetOptions(), errors(), t)
    );
  });

  // In-place text editing (see agents/systems/IN-PLACE-TEXT-EDITING.md)
  const [editingTexts, setEditingTexts] = createSignal(false);
  const [seenLabels, setSeenLabels] = createSignal(
    new Map<string, string | undefined>()
  );
  const editables = templateEditables(props.item.widget.template);
  const translateLabel = (label: string | undefined) =>
    translateEditableLabel(props.item.widget, label, locale());
  const overrides = () => getOverrides(widgetOptions());

  const updateOverrides = (next: Record<string, TextOverride>) => {
    setWidgetOptions({ ...widgetOptions(), overrides: next as any });
    setIsFormModified(true);
  };

  const changeTextOverride = (key: string, value: TextOverride | undefined) =>
    updateOverrides(setOverride(overrides(), key, value));

  const overrideEntries = () =>
    describeOverrides(overrides(), editables, seenLabels(), translateLabel);

  const editableTextLabels = (): EditableTextLabels => ({
    editAria: (label) => t('widgets.editableTexts.editAria', { label }),
    save: t('common.save'),
    cancel: t('common.cancel'),
    hide: t('widgets.editableTexts.hide'),
    reset: t('widgets.editableTexts.reset'),
    counter: (length, max) =>
      t('widgets.editableTexts.counter', { length, max }),
  });

  const textOverridesListLabels = (): TextOverridesListLabels => ({
    title: (count) => t('widgets.editableTexts.listTitle', { count }),
    hidden: t('widgets.editableTexts.hidden'),
    empty: t('widgets.editableTexts.empty'),
    reset: t('widgets.editableTexts.reset'),
    resetAll: t('widgets.editableTexts.resetAll'),
    unusedTitle: t('widgets.editableTexts.unusedTitle'),
    unusedHint: t('widgets.editableTexts.unusedHint'),
    remove: t('common.remove'),
  });

  return (
    <div class="widget-config-dialog">
      <div class="widget-config">
        <Show when={props.item.inserted_at}>
          <div class="widget-config-meta">
            <span>{t('common.addedOn')} </span>{' '}
            <Timestamp
              value={props.item.inserted_at!}
              mode="relative"
              locale={props.store.i18n?.locale?.()}
            />
            . <span>{t('common.lastUpdatedOn')} </span>
            <Timestamp
              value={props.item.updated_at!}
              mode="relative"
              locale={props.store.i18n?.locale?.()}
            />
          </div>
        </Show>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (isFormValid()) {
              const options = normalizeWidgetOptionsForApi(
                widgetOptions(),
                schemaEntries
              );
              const expandedOptions = withoutHiddenOptions(
                widgetOptions(),
                schemaEntries
              );

              try {
                await props.onSubmit({
                  config: { options },
                  expandedOptions,
                });

                // Update widgetConfig with the new options so WidgetView
                // can reactively fetch new integration data
                setWidgetConfig((prev) => ({
                  ...prev,
                  options: expandedOptions,
                }));
              } catch (err) {
                toast.error(`Error submitting form ${(err as Error).message}`);
              }

              setIsFormModified(false);
            }
          }}
        >
          <div class="form-inputs">
            <SchemaForm
              store={props.store}
              baseUrl={props.baseUrl}
              organizationId={props.organizationId}
              widget={props.item.widget}
              entries={schemaEntries}
              value={widgetOptions()}
              errors={errors()}
              onChange={(options) => {
                setWidgetOptions(options);
                setIsFormModified(true);
              }}
              onErrorsChange={setErrors}
              excludedPlaylistIds={excludedPlaylistIds()}
              processedMedias={props.processedMedias}
              onMediaUpload={props.onMediaUpload}
            />
            <Show when={showTextOverrides}>
              <TextOverridesList
                used={overrideEntries().used}
                unused={overrideEntries().unused}
                labels={textOverridesListLabels()}
                onReset={(key) => changeTextOverride(key, undefined)}
                onResetAll={() => updateOverrides({})}
              />
            </Show>
          </div>
          <SaveBar
            class="form-actions"
            dirty={!isNewItem() && isFormModified()}
            dirtyLabel={t('playlists.editor.unsavedChanges')}
          >
            <Show when={props.onCancel}>
              <Button
                label={t('common.cancel')}
                onClick={() => props.onCancel?.()}
                color="secondary"
              />
            </Show>
            <Button
              label={
                isNewItem()
                  ? t('playlists.editor.addToPlaylist')
                  : t('common.save')
              }
              type="submit"
              // Saving an unchanged item would be a no-op, so require edits.
              disabled={!isFormValid() || (!isNewItem() && !isFormModified())}
              icon={isNewItem() ? BsPlusLg : BsCheckLg}
              color="success"
            />
          </SaveBar>
        </form>
      </div>
      <section class="preview" aria-label={t('common.preview')}>
        <header class="preview-header" aria-hidden="true">
          <h3>{t('common.preview')}</h3>
        </header>
        {/* Only while the preview shows editable texts: e.g. a widget that
            rotates through listings has none to edit. */}
        <Show
          when={
            textOverridesEnabled && (seenLabels().size > 0 || editingTexts())
          }
        >
          <div class="preview-toolbar">
            <Button
              label={
                editingTexts()
                  ? t('widgets.editableTexts.doneEditing')
                  : t('widgets.editableTexts.editTexts')
              }
              color={editingTexts() ? 'success' : 'secondary'}
              aria-pressed={editingTexts()}
              onClick={() => setEditingTexts(!editingTexts())}
            />
            <Show when={editingTexts()}>
              <span>{t('widgets.editableTexts.hint')}</span>
            </Show>
          </div>
        </Show>
        <div class="preview-stage">
          <EditableTextStage
            active={editingTexts()}
            overrides={overrides()}
            labels={editableTextLabels()}
            translateLabel={translateLabel}
            onChange={changeTextOverride}
            onDiscover={setSeenLabels}
          >
            <WidgetView
              widget={props.item.widget}
              config={widgetConfig()}
              options={withoutHiddenOptions(widgetOptions(), schemaEntries)}
              previewData={previewData()}
              locale={displayLocale()}
              previewDiscriminatorId={previewDiscriminatorId()}
              onPreviewDataUpdate={setPreviewData}
              baseUrl={props.baseUrl}
              socket={props.store.socket}
              paused={editingTexts()}
              fallbackAspectRatio={props.aspectRatio}
            />
          </EditableTextStage>
        </div>
      </section>
    </div>
  );
};

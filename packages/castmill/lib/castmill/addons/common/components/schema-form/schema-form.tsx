import { Component, For, Show, createSignal } from 'solid-js';
import type {
  FieldAttributes,
  JsonMedia,
  JsonPlaylist,
  JsonWidget,
  LayoutFieldAttributes,
  LayoutOptionValue,
  LayoutRefFieldAttributes,
  LayoutRefValue,
  ListFieldAttributes,
  LocationFieldAttributes,
  LocationValue,
  OptionsDict,
  ReferenceAttributes,
} from '@castmill/player';
import {
  ChoicesField,
  ComboBox,
  ConfirmDialog,
  FormItem,
  LocationPicker,
} from '@castmill/ui-common';

import { AddonStore } from '../../interfaces/addon-store';
import {
  getTranslatedWidgetOption,
  getTranslatedWidgetOptionValue,
} from '../../utils/widget-catalog-utils';
import { LayoutEditor } from '../layout-editor';
import { LayoutRefEditor } from '../layout-ref-editor';
import { ResourcesService } from '../../../playlists/services/resources.service';
import { PlaylistsService } from '../../../playlists/services/playlists.service';
import { MediaUpload } from '../../../playlists/components/media-upload';
import {
  SchemaAttributeType,
  SchemaEntry,
  SchemaFormType,
  choiceDependencies,
  choicesErrorMessage,
  choicesFieldLabels,
  dependentChoiceFields,
  getFieldChoices,
  getMediaPlaceholderText,
  getMediaUploadLabel,
  getSchemaFormType,
  isFieldVisible,
  normalizeFormValue,
  parseCollectionFilters,
  schemaFieldError,
  validateChoicesValue,
} from './schema-utils';

import './schema-form.scss';

export interface SchemaFormProps {
  store: AddonStore;
  baseUrl: string;
  organizationId: string;
  /** The widget the options belong to: option translations and choice lists. */
  widget: JsonWidget;
  /** The options schema, normalized (`normalizeSchemaEntries`). */
  entries: SchemaEntry[];
  value: OptionsDict;
  /** Field errors by key ('' for a valid field). */
  errors: ReadonlyMap<string, string>;
  /** Called with the options after a valid edit. */
  onChange: (options: OptionsDict) => void;
  onErrorsChange: (errors: Map<string, string>) => void;
  /** Playlists that options may not reference (no circular references). */
  excludedPlaylistIds?: number[];
  /** Processed versions of medias, to select instead of the listed ones. */
  processedMedias?: () => ReadonlyMap<JsonMedia['id'], JsonMedia>;
  onMediaUpload?: (media: JsonMedia) => void;
}

/**
 * The form of a widget's options schema: one control per visible field
 * (text, number, boolean, colour, URL, enum select, media and playlist
 * references, layouts, layout references, locations and integration choices).
 * Controlled: the parent keeps the options and field errors.
 */
export const SchemaForm: Component<SchemaFormProps> = (props) => {
  const t = (key: string, params?: Record<string, any>) =>
    props.store.i18n?.t(key, params) || key;
  const locale = () => props.store.i18n?.locale() || 'en';

  const optionText = (
    optionKey: string,
    field: 'label' | 'description' | 'placeholder',
    fallback?: string
  ) =>
    getTranslatedWidgetOption(
      props.widget,
      optionKey,
      field,
      fallback,
      locale()
    );
  const optionLabel = (optionKey: string, fallback?: string): string =>
    optionText(optionKey, 'label', fallback) ?? fallback ?? optionKey;
  const optionValue = (optionKey: string, value: string) =>
    getTranslatedWidgetOptionValue(props.widget, optionKey, value, locale());

  const change = (options: OptionsDict) => props.onChange(options);
  const set = (key: string, value: any) =>
    change({ ...props.value, [key]: value });

  const validateField = (
    type: SchemaFormType,
    schema: FieldAttributes | LocationFieldAttributes,
    key: string,
    value: any
  ) => {
    const message = schemaFieldError(type, schema, value, t);
    props.onErrorsChange(new Map(props.errors).set(key, message));
    return !message;
  };

  const getValue = (key: string, schema: { default?: any }) =>
    props.value[key] ?? schema.default ?? '';

  const getReferenceValue = <T extends object>(key: string): T | undefined => {
    const value = props.value[key];
    return value && typeof value === 'object' ? (value as T) : undefined;
  };

  /** Media pickers offer an in-place upload to users who can add medias. */
  const canUploadMedias = () =>
    !!props.store.permissions?.matrix?.medias?.includes('create');

  // A change of a choice field that other choice fields depend on waits for
  // confirmation, because it clears their values.
  const [pendingChoice, setPendingChoice] = createSignal<{
    key: string;
    value: string | string[] | undefined;
    dependents: string[];
  } | null>(null);

  const applyChoice = (
    key: string,
    value: string | string[] | undefined,
    clear: string[]
  ) => {
    const next: OptionsDict = { ...props.value, [key]: value as any };
    const errorUpdates = new Map(props.errors);

    for (const fieldKey of [key, ...clear]) {
      const fieldSchema = props.entries.find(([k]) => k === fieldKey)?.[1];
      const choices = getFieldChoices(fieldSchema);
      if (!choices) continue;
      if (fieldKey !== key) {
        if (choices.multiple) {
          next[fieldKey] = [] as any;
        } else {
          delete next[fieldKey];
        }
      }
      errorUpdates.set(
        fieldKey,
        validateChoicesValue(
          choices,
          (fieldSchema as FieldAttributes).required,
          next[fieldKey],
          t
        )
      );
    }

    if (value === undefined) {
      delete next[key];
    }

    props.onErrorsChange(errorUpdates);
    change(next);
  };

  const changeChoice = (key: string, value: string | string[] | undefined) => {
    const dependents = dependentChoiceFields(props.entries, key, props.value);
    const changed =
      JSON.stringify(props.value[key] ?? null) !==
      JSON.stringify(value ?? null);

    if (dependents.length > 0 && changed) {
      setPendingChoice({ key, value, dependents });
    } else {
      applyChoice(key, value, []);
    }
  };

  const fieldLabels = (keys: string[]) =>
    keys.map((k) => optionLabel(k, k)).join(', ');

  const fieldError = (key: string) => (
    <Show when={props.errors.get(key)}>
      {(message) => <div class="error">{message()}</div>}
    </Show>
  );

  const description = (key: string, text?: string) => (
    <Show when={text}>
      <div class="description">{optionText(key, 'description', text)}</div>
    </Show>
  );

  function mediaField(
    key: string,
    collectionName: string,
    filters: Record<string, string | boolean>
  ) {
    // Bumped after an upload so the picker lists the new media.
    const [mediaListVersion, setMediaListVersion] = createSignal(0);
    const selectMedia = (media: JsonMedia) =>
      set(key, props.processedMedias?.().get(media.id) || media);

    return (
      <>
        <For each={[mediaListVersion()]}>
          {() => (
            <ComboBox<JsonMedia>
              closeLabel={t('common.close')}
              id={key}
              label={optionLabel(key, key)}
              placeholder={getMediaPlaceholderText(filters, t)}
              value={getReferenceValue<JsonMedia>(key)}
              renderItem={(item: JsonMedia) => (
                <div class="media-item">
                  <div
                    class="thumbnail"
                    style={{
                      'background-image': `url(${item.files['thumbnail']?.uri})`,
                    }}
                  ></div>
                  <div>{item.name}</div>
                </div>
              )}
              fetchItems={(page: number, pageSize: number, search: string) =>
                ResourcesService.fetch<JsonMedia>(
                  props.baseUrl,
                  props.organizationId,
                  collectionName,
                  {
                    page,
                    page_size: pageSize,
                    search,
                    filters:
                      Object.keys(filters).length > 0 ? filters : undefined,
                  }
                )
              }
              onSelect={selectMedia}
            />
          )}
        </For>
        <Show when={canUploadMedias()}>
          <MediaUpload
            store={props.store}
            baseUrl={props.baseUrl}
            organizationId={props.organizationId}
            mediaType={
              typeof filters['type'] === 'string' ? filters['type'] : undefined
            }
            label={getMediaUploadLabel(filters, t)}
            onUpload={(media) => {
              selectMedia(media);
              setMediaListVersion((version) => version + 1);
              props.onMediaUpload?.(media);
            }}
          />
        </Show>
        {fieldError(key)}
      </>
    );
  }

  function playlistField(key: string, collectionName: string) {
    return (
      <>
        <ComboBox<JsonPlaylist>
          closeLabel={t('common.close')}
          id={key}
          label={optionLabel(key, key)}
          placeholder={t('common.selectPlaylist')}
          value={getReferenceValue<JsonPlaylist>(key)}
          renderItem={(item: JsonPlaylist) => (
            <div class="playlist-item">
              <div>{item.name}</div>
            </div>
          )}
          fetchItems={(page: number, pageSize: number, search: string) => {
            // Leave out playlists that would cause circular references.
            const excluded = props.excludedPlaylistIds || [];
            const filterParams: Record<string, string | boolean> = {};
            if (excluded.length > 0) {
              filterParams.exclude_ids = excluded.join(',');
            }
            return ResourcesService.fetch<JsonPlaylist>(
              props.baseUrl,
              props.organizationId,
              collectionName,
              {
                page,
                page_size: pageSize,
                search,
                filters:
                  Object.keys(filterParams).length > 0
                    ? filterParams
                    : undefined,
              }
            );
          }}
          onSelect={async (playlist: JsonPlaylist) => {
            // The list endpoint returns playlists without items: fetch the
            // full playlist so the preview can render it.
            try {
              set(
                key,
                await PlaylistsService.getPlaylist(
                  props.baseUrl,
                  props.organizationId,
                  playlist.id
                )
              );
            } catch (error) {
              console.warn(
                'Failed to fetch full playlist, using basic data:',
                error
              );
              set(key, playlist);
            }
          }}
        />
        {fieldError(key)}
      </>
    );
  }

  function field(key: string, schema: SchemaAttributeType) {
    const type = getSchemaFormType(schema);
    switch (type) {
      case 'text':
      case 'number':
      case 'boolean':
      case 'color':
      case 'url': {
        const fieldSchema = schema as FieldAttributes & {
          title?: string;
          placeholder?: string;
        };
        // The initial value: the input keeps what is typed.
        const formValue = normalizeFormValue(getValue(key, fieldSchema));
        return (
          <FormItem
            label={optionLabel(key, fieldSchema.title || key)}
            id={key}
            type={type}
            value={formValue}
            placeholder={optionText(
              key,
              'placeholder',
              fieldSchema.placeholder
            )}
            description={optionText(
              key,
              'description',
              fieldSchema.description
            )}
            onInput={(value: string | number | boolean) => {
              if (validateField(type, fieldSchema, key, value)) set(key, value);
            }}
          >
            {fieldError(key)}
          </FormItem>
        );
      }
      case 'select': {
        const enumSchema = schema as {
          enum?: string[];
          default?: string;
          description?: string;
        };
        const currentValue = getValue(key, enumSchema) as string;
        return (
          <div class="form-item-wrapper">
            <div class="form-item1">
              <label for={key}>{optionLabel(key, key)}</label>
              <select
                id={key}
                value={currentValue}
                onChange={(e) => set(key, e.currentTarget.value)}
                class="styled-select"
              >
                {(enumSchema.enum || []).map((option) => (
                  <option value={option} selected={option === currentValue}>
                    {optionValue(key, option)}
                  </option>
                ))}
              </select>
              {fieldError(key)}
            </div>
            {description(key, enumSchema.description)}
          </div>
        );
      }
      case 'ref': {
        const { collectionName, filters } = parseCollectionFilters(
          (schema as ReferenceAttributes).collection
        );
        switch (collectionName) {
          case 'medias':
            return mediaField(key, collectionName, filters);
          case 'playlists':
            return playlistField(key, collectionName);
          default:
            throw new Error(
              t('errors.unknownResourceType', { resourceType: collectionName })
            );
        }
      }
      case 'layout': {
        const layoutSchema = schema as LayoutFieldAttributes;
        const defaultLayout: LayoutOptionValue = layoutSchema.default || {
          aspectRatio: '16:9',
          zones: [],
        };
        return (
          <div class="form-item-wrapper">
            <label>{optionLabel(key, key)}</label>
            {description(key, layoutSchema.description)}
            <LayoutEditor
              value={(props.value[key] as LayoutOptionValue) || defaultLayout}
              schema={layoutSchema}
              onChange={(value: LayoutOptionValue) => set(key, value)}
              organizationId={props.organizationId}
              baseUrl={props.baseUrl}
              t={t}
            />
          </div>
        );
      }
      case 'layout-ref': {
        const layoutRefSchema = schema as LayoutRefFieldAttributes;
        return (
          <div class="form-item-wrapper">
            {description(key, layoutRefSchema.description)}
            <LayoutRefEditor
              value={(props.value[key] as LayoutRefValue) || null}
              onChange={(value: LayoutRefValue | null) => {
                const next = { ...props.value };
                if (value === null) {
                  delete next[key];
                } else {
                  next[key] = value;
                }
                change(next);
              }}
              organizationId={props.organizationId}
              baseUrl={props.baseUrl}
              t={t}
              excludedPlaylistIds={props.excludedPlaylistIds || []}
            />
          </div>
        );
      }
      case 'location': {
        const locationSchema = schema as LocationFieldAttributes;
        return (
          <div class="form-item-wrapper">
            {description(key, locationSchema.description)}
            <LocationPicker
              value={
                (props.value[key] as LocationValue) ||
                locationSchema.default ||
                null
              }
              onChange={(value: LocationValue) => {
                validateField('location', locationSchema, key, value);
                set(key, value);
              }}
              defaultZoom={locationSchema.defaultZoom}
              placeholder={t('common.searchLocation')}
              searchLabel={optionLabel(key, key)}
              coordinatesLabel={t('common.coordinates')}
              addressLabel={t('common.address')}
              noAddressText={t('common.noAddressAvailable')}
              editLabel={t('common.edit')}
              saveLabel={t('common.save')}
              cancelLabel={t('common.cancel')}
              closeLabel={t('common.close')}
            />
            {fieldError(key)}
          </div>
        );
      }
      case 'choices': {
        const choicesSchema = schema as (
          | FieldAttributes
          | ListFieldAttributes
        ) & {
          title?: string;
          placeholder?: string;
        };
        const choices = getFieldChoices(schema)!;
        const dependencies = () =>
          choiceDependencies(choices, props.value as Record<string, unknown>);

        return (
          <div class="form-item-wrapper">
            <ChoicesField
              id={key}
              label={optionLabel(key, choicesSchema.title || key)}
              description={optionText(
                key,
                'description',
                choicesSchema.description
              )}
              value={props.value[key] as string | string[] | undefined}
              multiple={!!choices.multiple}
              ordered={!!choices.ordered}
              min={choices.min}
              max={choices.max}
              display={choices.display}
              search={!!choices.search}
              required={!!choicesSchema.required}
              disabled={dependencies().missing.length > 0}
              disabledHint={t('widgets.choices.dependencyRequired', {
                fields: fieldLabels(dependencies().missing),
              })}
              emptyHint={optionText(
                key,
                'placeholder',
                choicesSchema.placeholder
              )}
              reloadKey={JSON.stringify(dependencies().values)}
              labels={choicesFieldLabels(t)}
              loadChoices={(request) =>
                PlaylistsService.listWidgetChoices(
                  props.baseUrl,
                  props.organizationId,
                  props.widget.id!,
                  key,
                  { ...request, options: dependencies().values }
                )
              }
              errorMessage={(error) => choicesErrorMessage(error, t)}
              onChange={(value) => changeChoice(key, value)}
            />
            {fieldError(key)}
          </div>
        );
      }
      case 'map':
        return <div>Map type not implemented yet</div>;
      default: {
        // A required option this form can't edit, with no value to fall back
        // to, would keep a submit button disabled with no explanation: fail,
        // so the caller shows its recovery message.
        const fieldSchema = schema as FieldAttributes;
        if (
          fieldSchema?.required &&
          typeof fieldSchema.default === 'undefined' &&
          typeof props.value[key] === 'undefined'
        ) {
          throw new Error(
            `Widget option "${key}" is required but has an unsupported type: ${type}`
          );
        }
        // Optional ones are skipped, so they don't break the whole form.
        console.warn(`Widget option "${key}" has an unsupported type`, type);
        return null;
      }
    }
  }

  return (
    <div class="schema-form">
      <For each={props.entries}>
        {([key, schema]) => (
          // A callback child renders untracked, so edits don't remount it.
          <Show when={isFieldVisible(schema, props.entries, props.value)}>
            {(_visible) => field(key, schema)}
          </Show>
        )}
      </For>
      <ConfirmDialog
        show={!!pendingChoice()}
        title={t('widgets.choices.confirmClearTitle')}
        message={t('widgets.choices.confirmClearMessage', {
          field: fieldLabels(pendingChoice() ? [pendingChoice()!.key] : []),
          fields: fieldLabels(pendingChoice()?.dependents || []),
        })}
        confirmLabel={t('common.clear')}
        cancelLabel={t('common.cancel')}
        onConfirm={() => {
          const pending = pendingChoice();
          setPendingChoice(null);
          if (pending) {
            applyChoice(pending.key, pending.value, pending.dependents);
          }
        }}
        onClose={() => setPendingChoice(null)}
      />
    </div>
  );
};

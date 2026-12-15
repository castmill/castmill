/**
 * Pure helpers for widget options schemas: normalizing schemas, visibility,
 * choices, validation and value normalization. Used by `SchemaForm` and the
 * playlist item's `WidgetConfig`.
 */
import type {
  FieldAttributes,
  SimpleType,
  ReferenceAttributes,
  ComplexFieldAttributes,
  OptionsDict,
  LayoutFieldAttributes,
  LayoutRefFieldAttributes,
  LayoutRefValue,
  LocationValue,
  LocationFieldAttributes,
  ChoicesAttributes,
  ListFieldAttributes,
} from '@castmill/player';
import type { ChoicesFieldLabels } from '@castmill/ui-common';
import { WidgetChoicesError } from '../../../playlists/services/playlists.service';

type Translate = (key: string, params?: Record<string, any>) => string;

/** How a schema field is edited. */
export type SchemaFormType =
  | 'text'
  | 'number'
  | 'boolean'
  | 'ref'
  | 'color'
  | 'url'
  | 'select'
  | 'layout'
  | 'layout-ref'
  | 'location'
  | 'map'
  | 'list'
  | 'choices';

export type SchemaAttributeType =
  | SimpleType
  | FieldAttributes
  | ComplexFieldAttributes
  | ReferenceAttributes
  | LayoutFieldAttributes
  | LayoutRefFieldAttributes
  | LocationFieldAttributes
  | ListFieldAttributes;

/**
 * A JSON Schema object (`{"type": "object", "properties": {...}}`), as some
 * widgets declare their options, in Castmill's flat schema: its properties,
 * with `required` and `minimum`/`maximum` moved onto each field.
 */
const flattenJsonSchema = (schema: {
  properties: Record<string, any>;
  required?: unknown;
}): Record<string, SchemaAttributeType> => {
  const required = Array.isArray(schema.required) ? schema.required : [];
  return Object.fromEntries(
    Object.entries(schema.properties).map(([key, field]) => {
      if (!field || typeof field !== 'object') return [key, field];
      const { minimum, maximum, ...rest } = field;
      return [
        key,
        {
          ...rest,
          ...(minimum !== undefined && rest.min === undefined
            ? { min: minimum }
            : {}),
          ...(maximum !== undefined && rest.max === undefined
            ? { max: maximum }
            : {}),
          ...(required.includes(key) ? { required: true } : {}),
        },
      ];
    })
  );
};

const isJsonSchemaObject = (
  schema: unknown
): schema is { properties: Record<string, any>; required?: unknown } =>
  !!schema &&
  typeof schema === 'object' &&
  !Array.isArray(schema) &&
  (schema as any).type === 'object' &&
  !!(schema as any).properties &&
  typeof (schema as any).properties === 'object';

/** A field definition: a type name, or an object with a type. */
const isFieldDefinition = (value: unknown): boolean =>
  typeof value === 'string' ||
  (!!value &&
    typeof value === 'object' &&
    typeof (value as any).type === 'string');

export const normalizeSchemaEntries = (
  rawOptionsSchema: unknown
): [string, SchemaAttributeType][] => {
  let entries: [string, SchemaAttributeType][];

  if (Array.isArray(rawOptionsSchema)) {
    entries = rawOptionsSchema.map(
      (item: any) => [item.key, item] as [string, SchemaAttributeType]
    );
  } else {
    const schema = isJsonSchemaObject(rawOptionsSchema)
      ? flattenJsonSchema(rawOptionsSchema)
      : rawOptionsSchema;
    entries = Object.entries(
      (schema || {}) as Record<string, SchemaAttributeType>
    ) as [string, SchemaAttributeType][];
  }

  // Entries that aren't field definitions can't be rendered (or saved).
  entries = entries.filter(
    ([key, value]) => typeof key === 'string' && isFieldDefinition(value)
  );

  return entries.sort((a, b) => {
    const orderA = (a[1] as FieldAttributes).order ?? Infinity;
    const orderB = (b[1] as FieldAttributes).order ?? Infinity;
    return orderA - orderB;
  });
};

export const isLayoutRefValid = (
  value: LayoutRefValue | null | undefined
): boolean => {
  if (!value) return false;
  if (!value.layoutId) return false;
  if (!value.zones?.zones || value.zones.zones.length === 0) return false;

  const zonePlaylistMap = value.zonePlaylistMap || {};
  for (const zone of value.zones.zones) {
    const assignment = zonePlaylistMap[zone.id];
    if (!assignment || !assignment.playlistId) {
      return false;
    }
  }
  return true;
};

export const isLocationValueValid = (
  value: LocationValue | null | undefined
): boolean => {
  if (!value) return false;
  if (typeof value.lat !== 'number' || Number.isNaN(value.lat)) return false;
  if (typeof value.lng !== 'number' || Number.isNaN(value.lng)) return false;
  if (value.lat < -90 || value.lat > 90) return false;
  if (value.lng < -180 || value.lng > 180) return false;
  return true;
};

export const normalizeFormValue = (
  value: unknown
): string | number | boolean => {
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }

  return '';
};

export const normalizeWidgetOptionsForApi = (
  options: OptionsDict,
  schemaEntries: [string, SchemaAttributeType][]
): Record<string, any> => {
  const normalized = normalizeSchemaOptions(options, schemaEntries);
  // Edited texts are stored in the reserved `overrides` option, which is not
  // part of the options schema.
  if (
    options.overrides !== undefined &&
    !schemaEntries.some(([key]) => key === 'overrides')
  ) {
    normalized.overrides = options.overrides;
  }
  return normalized;
};

export const normalizeWidgetOptionsForIntegration = (
  options: OptionsDict,
  schemaEntries: [string, SchemaAttributeType][],
  textOverridesReserved: boolean
): Record<string, any> => {
  const normalized = normalizeWidgetOptionsForApi(options, schemaEntries);
  if (textOverridesReserved) delete normalized.overrides;
  return normalized;
};

/**
 * True when a field is shown for the current options: it has no
 * `visible_when`, or every referenced field's value (or its default) is one of
 * the listed values. Hidden fields are not required and not saved.
 */
export const isFieldVisible = (
  schema: SchemaAttributeType | undefined,
  schemaEntries: [string, SchemaAttributeType][],
  options: Record<string, unknown>
): boolean => {
  const conditions =
    schema && typeof schema === 'object' ? schema.visible_when : undefined;
  if (!conditions) return true;
  return Object.entries(conditions).every(([key, values]) => {
    let value = options[key];
    if (value === undefined || value === null) {
      const target = schemaEntries.find(([field]) => field === key)?.[1];
      value =
        target && typeof target === 'object'
          ? (target as { default?: unknown }).default
          : undefined;
    }
    return (
      Array.isArray(values) && (values as unknown[]).some((v) => v === value)
    );
  });
};

/** The options without the values of hidden fields. */
export const withoutHiddenOptions = (
  options: OptionsDict,
  schemaEntries: [string, SchemaAttributeType][]
): OptionsDict => {
  const visible = { ...options };
  for (const [key, schema] of schemaEntries) {
    if (!isFieldVisible(schema, schemaEntries, options)) delete visible[key];
  }
  return visible;
};

const normalizeSchemaOptions = (
  options: OptionsDict,
  schemaEntries: [string, SchemaAttributeType][]
): Record<string, any> =>
  schemaEntries.reduce(
    (normalizedOptions, [key, schema]) => {
      if (!isFieldVisible(schema, schemaEntries, options)) {
        return normalizedOptions;
      }
      const value = options[key];
      const type =
        typeof schema === 'string'
          ? schema
          : 'enum' in schema
            ? 'select'
            : schema.type;

      if (type === 'ref') {
        normalizedOptions[key] =
          value && typeof value === 'object'
            ? (value as { id?: unknown }).id
            : value;
        return normalizedOptions;
      }

      if (type === 'layout-ref' && value && typeof value === 'object') {
        const layoutRef = value as LayoutRefValue;
        normalizedOptions[key] = {
          ...layoutRef,
          zonePlaylistMap: Object.fromEntries(
            // Older saves may store raw IDs or string IDs instead of objects.
            Object.entries(
              (layoutRef.zonePlaylistMap || {}) as Record<string, unknown>
            ).map(([zoneId, assignment]) => [
              zoneId,
              {
                playlistId:
                  typeof assignment === 'number'
                    ? assignment
                    : typeof assignment === 'string' &&
                        /^-?\d+$/.test(assignment.trim())
                      ? Number.parseInt(assignment, 10)
                      : typeof assignment === 'object' &&
                          assignment !== null &&
                          'playlistId' in assignment &&
                          typeof assignment.playlistId === 'number'
                        ? assignment.playlistId
                        : typeof assignment === 'object' &&
                            assignment !== null &&
                            'playlistId' in assignment &&
                            typeof assignment.playlistId === 'string' &&
                            /^-?\d+$/.test(assignment.playlistId.trim())
                          ? Number.parseInt(assignment.playlistId, 10)
                          : undefined,
              },
            ])
          ),
        };
        return normalizedOptions;
      }

      normalizedOptions[key] = value;
      return normalizedOptions;
    },
    {} as Record<string, any>
  );

/**
 * Returns the `choices` attribute of a schema field, if it takes its values
 * from an integration-provided list.
 */
export const getFieldChoices = (
  schema: unknown
): ChoicesAttributes | undefined => {
  const choices =
    schema && typeof schema === 'object'
      ? (schema as { choices?: ChoicesAttributes }).choices
      : undefined;
  return choices && typeof choices.list === 'string' ? choices : undefined;
};

const isEmptyOption = (value: unknown) =>
  value === undefined ||
  value === null ||
  value === '' ||
  (Array.isArray(value) && value.length === 0);

/**
 * Splits a choice field's dependencies into the values to send to the
 * provider and the dependencies that are still missing.
 */
export const choiceDependencies = (
  choices: ChoicesAttributes,
  options: Record<string, unknown>
): { values: Record<string, unknown>; missing: string[] } => {
  const values: Record<string, unknown> = {};
  const missing: string[] = [];
  for (const key of choices.depends_on || []) {
    if (isEmptyOption(options[key])) {
      missing.push(key);
    } else {
      values[key] = options[key];
    }
  }
  return { values, missing };
};

/**
 * Keys of choice fields that depend directly or transitively on `key` and have a value.
 */
export const dependentChoiceFields = (
  entries: [string, SchemaAttributeType][],
  key: string,
  options: Record<string, unknown>
): string[] => {
  const dependents = new Map<string, string[]>();
  for (const [fieldKey, schema] of entries) {
    for (const dependency of getFieldChoices(schema)?.depends_on || []) {
      const fields = dependents.get(dependency) || [];
      fields.push(fieldKey);
      dependents.set(dependency, fields);
    }
  }

  const pending = [key];
  const visited = new Set([key]);
  const selected = new Set<string>();

  for (let cursor = 0; cursor < pending.length; cursor++) {
    const dependency = pending[cursor];
    for (const fieldKey of dependents.get(dependency) || []) {
      if (visited.has(fieldKey)) continue;
      visited.add(fieldKey);
      pending.push(fieldKey);
      if (!isEmptyOption(options[fieldKey])) selected.add(fieldKey);
    }
  }

  return entries
    .map(([fieldKey]) => fieldKey)
    .filter((fieldKey) => selected.has(fieldKey));
};

/**
 * Validates a choice field value. Returns an error message, or '' when valid.
 */
export const validateChoicesValue = (
  choices: ChoicesAttributes,
  required: boolean | undefined,
  value: unknown,
  t: (key: string, params?: Record<string, any>) => string
): string => {
  const values = Array.isArray(value)
    ? value
    : isEmptyOption(value)
      ? []
      : [value];

  if (required && values.length === 0) {
    return t('validation.fieldRequired');
  }
  if (choices.multiple && typeof choices.min === 'number') {
    if (values.length < choices.min) {
      return t('widgets.choices.minSelection', { min: choices.min });
    }
  }
  if (choices.multiple && typeof choices.max === 'number') {
    if (values.length > choices.max) {
      return t('widgets.choices.maxSelection', { max: choices.max });
    }
  }
  return '';
};

const CHOICES_ERROR_KEYS: Record<string, string> = {
  widget_not_found: 'widgetNotFound',
  not_a_choice_field: 'notAChoiceField',
  missing_dependency: 'missingDependency',
  missing_credentials: 'missingCredentials',
  rate_limited: 'rateLimited',
  provider_error: 'providerError',
  network_error: 'networkError',
};

/**
 * Localized message for an error from the widget choices endpoint.
 */
export const choicesErrorMessage = (
  error: unknown,
  t: (key: string, params?: Record<string, any>) => string
): string => {
  const code = error instanceof WidgetChoicesError ? error.code : '';
  return t(`widgets.choices.errors.${CHOICES_ERROR_KEYS[code] || 'unknown'}`);
};

/**
 * Labels for the ChoicesField component.
 */
export const choicesFieldLabels = (
  t: (key: string, params?: Record<string, any>) => string
): ChoicesFieldLabels => ({
  choose: t('widgets.choices.choose'),
  change: t('common.change'),
  add: t('common.add'),
  clear: t('common.clear'),
  remove: t('common.remove'),
  moveBefore: t('widgets.choices.moveBefore'),
  moveAfter: t('widgets.choices.moveAfter'),
  search: t('widgets.choices.search'),
  loadMore: t('widgets.choices.loadMore'),
  retry: t('widgets.choices.retry'),
  noResults: t('widgets.choices.noResults'),
  noSelection: t('widgets.choices.noSelection'),
  unavailable: t('widgets.choices.unavailable'),
  selectAll: t('widgets.choices.selectAll'),
  selectNone: t('widgets.choices.selectNone'),
  selected: (count, max) =>
    typeof max === 'number'
      ? t('widgets.choices.selectedCountMax', { count, max })
      : t('widgets.choices.selectedCount', { count }),
  done: t('widgets.choices.done'),
  cancel: t('common.cancel'),
  play: t('widgets.choices.play'),
  stop: t('widgets.choices.stop'),
  enlarge: t('widgets.choices.enlarge'),
  close: t('common.close'),
  dialogDescription: t('widgets.choices.dialogDescription'),
});

export function isValidURL(url: string): boolean {
  if (!url || url.trim() === '') {
    return true;
  }

  if (!/^(https?|ftp):\/\//i.test(url)) {
    return false;
  }

  try {
    const urlObj = new URL(url);
    const hostname = urlObj.hostname;
    if (!hostname || hostname.length === 0) {
      return false;
    }

    const isLocalhost = hostname === 'localhost';
    const isIPAddress = /^(\d{1,3}\.){3}\d{1,3}$/.test(hostname);
    const hasTLD = /\.[a-z]{2,}$/i.test(hostname);

    return isLocalhost || isIPAddress || hasTLD;
  } catch {
    return false;
  }
}

export const parseCollectionFilters = (
  collection: string
): { collectionName: string; filters: Record<string, string | boolean> } => {
  const collectionParts = collection.split('|');
  const collectionName = collectionParts[0];

  const filters: Record<string, string | boolean> = {};
  if (collectionParts.length > 1) {
    collectionParts.slice(1).forEach((part) => {
      const [filterKey, filterValue] = part.split(':');
      if (filterKey && filterValue) {
        filters[filterKey] = filterValue;
      }
    });
  }

  return { collectionName, filters };
};

export const getMediaPlaceholderText = (
  filters: Record<string, string | boolean>,
  t: (key: string) => string
): string =>
  filters['type'] === 'image'
    ? t('common.selectImage')
    : filters['type'] === 'video'
      ? t('common.selectVideo')
      : t('common.selectMedia');

export const getMediaUploadLabel = (
  filters: Record<string, string | boolean>,
  t: (key: string) => string
): string =>
  filters['type'] === 'image'
    ? t('playlists.mediaUpload.uploadImage')
    : filters['type'] === 'video'
      ? t('playlists.mediaUpload.uploadVideo')
      : t('playlists.mediaUpload.uploadMedia');

/** A normalized options schema entry: `[key, field]`. */
export type SchemaEntry = [string, SchemaAttributeType];

/** The form control for a schema field. */
export const getSchemaFormType = (schema: unknown): SchemaFormType => {
  if (getFieldChoices(schema)) {
    return 'choices';
  }
  // An object schema with enum renders as a select.
  if (schema && typeof schema === 'object' && (schema as any).enum) {
    return 'select';
  }
  const schemaType = (schema as any)?.type || schema;
  switch (schemaType) {
    case 'string':
      return 'text';
    case 'integer':
      return 'number';
    default:
      return schemaType;
  }
};

/**
 * The error of a field value edited in the form, or '' when it is valid.
 */
export const schemaFieldError = (
  type: SchemaFormType,
  schema: FieldAttributes | SimpleType | LocationFieldAttributes,
  value: any,
  t: Translate
): string => {
  let errorMessage = '';
  const fieldAttrs = schema as FieldAttributes;

  if (fieldAttrs.required && !value) {
    errorMessage = 'This field is required';
  }

  switch (type) {
    case 'text':
    case 'boolean':
    case 'color':
    case 'ref':
    case 'map':
    case 'list':
    case 'choices':
      break;
    case 'number':
      if (isNaN(value)) {
        errorMessage = 'This field must be a number';
      } else if (fieldAttrs.min && value < fieldAttrs.min) {
        errorMessage = `This field must be greater than ${fieldAttrs.min}`;
      } else if (fieldAttrs.max && value > fieldAttrs.max) {
        errorMessage = `This field must be less than ${fieldAttrs.max}`;
      }
      break;
    case 'url':
      if (!isValidURL(value)) {
        errorMessage = 'This field must be a valid URL';
      }
      break;
    case 'location':
      if (!isLocationValueValid(value as LocationValue | null | undefined)) {
        errorMessage = t('validation.invalidCoordinates');
      }
      break;
    default:
      errorMessage = `Unknown type: ${type}`;
  }

  return errorMessage;
};

/**
 * Whether the visible fields' values are complete and valid: required values
 * present, layout references and locations complete, choices within their
 * limits, and no field error.
 */
export const isSchemaFormValid = (
  entries: SchemaEntry[],
  options: OptionsDict,
  errors: ReadonlyMap<string, string>,
  t: Translate
): boolean => {
  for (const [key, schema] of entries) {
    if (!isFieldVisible(schema, entries, options)) continue;

    const fieldType = getSchemaFormType(schema);
    if (fieldType === 'layout-ref') {
      if (
        !isLayoutRefValid(options[key] as LayoutRefValue | null | undefined)
      ) {
        return false;
      }
    }

    if (fieldType === 'location') {
      if (
        !isLocationValueValid(options[key] as LocationValue | null | undefined)
      ) {
        return false;
      }
    }

    if (fieldType === 'choices') {
      const message = validateChoicesValue(
        getFieldChoices(schema)!,
        (schema as FieldAttributes).required,
        options[key],
        t
      );
      if (message) {
        return false;
      }
      continue;
    }

    if (
      (schema as FieldAttributes).required &&
      typeof (schema as FieldAttributes).default === 'undefined' &&
      typeof options[key] === 'undefined'
    ) {
      return false;
    }

    if (errors.get(key)) {
      return false;
    }
  }

  return true;
};

import type { JsonWidget } from '@castmill/player';
import { getDefaultDataFromSchema } from '../../../../playlists/utils/schema-utils';
import { activeFixture } from './bindings';
import type { AssetManifest, Draft, Fixture } from './types';

/** Shapes the designer previews (aspect ratios). */
export const SHAPES = ['16:9', '9:16', '1:1', '21:9'] as const;

const ASSET_REF = /\{\{asset:([\w-]+)\.([\w.-]+)\}\}/g;

/** Replaces `{{asset:category.name}}` placeholders with the manifest's URLs. */
export function resolveAssetRefs<T>(
  value: T,
  assets: AssetManifest | undefined
): T {
  if (!assets) return value;
  if (typeof value === 'string') {
    return value.replace(ASSET_REF, (whole, category, name) => {
      const entry = assets[category] && assets[category][name];
      return entry && entry.url ? entry.url : whole;
    }) as unknown as T;
  }
  if (Array.isArray(value))
    return value.map((item) => resolveAssetRefs(item, assets)) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value))
      out[key] = resolveAssetRefs((value as any)[key], assets);
    return out as T;
  }
  return value;
}

/** Schema defaults of a schema's fields. */
function schemaDefaults(
  schema: Record<string, any> | undefined
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(schema || {})) {
    const field = schema![key];
    if (field && typeof field === 'object' && 'default' in field)
      out[key] = field.default;
  }
  return out;
}

/**
 * The widget a designer preview renders: the draft's template (with `$id`s,
 * for the player's `designer` global) and sections, asset placeholders
 * resolved, at the previewed shape.
 */
export function previewWidget(
  draft: Draft,
  base: { id: number; name: string; slug?: string },
  shape: string
): JsonWidget {
  const assets = draft.assets;
  return {
    id: base.id,
    name: base.name,
    slug: base.slug,
    template: resolveAssetRefs(draft.template, assets),
    options_schema: draft.options_schema,
    data_schema: draft.data_schema,
    translations: draft.translations,
    fonts: resolveAssetRefs(draft.fonts, assets),
    aspect_ratio: shape,
  } as unknown as JsonWidget;
}

/** Options for a preview: schema defaults under the fixture's options. */
export function previewOptions(
  draft: Draft,
  fixture: Fixture | undefined = activeFixture(draft)
) {
  return resolveAssetRefs(
    {
      ...schemaDefaults(draft.options_schema),
      ...fixture?.options,
    },
    draft.assets
  );
}

/** Data for a preview: data schema defaults under the fixture's data. */
export function previewData(
  draft: Draft,
  fixture: Fixture | undefined = activeFixture(draft)
) {
  return resolveAssetRefs(
    {
      ...getDefaultDataFromSchema(draft.data_schema),
      ...fixture?.data,
    },
    draft.assets
  );
}

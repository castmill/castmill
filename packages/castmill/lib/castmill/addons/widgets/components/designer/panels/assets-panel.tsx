import { Component, For, Show, createSignal } from 'solid-js';
import { Button, IconButton } from '@castmill/ui-common';
import { BsClipboard, BsTrash, BsUpload } from 'solid-icons/bs';

import { AuthoringError } from '../services/authoring.service';
import { SelectField } from '../inspector/fields';
import type { PanelProps } from './panel-props';

const CATEGORIES = ['images', 'icons', 'fonts', 'styles'] as const;
const ACCEPT: Record<string, string> = {
  images: 'image/png,image/jpeg,image/gif,image/webp,image/svg+xml',
  icons: 'image/png,image/svg+xml',
  fonts: '.woff,.woff2,.ttf,.otf',
  styles: '.css',
};

/** The draft's uploaded files, referenced from the template as `{{asset:category.name}}`. */
export const AssetsPanel: Component<PanelProps> = (props) => {
  const t = props.t;
  const [category, setCategory] = createSignal<string>('images');
  const [busy, setBusy] = createSignal(false);
  let input!: HTMLInputElement;

  const entries = () =>
    CATEGORIES.flatMap((cat) =>
      Object.keys((props.draft.assets || {})[cat] || {}).map((name) => ({
        category: cat,
        name,
        entry: props.draft.assets[cat][name],
      }))
    );

  const errorMessage = (error: unknown) =>
    error instanceof AuthoringError &&
    [
      'invalid_asset',
      'quota_exceeded',
      'network_storage_exceeded',
      'asset_in_use',
    ].indexOf(error.code) >= 0
      ? t(`widgets.designer.assets.errors.${error.code}`, {
          message: error.message,
        })
      : t('widgets.designer.assets.errors.failed');

  const upload = async (file: File) => {
    setBusy(true);
    try {
      const result = await props.api.uploadAsset(
        props.widget.id,
        category(),
        file
      );
      props.wrote(result);
      props.notify(
        'success',
        t('widgets.designer.assets.uploaded', {
          reference: result.reference || '',
        })
      );
    } catch (error) {
      props.notify('error', errorMessage(error));
    } finally {
      setBusy(false);
      input.value = '';
    }
  };

  const remove = async (cat: string, name: string) => {
    try {
      props.wrote(await props.api.deleteAsset(props.widget.id, cat, name));
    } catch (error) {
      props.notify('error', errorMessage(error));
    }
  };

  const copy = async (reference: string) => {
    try {
      await navigator.clipboard.writeText(reference);
      props.notify(
        'success',
        t('widgets.designer.assets.copied', { reference })
      );
    } catch {
      props.notify('error', t('widgets.designer.assets.copyFailed'));
    }
  };

  return (
    <div class="designer-panel">
      <div class="designer-panel__row">
        <SelectField
          label={t('widgets.designer.assets.category')}
          value={category()}
          options={CATEGORIES.map((value) => ({
            value,
            label: t(`widgets.designer.assets.categories.${value}`),
          }))}
          onChange={setCategory}
        />
        <input
          ref={input}
          type="file"
          class="designer-panel__file"
          accept={ACCEPT[category()]}
          aria-label={t('widgets.designer.assets.upload')}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            if (file) void upload(file);
          }}
        />
        <Button
          label={t('widgets.designer.assets.upload')}
          icon={BsUpload}
          color="secondary"
          loading={busy()}
          onClick={() => input.click()}
        />
      </div>
      <Show
        when={entries().length > 0}
        fallback={
          <p class="designer-panel__empty">
            {t('widgets.designer.assets.empty')}
          </p>
        }
      >
        <ul class="designer-panel__list">
          <For each={entries()}>
            {(asset) => {
              const reference = `{{asset:${asset.category}.${asset.name}}}`;
              return (
                <li class="designer-panel__item">
                  <Show
                    when={
                      asset.category === 'images' || asset.category === 'icons'
                    }
                  >
                    <img
                      class="designer-panel__thumb"
                      src={asset.entry.url}
                      alt=""
                      loading="lazy"
                    />
                  </Show>
                  <span class="designer-panel__item-name">{asset.name}</span>
                  <code class="designer-panel__item-meta" dir="ltr">
                    {reference}
                  </code>
                  <IconButton
                    icon={BsClipboard}
                    color="secondary"
                    title={t('widgets.designer.assets.copy')}
                    onClick={() => copy(reference)}
                  />
                  <IconButton
                    icon={BsTrash}
                    color="danger"
                    title={t('widgets.designer.assets.remove', {
                      name: asset.name,
                    })}
                    onClick={() => remove(asset.category, asset.name)}
                  />
                </li>
              );
            }}
          </For>
        </ul>
      </Show>
    </div>
  );
};

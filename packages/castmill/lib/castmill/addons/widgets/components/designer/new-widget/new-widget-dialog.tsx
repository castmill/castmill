import { Component, For, Show, createResource, createSignal } from 'solid-js';
import { Button, Modal, ModalRef, Notice } from '@castmill/ui-common';

import type { AddonStore } from '../../../../common/interfaces/addon-store';
import { WidgetView } from '../../../../playlists/components/widget-view';
import { SelectField, TextField } from '../inspector/fields';
import {
  SHAPES,
  previewData,
  previewOptions,
  previewWidget,
} from '../model/preview';
import type { Draft, Starter } from '../model/types';
import { createAuthoringApi } from '../services/authoring.service';
import './new-widget.scss';

export interface NewWidgetDialogProps {
  store: AddonStore;
  onClose: () => void;
  /** The widget was created: open its designer. */
  onCreated: (widgetId: number) => void;
}

const RATIOS = [...SHAPES, '4:3'];

const starterText = (
  starter: Starter,
  locale: string,
  field: 'name' | 'description'
) => starter.translations?.[locale]?.[field] || starter[field];

/**
 * "New widget": pick a starter (live previews), then name it and choose its
 * aspect ratio. Creates the widget's draft and opens the designer.
 */
export const NewWidgetDialog: Component<NewWidgetDialogProps> = (props) => {
  const t = (key: string, params?: Record<string, unknown>) =>
    props.store.i18n?.t(key, params) || key;
  const locale = () => props.store.i18n?.locale() || 'en';
  const api = createAuthoringApi(
    props.store.env.baseUrl,
    props.store.organizations.selectedId
  );
  const [starters] = createResource(() => api.starters());
  const [step, setStep] = createSignal<'starter' | 'details'>('starter');
  const [starter, setStarter] = createSignal<Starter>();
  const [name, setName] = createSignal('');
  const [ratio, setRatio] = createSignal('16:9');
  const [creating, setCreating] = createSignal(false);
  const [error, setError] = createSignal(false);
  let modal: ModalRef | undefined;

  const pick = (choice: Starter) => {
    setStarter(choice);
    setRatio(choice.aspect_ratio || '16:9');
    if (!name()) setName(starterText(choice, locale(), 'name'));
    setStep('details');
  };

  const create = async () => {
    const choice = starter();
    if (!choice || !name().trim()) return;
    setCreating(true);
    setError(false);
    try {
      const created = await api.create({
        name: name().trim(),
        aspect_ratio: ratio(),
        starter: choice.id,
      });
      await modal?.close();
      props.onCreated(created.widget.id);
    } catch {
      setError(true);
    } finally {
      setCreating(false);
    }
  };

  const thumbnail = (choice: Starter) => {
    const preview = choice.preview;
    if (!preview) return null;
    const draft = {
      template: preview.template,
      options_schema: preview.options_schema || {},
      data_schema: preview.data_schema || {},
      fixtures: preview.fixture ? [preview.fixture] : [],
      active_fixture: preview.fixture?.name ?? null,
      fonts: preview.fonts || [],
      translations: {},
      assets: {},
    } as unknown as Draft;
    return (
      <div class="new-widget__thumb" aria-hidden="true">
        <WidgetView
          widget={previewWidget(
            draft,
            { id: 0, name: choice.id },
            choice.aspect_ratio
          )}
          config={{ widget_id: 0, options: {}, data: {} }}
          options={previewOptions(draft) as any}
          previewData={previewData(draft) as any}
          baseUrl={props.store.env.baseUrl}
          locale={locale()}
          paused
        />
      </div>
    );
  };

  return (
    <Modal
      ref={(ref) => (modal = ref)}
      title={t('widgets.designer.new.title')}
      description={
        step() === 'starter'
          ? t('widgets.designer.new.pickStarter')
          : t('widgets.designer.new.details')
      }
      closeLabel={t('common.close')}
      onClose={props.onClose}
      contentClass="new-widget-modal"
    >
      <Show
        when={step() === 'details'}
        fallback={
          <Show
            when={!starters.error}
            fallback={
              <Notice tone="error">
                {t('widgets.designer.new.loadFailed')}
              </Notice>
            }
          >
            <Show
              when={starters()}
              fallback={
                <p class="new-widget__loading">{t('common.loading')}</p>
              }
            >
              <ul class="new-widget__starters">
                <For each={starters()}>
                  {(choice) => (
                    <li>
                      <button
                        type="button"
                        class="new-widget__starter"
                        classList={{
                          'is-selected': starter()?.id === choice.id,
                        }}
                        onClick={() => pick(choice)}
                      >
                        {thumbnail(choice)}
                        <span class="new-widget__starter-name">
                          {starterText(choice, locale(), 'name')}
                        </span>
                        <span class="new-widget__starter-description">
                          {starterText(choice, locale(), 'description')}
                        </span>
                      </button>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          </Show>
        }
      >
        <form
          class="new-widget__form"
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <TextField
            label={t('widgets.designer.new.name')}
            value={name()}
            onInput={setName}
          />
          <SelectField
            label={t('widgets.designer.settings.aspectRatio')}
            value={ratio()}
            options={RATIOS.map((value) => ({ value, label: value }))}
            onChange={setRatio}
          />
          <Show when={error()}>
            <Notice tone="error">
              {t('widgets.designer.new.createFailed')}
            </Notice>
          </Show>
          <div class="new-widget__actions" data-modal-actions>
            <Button
              label={t('common.back')}
              color="secondary"
              onClick={() => setStep('starter')}
            />
            <Button
              type="submit"
              label={t('widgets.designer.new.create')}
              color="success"
              loading={creating()}
              disabled={!name().trim()}
            />
          </div>
        </form>
      </Show>
    </Modal>
  );
};

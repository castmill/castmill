import { Component, For, Show, createMemo, createSignal } from 'solid-js';
import { IconButton } from '@castmill/ui-common';
import { BsTrash } from 'solid-icons/bs';
import type { OptionsDict } from '@castmill/player';

import {
  SchemaForm,
  normalizeSchemaEntries,
} from '../../../../common/components/schema-form';
import { activeFixture } from '../model/bindings';
import { setAt } from '../model/node-ops';
import { previewOptions, previewWidget } from '../model/preview';
import type { PanelProps } from './panel-props';

/**
 * The widget's options: the fields it declares (with remove) and the form
 * playlist editors will see, filled with the active sample's options.
 */
export const OptionsPanel: Component<PanelProps> = (props) => {
  const t = props.t;
  const [errors, setErrors] = createSignal(new Map<string, string>());
  const schema = () => props.draft.options_schema || {};
  const entries = createMemo(() => normalizeSchemaEntries(schema()));
  const fixtureIndex = () => {
    const fixture = activeFixture(props.draft);
    return fixture ? props.draft.fixtures.indexOf(fixture) : -1;
  };
  const widget = createMemo(() =>
    previewWidget(
      props.draft,
      props.widget,
      props.draft.settings?.aspect_ratio || '16:9'
    )
  );

  const setOptions = (options: OptionsDict) => {
    const index = fixtureIndex();
    if (index >= 0)
      props.edit(
        setAt(props.draft, `/fixtures/${index}/options`, options),
        'fixture-options'
      );
    else
      props.edit([
        {
          op: 'add',
          path: '/fixtures/-',
          value: {
            name: t('widgets.designer.samples.defaultName'),
            options,
            data: {},
          },
        },
      ]);
  };

  const remove = (key: string) =>
    props.edit(
      setAt(
        props.draft,
        `/options_schema/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`,
        undefined
      )
    );

  return (
    <div class="designer-panel">
      <Show
        when={entries().length > 0}
        fallback={
          <p class="designer-panel__empty">
            {t('widgets.designer.options.empty')}
          </p>
        }
      >
        <ul
          class="designer-panel__list"
          aria-label={t('widgets.designer.options.fields')}
        >
          <For each={entries()}>
            {([key, attributes]) => (
              <li class="designer-panel__item">
                <span class="designer-panel__item-name">{key}</span>
                <span class="designer-panel__item-meta">
                  {t(`widgets.designer.options.types.${typeKey(attributes)}`)}
                </span>
                <IconButton
                  icon={BsTrash}
                  color="danger"
                  title={t('widgets.designer.options.remove', { key })}
                  onClick={() => remove(key)}
                />
              </li>
            )}
          </For>
        </ul>
        <h4 class="designer-panel__subtitle">
          {t('widgets.designer.options.preview')}
        </h4>
        <SchemaForm
          store={props.store}
          baseUrl={props.store.env.baseUrl}
          organizationId={props.store.organizations.selectedId}
          widget={widget()}
          entries={entries()}
          value={previewOptions(props.draft) as OptionsDict}
          errors={errors()}
          onChange={setOptions}
          onErrorsChange={setErrors}
        />
      </Show>
    </div>
  );
};

const KNOWN_TYPES = [
  'string',
  'number',
  'boolean',
  'color',
  'url',
  'list',
  'ref',
  'location',
  'map',
];

const typeKey = (attributes: unknown): string => {
  const type =
    typeof attributes === 'string'
      ? attributes
      : (attributes as { type?: string })?.type;
  return type && KNOWN_TYPES.indexOf(type) >= 0 ? type : 'other';
};

import { Component, For, Show } from 'solid-js';
import { Button, IconButton } from '@castmill/ui-common';
import { BsPlusLg, BsTrash } from 'solid-icons/bs';

import { activeFixture } from '../model/bindings';
import { setAt } from '../model/node-ops';
import { JsonField } from './json-field';
import { TextField } from '../inspector/fields';
import type { PanelProps } from './panel-props';

/**
 * Sample data ("fixtures"): named sets of options and data the preview and
 * validation use. The active one drives the canvas.
 */
export const SamplesPanel: Component<PanelProps> = (props) => {
  const t = props.t;
  const fixtures = () => props.draft.fixtures || [];
  const active = () => activeFixture(props.draft);
  const index = () => {
    const fixture = active();
    return fixture ? fixtures().indexOf(fixture) : -1;
  };

  const uniqueName = (base: string) => {
    const names = fixtures().map((f) => f.name);
    let name = base;
    for (let n = 2; names.indexOf(name) >= 0; n++) name = `${base} ${n}`;
    return name;
  };

  const add = () => {
    const current = active();
    const name = uniqueName(t('widgets.designer.samples.newName'));
    props.edit([
      {
        op: 'add',
        path: '/fixtures/-',
        value: {
          name,
          options: { ...current?.options },
          data: { ...current?.data },
        },
      },
      { op: 'replace', path: '/active_fixture', value: name },
    ]);
  };

  const remove = () => {
    const i = index();
    if (i < 0) return;
    const rest = fixtures().filter((_, n) => n !== i);
    props.edit([
      { op: 'remove', path: `/fixtures/${i}` },
      {
        op: 'replace',
        path: '/active_fixture',
        value: rest[0] ? rest[0].name : null,
      },
    ]);
  };

  const rename = (name: string) => {
    const i = index();
    const trimmed = name.trim();
    if (
      i < 0 ||
      !trimmed ||
      fixtures().some((f, n) => n !== i && f.name === trimmed)
    )
      return;
    props.edit(
      [
        { op: 'replace', path: `/fixtures/${i}/name`, value: trimmed },
        { op: 'replace', path: '/active_fixture', value: trimmed },
      ],
      'fixture-name'
    );
  };

  return (
    <div class="designer-panel">
      <div
        class="designer-panel__chips"
        role="radiogroup"
        aria-label={t('widgets.designer.samples.title')}
      >
        <For each={fixtures()}>
          {(fixture) => (
            <button
              type="button"
              role="radio"
              class="designer-panel__chip"
              classList={{ 'is-active': fixture === active() }}
              aria-checked={fixture === active()}
              onClick={() =>
                props.edit([
                  {
                    op: 'replace',
                    path: '/active_fixture',
                    value: fixture.name,
                  },
                ])
              }
            >
              {fixture.name}
            </button>
          )}
        </For>
        <Button
          label={t('widgets.designer.samples.add')}
          icon={BsPlusLg}
          color="secondary"
          onClick={add}
        />
      </div>
      <Show
        when={active()}
        fallback={
          <p class="designer-panel__empty">
            {t('widgets.designer.samples.empty')}
          </p>
        }
      >
        {(fixture) => (
          <>
            <div class="designer-panel__row">
              <TextField
                label={t('widgets.designer.samples.name')}
                value={fixture().name}
                onInput={rename}
              />
              <IconButton
                icon={BsTrash}
                color="danger"
                title={t('widgets.designer.samples.remove')}
                onClick={remove}
              />
            </div>
            <JsonField
              label={t('widgets.designer.samples.data')}
              invalidLabel={t('widgets.designer.json.invalid')}
              value={fixture().data || {}}
              onCommit={(data) =>
                props.edit(
                  setAt(props.draft, `/fixtures/${index()}/data`, data)
                )
              }
            />
          </>
        )}
      </Show>
    </div>
  );
};

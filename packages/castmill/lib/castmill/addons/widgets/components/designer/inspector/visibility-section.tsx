import { Component, Show, createMemo } from 'solid-js';

import { dataKeys } from '../model/bindings';
import { Visibility, setVisibility, visibilityOf } from '../model/presets';
import { InspectorContext } from './context';
import { SelectField, TextField } from './fields';

/** When the node shows: always, when a value is present, or when it equals a value. */
export const VisibilitySection: Component<{ ctx: InspectorContext }> = (
  props
) => {
  const t = props.ctx.t;
  const visibility = createMemo(() => visibilityOf(props.ctx.entry.node));
  const keys = createMemo(() => [
    ...Object.keys(props.ctx.draft.options_schema || {}).map(
      (key) => `options.${key}`
    ),
    ...dataKeys(props.ctx.draft).map(({ key }) => `data.${key}`),
  ]);
  const keyOf = () => {
    const v = visibility();
    return v.kind === 'present' || v.kind === 'equals'
      ? v.key
      : keys()[0] || 'options.show';
  };
  const apply = (next: Visibility, coalesce?: string) =>
    props.ctx.edit(
      setVisibility(props.ctx.draft, props.ctx.entry.id, next),
      coalesce
    );

  const choose = (kind: string) => {
    const key = keyOf();
    if (kind === 'always') apply({ kind: 'always' });
    else if (kind === 'present') apply({ kind: 'present', key });
    else if (kind === 'equals') apply({ kind: 'equals', key, value: '' });
  };

  return (
    <div class="designer-visibility">
      <SelectField
        label={t('widgets.designer.visibility.show')}
        value={visibility().kind}
        disabled={visibility().kind === 'advanced'}
        hint={
          visibility().kind === 'advanced'
            ? t('widgets.designer.visibility.advanced')
            : undefined
        }
        options={['always', 'present', 'equals']
          .concat(visibility().kind === 'advanced' ? ['advanced'] : [])
          .map((kind) => ({
            value: kind,
            label: t(`widgets.designer.visibility.${kind}`),
          }))}
        onChange={choose}
      />
      <Show
        when={visibility().kind === 'present' || visibility().kind === 'equals'}
      >
        <SelectField
          label={t('widgets.designer.visibility.key')}
          value={keyOf()}
          options={(keys().indexOf(keyOf()) >= 0
            ? keys()
            : [keyOf(), ...keys()]
          ).map((key) => ({
            value: key,
            label: key,
          }))}
          onChange={(key) => {
            const v = visibility();
            apply(
              v.kind === 'equals' ? { ...v, key } : { kind: 'present', key }
            );
          }}
        />
      </Show>
      <Show when={visibility().kind === 'equals'}>
        <TextField
          label={t('widgets.designer.visibility.value')}
          value={(visibility() as { value: string }).value}
          onInput={(value) =>
            apply(
              { kind: 'equals', key: keyOf(), value },
              `node:${props.ctx.entry.id}/when`
            )
          }
        />
      </Show>
    </div>
  );
};

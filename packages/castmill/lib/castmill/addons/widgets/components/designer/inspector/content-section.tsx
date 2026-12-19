import { Component, Match, Switch } from 'solid-js';
import { ColorField } from '@castmill/ui-common';

import {
  InspectorContext,
  SWATCHES,
  colorLabels,
  nodePath,
  setProp,
} from './context';
import { SelectField, TextField } from './fields';
import { SourceField } from './source-field';

/** What a node shows: text, an image, a QR code's content. */
export const ContentSection: Component<{ ctx: InspectorContext }> = (props) => {
  const t = props.ctx.t;
  const node = () => props.ctx.entry.node;
  const opts = () => node().opts || {};
  const name = (prop: string) => `${node().name || node().type} ${prop}`;
  const source = (
    sub: string,
    label: string,
    type: 'string' | 'url',
    fixed: 'text' | 'textarea' | 'url',
    extra: { formats?: boolean } = {}
  ) => (
    <SourceField
      t={t}
      label={label}
      draft={props.ctx.draft}
      path={nodePath(props.ctx, sub)}
      value={(opts() as Record<string, unknown>)[sub.slice(5)]}
      type={type}
      optionName={name(sub.slice(5))}
      data
      formats={extra.formats}
      edit={props.ctx.edit}
      fixed={(value, set) => (
        <TextField
          label={label}
          value={value === undefined || value === null ? '' : String(value)}
          multiline={fixed === 'textarea'}
          type={fixed === 'url' ? 'url' : 'text'}
          onInput={set}
        />
      )}
    />
  );

  return (
    <Switch
      fallback={
        <p class="designer-field__hint">
          {t('widgets.designer.inspector.noContent')}
        </p>
      }
    >
      <Match when={node().type === 'text'}>
        {source(
          'opts/text',
          t('widgets.designer.content.text'),
          'string',
          'textarea',
          { formats: true }
        )}
      </Match>
      <Match when={node().type === 'image'}>
        {source('opts/url', t('widgets.designer.content.image'), 'url', 'url')}
        <SelectField
          label={t('widgets.designer.content.fit')}
          value={String(opts().size || 'contain')}
          options={['cover', 'contain'].map((value) => ({
            value,
            label: t(`widgets.designer.content.fit_${value}`),
          }))}
          onChange={(value) => setProp(props.ctx, 'opts/size', value)}
        />
      </Match>
      <Match when={node().type === 'qr-code'}>
        {source('opts/content', t('widgets.designer.content.qr'), 'url', 'url')}
        <ColorField
          label={t('widgets.designer.content.qrColor')}
          value={
            typeof opts().foregroundColor === 'string'
              ? (opts().foregroundColor as string)
              : '#000000'
          }
          alpha={false}
          labels={colorLabels(t)}
          onChange={(value) =>
            setProp(props.ctx, 'opts/foregroundColor', value)
          }
        />
        <ColorField
          label={t('widgets.designer.content.qrBackground')}
          value={
            typeof opts().backgroundColor === 'string'
              ? (opts().backgroundColor as string)
              : '#ffffff'
          }
          alpha={false}
          swatches={SWATCHES}
          labels={colorLabels(t)}
          onChange={(value) =>
            setProp(props.ctx, 'opts/backgroundColor', value)
          }
        />
      </Match>
    </Switch>
  );
};

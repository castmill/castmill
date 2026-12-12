import { Component, Show } from 'solid-js';
import { ColorField } from '@castmill/ui-common';

import {
  InspectorContext,
  SWATCHES,
  colorLabels,
  nodePath,
  setProp,
} from './context';
import { QuantityField, SelectField } from './fields';
import { SourceField } from './source-field';

const WEIGHTS = ['400', '600', '700'];
const ALIGNS = ['left', 'center', 'right'];

/** Colours, typography, corners and padding (curated, Chrome 38-safe). */
export const StyleSection: Component<{ ctx: InspectorContext }> = (props) => {
  const t = props.ctx.t;
  const node = () => props.ctx.entry.node;
  const style = () => node().style || {};
  const isText = () => node().type === 'text';

  const color = (key: string, label: string) => (
    <SourceField
      t={t}
      label={label}
      draft={props.ctx.draft}
      path={nodePath(props.ctx, `style/${key}`)}
      value={style()[key]}
      type="color"
      optionName={`${node().name || node().type} ${key}`}
      edit={props.ctx.edit}
      fixed={(value, set) => (
        <ColorField
          label={label}
          value={typeof value === 'string' ? value : undefined}
          swatches={SWATCHES}
          labels={colorLabels(t)}
          onChange={set}
        />
      )}
    />
  );
  const length = (key: string, label: string) => (
    <QuantityField
      label={label}
      value={style()[key]}
      units={['em']}
      min={0}
      step={0.5}
      onChange={(css) => setProp(props.ctx, `style/${key}`, css)}
    />
  );

  return (
    <div class="designer-style">
      <Show when={isText()}>
        {color('color', t('widgets.designer.style.color'))}
      </Show>
      {color('background', t('widgets.designer.style.background'))}
      <Show when={isText()}>
        <div class="designer-grid">
          {length('font-size', t('widgets.designer.style.fontSize'))}
          <SelectField
            label={t('widgets.designer.style.fontWeight')}
            value={String(style()['font-weight'] ?? '400')
              .replace('normal', '400')
              .replace('bold', '700')}
            options={WEIGHTS.map((value) => ({
              value,
              label: t(`widgets.designer.style.weight_${value}`),
            }))}
            onChange={(value) => setProp(props.ctx, 'style/font-weight', value)}
          />
          <SelectField
            label={t('widgets.designer.style.align')}
            value={String(style()['text-align'] ?? 'left')}
            options={ALIGNS.map((value) => ({
              value,
              label: t(`widgets.designer.style.align_${value}`),
            }))}
            onChange={(value) => setProp(props.ctx, 'style/text-align', value)}
          />
        </div>
      </Show>
      <div class="designer-grid">
        {length('border-radius', t('widgets.designer.style.radius'))}
        {length('padding', t('widgets.designer.style.padding'))}
      </div>
    </div>
  );
};

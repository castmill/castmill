import { Component, For } from 'solid-js';
import { Button } from '@castmill/ui-common';

import { setKeys } from '../model/node-ops';
import {
  ANCHORS_X,
  ANCHORS_Y,
  AnchorX,
  AnchorY,
  FILL_STYLE,
  anchorOf,
  anchorStyle,
} from '../model/presets';
import { InspectorContext, nodePath, setProp } from './context';
import { QuantityField } from './fields';

const POSITION_UNITS = ['%', 'em'] as const;
const SIZE_UNITS = ['em', '%'] as const;

/** Placement: a nine-point anchor, fill, then position and size fields. */
export const LayoutSection: Component<{ ctx: InspectorContext }> = (props) => {
  const t = props.ctx.t;
  const style = () => props.ctx.entry.node.style || {};
  const anchor = () => anchorOf(style());
  const setStyle = (values: Record<string, unknown>) =>
    props.ctx.edit(
      setKeys(props.ctx.draft, nodePath(props.ctx, 'style'), values)
    );
  const quantity = (key: string, label: string, units: readonly string[]) => (
    <QuantityField
      label={label}
      value={style()[key]}
      units={units}
      unitLabel={t('widgets.designer.units.label')}
      onChange={(css) => setProp(props.ctx, `style/${key}`, css)}
    />
  );

  return (
    <div class="designer-layout">
      <div
        class="designer-layout__anchors"
        role="group"
        aria-label={t('widgets.designer.layout.anchor')}
        dir="ltr"
      >
        <For each={ANCHORS_Y}>
          {(y: AnchorY) => (
            <For each={ANCHORS_X}>
              {(x: AnchorX) => (
                <button
                  type="button"
                  class="designer-layout__anchor"
                  classList={{
                    'is-active': anchor()?.x === x && anchor()?.y === y,
                  }}
                  aria-pressed={anchor()?.x === x && anchor()?.y === y}
                  title={t(`widgets.designer.layout.anchors.${y}-${x}`)}
                  aria-label={t(`widgets.designer.layout.anchors.${y}-${x}`)}
                  onClick={() => setStyle(anchorStyle(style(), x, y))}
                >
                  <span aria-hidden="true" />
                </button>
              )}
            </For>
          )}
        </For>
      </div>
      <Button
        label={t('widgets.designer.layout.fill')}
        color="secondary"
        onClick={() => setStyle(FILL_STYLE)}
      />
      <div class="designer-grid">
        {quantity(
          anchor()?.x === 'end' ? 'right' : 'left',
          t('widgets.designer.layout.x'),
          POSITION_UNITS
        )}
        {quantity(
          anchor()?.y === 'bottom' ? 'bottom' : 'top',
          t('widgets.designer.layout.y'),
          POSITION_UNITS
        )}
        {quantity('width', t('widgets.designer.layout.width'), SIZE_UNITS)}
        {quantity('height', t('widgets.designer.layout.height'), SIZE_UNITS)}
      </div>
    </div>
  );
};

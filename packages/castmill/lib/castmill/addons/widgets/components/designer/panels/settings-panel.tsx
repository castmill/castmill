import { Component } from 'solid-js';
import { UnitInput } from '@castmill/ui-common';

import { setAt } from '../model/node-ops';
import { SHAPES } from '../model/preview';
import { SelectField, TextField } from '../inspector/fields';
import type { PanelProps } from './panel-props';

const RATIOS = [...SHAPES, '4:3', ''];
const DURATION_KEY = 'display_duration';

/** Widget settings: description, aspect ratio, refresh interval, display duration. */
export const SettingsPanel: Component<PanelProps> = (props) => {
  const t = props.t;
  const settings = () => props.draft.settings || {};
  const set = (key: string, value: unknown, coalesce?: string) =>
    props.edit(setAt(props.draft, `/settings/${key}`, value), coalesce);
  const duration = () => props.draft.options_schema?.[DURATION_KEY];

  const setDuration = (seconds: number) => {
    const field = duration();
    props.edit(
      setAt(
        props.draft,
        `/options_schema/${DURATION_KEY}`,
        field && typeof field === 'object'
          ? { ...field, default: seconds }
          : { type: 'number', default: seconds, min: 1, max: 3600, order: 999 }
      )
    );
  };

  return (
    <div class="designer-panel designer-panel--form">
      <TextField
        label={t('widgets.designer.settings.description')}
        value={settings().description || ''}
        multiline
        onInput={(value) =>
          set('description', value || null, 'settings-description')
        }
      />
      <SelectField
        label={t('widgets.designer.settings.aspectRatio')}
        value={settings().aspect_ratio || ''}
        hint={t('widgets.designer.settings.aspectRatioHint')}
        options={RATIOS.map((value) => ({
          value,
          label: value ? value : t('widgets.designer.settings.liquid'),
        }))}
        onChange={(value) => set('aspect_ratio', value || null)}
      />
      <UnitInput
        label={t('widgets.designer.settings.updateInterval')}
        value={settings().update_interval_seconds ?? 60}
        unit="s"
        unitText={() => t('widgets.designer.units.s')}
        min={5}
        max={3600}
        step={5}
        precision={0}
        onChange={(value) => set('update_interval_seconds', Math.round(value))}
      />
      <UnitInput
        label={t('widgets.designer.settings.displayDuration')}
        value={
          typeof duration()?.default === 'number'
            ? duration().default
            : undefined
        }
        placeholder={t('widgets.designer.settings.automatic')}
        unit="s"
        unitText={() => t('widgets.designer.units.s')}
        min={1}
        max={3600}
        precision={0}
        onChange={(value) => setDuration(Math.round(value))}
      />
    </div>
  );
};

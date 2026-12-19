import { Component, Show, createMemo } from 'solid-js';
import { UnitInput } from '@castmill/ui-common';

import {
  ENTRANCES,
  LOOPS,
  MotionPreset,
  motionOf,
  setMotion,
} from '../model/presets';
import { InspectorContext } from './context';
import { SelectField } from './fields';

/**
 * Motion presets. Animations play on groups only: other nodes are wrapped in
 * a group (and the selection moves to it). Entrances set the preview frame.
 */
export const MotionSection: Component<{ ctx: InspectorContext }> = (props) => {
  const t = props.ctx.t;
  const motion = createMemo(() => motionOf(props.ctx.entry.node));
  const presets = createMemo<MotionPreset[]>(() => [
    'none',
    ...ENTRANCES,
    ...LOOPS,
    ...(props.ctx.entry.node.type === 'image'
      ? (['ken-burns'] as MotionPreset[])
      : []),
  ]);
  const apply = (preset: MotionPreset, delayMs: number) => {
    const result = setMotion(
      props.ctx.draft,
      props.ctx.entry.id,
      preset,
      delayMs,
      t('widgets.designer.motion.groupName', {
        name: props.ctx.entry.node.name || props.ctx.entry.node.type,
      })
    );
    props.ctx.edit(result.ops);
    if (result.id !== props.ctx.entry.id) props.ctx.select(result.id);
  };
  const isEntrance = () => {
    const m = motion();
    return !!m && ENTRANCES.indexOf(m.preset) >= 0;
  };

  return (
    <div class="designer-motion">
      <SelectField
        label={t('widgets.designer.motion.preset')}
        value={motion()?.preset ?? 'custom'}
        disabled={!motion()}
        hint={!motion() ? t('widgets.designer.motion.custom') : undefined}
        options={(motion()
          ? presets()
          : ['custom' as MotionPreset, ...presets()]
        ).map((preset) => ({
          value: preset,
          label: t(`widgets.designer.motion.presets.${preset}`),
        }))}
        onChange={(preset) =>
          apply(preset as MotionPreset, motion()?.delayMs ?? 0)
        }
      />
      <Show when={isEntrance()}>
        <UnitInput
          label={t('widgets.designer.motion.delay')}
          value={(motion()?.delayMs ?? 0) / 1000}
          unit="s"
          unitText={() => t('widgets.designer.units.s')}
          min={0}
          max={30}
          step={0.1}
          precision={1}
          onChange={(seconds) =>
            apply(motion()!.preset, Math.round(seconds * 1000))
          }
        />
      </Show>
    </div>
  );
};

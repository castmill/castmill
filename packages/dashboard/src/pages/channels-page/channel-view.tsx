import { JsonChannel } from '../../services/channels.service';
import { CalendarView } from './calendar-view';
import { useI18n } from '../../i18n';
import styles from './channel-view.module.scss';
import { createEffect, createSignal, on } from 'solid-js';
import { Button, FormItem } from '@castmill/ui-common';
import { ChannelAutomations } from './channel-automations';
import type { CalendarMarker } from './automation-markers';

export const ChannelView = (props: {
  organizationId: string;
  channel: JsonChannel;
  team?: Omit<JsonChannel, 'id'> & { id?: number };
  canEdit?: boolean;
  onSubmit?: (
    channelUpdate: Partial<JsonChannel>
  ) => Promise<JsonChannel | void>;
}) => {
  const { t } = useI18n();
  const [range, setRange] = createSignal<{ start: number; end: number }>();
  const [markers, setMarkers] = createSignal<CalendarMarker[]>([]);
  const [name, setName] = createSignal(props.channel.name);
  const [saving, setSaving] = createSignal(false);

  createEffect(
    on(
      () => props.channel.name,
      (value, previous) => {
        if (name() === previous) setName(value);
      }
    )
  );

  const saveName = async (event: Event) => {
    event.preventDefault();
    const value = name().trim();
    if (
      !props.canEdit ||
      !props.onSubmit ||
      saving() ||
      !value ||
      value === props.channel.name
    ) {
      return;
    }
    setSaving(true);
    try {
      await props.onSubmit({ id: props.channel.id, name: value });
      setName(value);
    } catch {
      // The parent displays the save error.
    } finally {
      setSaving(false);
    }
  };

  return (
    <div class={styles['channel-view']}>
      <div class={styles.content}>
        <form class={styles.nameForm} onSubmit={saveName}>
          <FormItem
            id="channel-name"
            label={t('common.name')}
            value={name()}
            disabled={!props.canEdit || saving()}
            onInput={(value) => setName(String(value))}
          />
          <Button
            type="submit"
            label={t('common.save')}
            loading={saving()}
            disabled={
              !props.canEdit ||
              !name().trim() ||
              name().trim() === props.channel.name
            }
          />
        </form>
        <div class={styles.notice}>{t('channels.info.contentRequired')}</div>
        <ChannelAutomations
          organizationId={props.organizationId}
          channelId={props.channel.id}
          timeZone={props.channel.timezone}
          range={range()}
          onMarkersChange={setMarkers}
        />
        <CalendarView
          timeZone={props.channel.timezone}
          channel={props.channel}
          markers={markers()}
          onWeekChange={(start, end) => {
            const current = range();
            if (current?.start !== start || current?.end !== end) {
              setRange({ start, end });
            }
          }}
        />
      </div>
    </div>
  );
};

import { Component, createSignal } from 'solid-js';
import { Button, Dropdown } from '@castmill/ui-common';
import { useI18n } from '../../i18n';
import { supportDayItems } from '../../utils/support-access';
import styles from './support-access.module.scss';

/**
 * Picks how many days to add to a support grant, limited to the network's
 * maximum. Used in a modal (the buttons row is marked for it).
 */
export const SupportExtendForm: Component<{
  limits: { default_days: number; max_days: number };
  saving?: boolean;
  onExtend: (days: number) => void;
  onCancel: () => void;
}> = (props) => {
  const { t, tp } = useI18n();
  const [days, setDays] = createSignal(
    Math.min(props.limits.default_days, props.limits.max_days)
  );

  return (
    <div class={styles.form}>
      <Dropdown
        id="support-extend-days"
        name="support_extend_days"
        label={t('organization.supportAccess.extendBy')}
        items={supportDayItems(tp, props.limits.max_days)}
        value={String(days())}
        onSelectChange={(value: string | null) => {
          if (value) setDays(Number(value));
        }}
      />
      <div class={styles.actions} data-modal-actions>
        <Button
          label={t('organization.supportAccess.extend')}
          color="success"
          disabled={props.saving}
          onClick={() => props.onExtend(days())}
        />
        <Button
          label={t('common.cancel')}
          color="secondary"
          onClick={() => props.onCancel()}
        />
      </div>
    </div>
  );
};

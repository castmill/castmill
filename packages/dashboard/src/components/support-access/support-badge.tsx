import { Component } from 'solid-js';
import { EntityCardStatus } from '@castmill/ui-common';
import { useI18n } from '../../i18n';

/**
 * Marks time-limited support access of network staff: "Support until
 * {date}". Used in member lists, the network's organization list and cards.
 */
export const SupportBadge: Component<{ expiresAt?: string | null }> = (
  props
) => {
  const { t, formatDate } = useI18n();
  const until = () =>
    props.expiresAt ? formatDate(props.expiresAt, 'PP') : '';
  return (
    <EntityCardStatus
      tone="warning"
      title={t('organization.supportAccess.badgeTitle')}
    >
      {until()
        ? t('organization.supportAccess.badgeUntil', { date: until() })
        : t('organization.supportAccess.badge')}
    </EntityCardStatus>
  );
};

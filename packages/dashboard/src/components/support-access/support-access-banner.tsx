import { Component, Show, createSignal } from 'solid-js';
import { useParams } from '@solidjs/router';
import { Button, ConfirmDialog, Notice, useToast } from '@castmill/ui-common';
import { BsLifePreserver } from 'solid-icons/bs';
import { store } from '../../store/store';
import { useI18n } from '../../i18n';
import { SupportAccessService } from '../../services/support-access.service';
import { useOrganizationConfirmation } from '../../hooks/useOrganizationConfirmation';
import { reloadAfterLeaving } from '../../utils/organization-membership';
import { pinAuthSession } from '../auth-session';
import { supportAccessErrorMessage } from '../../utils/support-access';
import styles from './support-access-banner.module.scss';

/**
 * Tells network staff on organization pages that their access is
 * time-limited support access, until when, and lets them leave.
 */
export const SupportAccessBanner: Component = () => {
  const { t, formatDate } = useI18n();
  const toast = useToast();
  const params = useParams();
  // Pins the organization and grant: the selection can change while the
  // confirmation is open.
  const confirmLeave = useOrganizationConfirmation<string>(() => ({
    id: store.organizations.selectedId ?? '',
    name: store.organizations.selectedName,
  }));
  const [leaving, setLeaving] = createSignal(false);

  const access = () =>
    params.orgId &&
    params.orgId === store.organizations.selectedId &&
    store.permissions.loaded
      ? store.permissions.supportAccess
      : null;

  const leave = async () => {
    const target = confirmLeave.target();
    if (!target) return;
    const { organization, item: grantId } = target;
    setLeaving(true);
    const sessionCurrent = pinAuthSession();
    try {
      await SupportAccessService.end(organization.id, grantId);
      if (!sessionCurrent()) return;
      confirmLeave.close();
      toast.success(
        t('organization.messages.leftOrganization', {
          name: organization.name,
        })
      );
      // Leaving the current organization redirects to another one, or to
      // the network's organizations when none is left. Reloaded, not
      // dropped: the user may have been granted access again meanwhile.
      await reloadAfterLeaving(organization.id, sessionCurrent);
    } catch (error) {
      if (!sessionCurrent()) return;
      toast.error(supportAccessErrorMessage(t, error));
    } finally {
      setLeaving(false);
    }
  };

  return (
    <Show when={access()}>
      {(grant) => (
        <>
          <Notice
            tone="info"
            icon={BsLifePreserver}
            class={styles.banner}
            data-testid="support-access-banner"
          >
            <div class={styles.row}>
              <span class={styles.text}>
                {t('organization.supportAccess.bannerText', {
                  name: store.organizations.selectedName,
                  date: formatDate(grant().expires_at, 'PPp'),
                })}
              </span>
              <Button
                label={t('organization.supportAccess.leave')}
                color="secondary"
                onClick={() => confirmLeave.open(grant().grant_id)}
                disabled={leaving()}
              />
            </div>
          </Notice>
          <ConfirmDialog
            show={!!confirmLeave.target()}
            title={t('organization.supportAccess.leaveTitle')}
            message={t('organization.supportAccess.leaveConfirmation', {
              name: confirmLeave.target()?.organization.name ?? '',
            })}
            confirmLabel={t('organization.supportAccess.leave')}
            cancelLabel={t('common.cancel')}
            onConfirm={() => !leaving() && leave()}
            onClose={confirmLeave.close}
          />
        </>
      )}
    </Show>
  );
};

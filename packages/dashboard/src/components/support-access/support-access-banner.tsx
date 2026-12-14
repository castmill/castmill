import { Component, Show, createSignal } from 'solid-js';
import { useParams } from '@solidjs/router';
import { Button, ConfirmDialog, Notice, useToast } from '@castmill/ui-common';
import { BsLifePreserver } from 'solid-icons/bs';
import { store } from '../../store/store';
import { useI18n } from '../../i18n';
import { SupportAccessService } from '../../services/support-access.service';
import { dropOrganization } from '../../utils/organization-membership';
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
  const [confirmLeave, setConfirmLeave] = createSignal(false);
  const [leaving, setLeaving] = createSignal(false);

  const access = () =>
    params.orgId &&
    params.orgId === store.organizations.selectedId &&
    store.permissions.loaded
      ? store.permissions.supportAccess
      : null;

  const leave = async () => {
    const organizationId = params.orgId;
    const grant = access();
    if (!grant || !organizationId) return;
    setLeaving(true);
    try {
      await SupportAccessService.end(organizationId, grant.grant_id);
      setConfirmLeave(false);
      toast.success(
        t('organization.messages.leftOrganization', {
          name: store.organizations.selectedName,
        })
      );
      // Leaving the current organization redirects to another one, or to
      // the network's organizations when none is left.
      dropOrganization(organizationId);
    } catch (error) {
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
                onClick={() => setConfirmLeave(true)}
                disabled={leaving()}
              />
            </div>
          </Notice>
          <ConfirmDialog
            show={confirmLeave()}
            title={t('organization.supportAccess.leaveTitle')}
            message={t('organization.supportAccess.leaveConfirmation', {
              name: store.organizations.selectedName,
            })}
            confirmLabel={t('organization.supportAccess.leave')}
            cancelLabel={t('common.cancel')}
            onConfirm={() => !leaving() && leave()}
            onClose={() => setConfirmLeave(false)}
          />
        </>
      )}
    </Show>
  );
};

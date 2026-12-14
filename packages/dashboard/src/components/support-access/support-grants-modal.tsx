import { Component, Show, createSignal, onMount } from 'solid-js';
import {
  ConfirmDialog,
  Modal,
  Table,
  type Column,
  type TableAction,
  tableCardLabels,
  useToast,
} from '@castmill/ui-common';
import { BsClockHistory, BsXCircle } from 'solid-icons/bs';
import { useI18n } from '../../i18n';
import {
  SupportAccessOverview,
  SupportAccessService,
  SupportGrant,
} from '../../services/support-access.service';
import { supportAccessErrorMessage } from '../../utils/support-access';
import { useDialogSession } from '../../hooks/useDialogSession';
import { SupportBadge } from './support-badge';
import { SupportExtendForm } from './support-extend-form';
import styles from './support-access.module.scss';

/**
 * The active support access of an organization, with Extend and End
 * actions as the caller's permissions allow. For network admins, who may
 * manage grants of organizations they are not members of.
 */
export const SupportGrantsModal: Component<{
  organization: { id: string; name: string };
  onClose: () => void;
  /** Called after a grant was extended or ended. */
  onChange?: () => void;
}> = (props) => {
  const { t } = useI18n();
  const toast = useToast();
  const [overview, setOverview] = createSignal<SupportAccessOverview | null>(
    null
  );
  const [grantToExtend, setGrantToExtend] = createSignal<SupportGrant | null>(
    null
  );
  const [grantToEnd, setGrantToEnd] = createSignal<SupportGrant | null>(null);
  const [saving, setSaving] = createSignal(false);
  // Ends when this modal closes: a late failure must not close the modal
  // opened since for another organization.
  const modal = useDialogSession();
  // Ends when the extend form or the end confirmation closes or switches
  // to another grant.
  const grantDialog = useDialogSession(() => [grantToExtend(), grantToEnd()]);

  const load = async () => {
    const isCurrent = modal.begin();
    try {
      const result = await SupportAccessService.get(props.organization.id);
      if (isCurrent()) setOverview(result);
    } catch (error) {
      if (!isCurrent()) return;
      toast.error(supportAccessErrorMessage(t, error));
      props.onClose();
    }
  };

  onMount(load);

  const update = async (
    change: () => Promise<unknown>,
    successKey: string,
    grant: SupportGrant
  ) => {
    const isCurrent = grantDialog.begin();
    const isOpen = modal.begin();
    setSaving(true);
    try {
      await change();
      toast.success(t(successKey, { name: grant.user_name ?? '' }));
      if (isCurrent()) {
        setGrantToExtend(null);
        setGrantToEnd(null);
      }
      // A closed modal has nothing to reload.
      if (isOpen()) await load();
      props.onChange?.();
    } catch (error) {
      toast.error(supportAccessErrorMessage(t, error));
    } finally {
      setSaving(false);
    }
  };

  const columns = (): Column<string, SupportGrant>[] => [
    {
      key: 'user_name',
      title: () => t('common.name'),
      render: (grant) => (
        <span class={styles.person}>
          <span>{grant.user_name}</span>
          <span class={styles.email}>{grant.user_email}</span>
        </span>
      ),
    },
    {
      key: 'expires_at',
      title: () => t('organization.supportAccess.badge'),
      render: (grant) => <SupportBadge expiresAt={grant.expires_at} />,
    },
  ];

  const actions = (): TableAction<SupportGrant>[] => [
    {
      icon: BsClockHistory,
      label: () => t('organization.supportAccess.extend'),
      hidden: () => !overview()?.permissions.extend,
      handler: (grant) => setGrantToExtend(grant),
    },
    {
      icon: BsXCircle,
      label: () => t('organization.supportAccess.end'),
      hidden: () => !overview()?.permissions.end,
      handler: (grant) => setGrantToEnd(grant),
    },
  ];

  return (
    <>
      <Modal
        title={t('organization.supportAccess.manageTitle', {
          name: props.organization.name,
        })}
        description={t('organization.supportAccess.manageDescription')}
        onClose={() => props.onClose()}
      >
        <Show
          when={grantToExtend()}
          fallback={
            <div class={styles.list} data-testid="support-grants">
              <Show
                when={overview()}
                fallback={<p class={styles.empty}>{t('common.loading')}</p>}
              >
                {(current) => (
                  <Show
                    when={current().active.length > 0}
                    fallback={
                      <p class={styles.empty}>
                        {t('organization.supportAccess.noActive')}
                      </p>
                    }
                  >
                    <Table<string, SupportGrant>
                      cardLayout
                      cardLabels={tableCardLabels(t)}
                      hideCheckboxes
                      columns={columns}
                      data={current().active}
                      actions={actions}
                      actionsLabel={() => t('common.actions')}
                    />
                  </Show>
                )}
              </Show>
            </div>
          }
        >
          {(grant) => (
            <SupportExtendForm
              limits={overview()!.limits}
              saving={saving()}
              onCancel={() => setGrantToExtend(null)}
              onExtend={(days) =>
                update(
                  () =>
                    SupportAccessService.extend(
                      props.organization.id,
                      grant().id,
                      days
                    ),
                  'organization.supportAccess.extendSuccess',
                  grant()
                )
              }
            />
          )}
        </Show>
      </Modal>

      <ConfirmDialog
        show={!!grantToEnd()}
        title={t('organization.supportAccess.endTitle')}
        message={t('organization.supportAccess.endConfirmation', {
          name: grantToEnd()?.user_name ?? '',
        })}
        confirmLabel={t('organization.supportAccess.end')}
        cancelLabel={t('common.cancel')}
        onClose={() => setGrantToEnd(null)}
        onConfirm={() => {
          const grant = grantToEnd();
          if (grant && !saving())
            update(
              () => SupportAccessService.end(props.organization.id, grant.id),
              'organization.supportAccess.endSuccess',
              grant
            );
        }}
      />
    </>
  );
};

import { Component, createSignal, Show } from 'solid-js';
import { useNavigate } from '@solidjs/router';
import {
  Button,
  FormItem,
  Modal,
  SectionCard,
  useToast,
} from '@castmill/ui-common';

import { OrganizationsService } from '../../services/organizations.service';
import { reloadAfterLeaving } from '../../utils/organization-membership';
import { pinAuthSession } from '../../components/auth-session';
import { useI18n } from '../../i18n';
import { useOrganizationConfirmation } from '../../hooks/useOrganizationConfirmation';
import styles from './delete-organization.module.scss';

interface DeleteOrganizationProps {
  organizationId: string;
  organizationName: string;
}

/**
 * Deletes the organization for good. The admin must type the organization's
 * name, which the server checks too.
 */
export const DeleteOrganization: Component<DeleteOrganizationProps> = (
  props
) => {
  const { t } = useI18n();
  const toast = useToast();
  const navigate = useNavigate();

  // Pins the organization the dialog was opened for: the selected
  // organization can change before the deletion finishes (the server tells
  // this dashboard the membership ended before it answers the request).
  const confirmation = useOrganizationConfirmation(() => ({
    id: props.organizationId,
    name: props.organizationName,
  }));
  const organization = () => confirmation.target()?.organization;
  const [typedName, setTypedName] = createSignal('');
  const [deleting, setDeleting] = createSignal(false);

  const nameMatches = () => typedName() === organization()?.name;

  const open = () => {
    setTypedName('');
    confirmation.open(true);
  };

  const close = () => {
    confirmation.close();
    setTypedName('');
  };

  const errorMessage = (error: unknown) => {
    switch ((error as { code?: string })?.code) {
      case 'has_child_organizations':
        return t('organization.delete.errorChildren');
      case 'confirmation_mismatch':
        return t('organization.delete.errorName');
      default:
        return t('organization.delete.errorGeneric');
    }
  };

  // After the organization is gone: reload the user's organizations and
  // leave its pages. If reloading fails, the deleted organization is dropped.
  const leaveDeletedOrganization = async (
    organizationId: string,
    sessionCurrent: () => boolean
  ) => {
    const organizations = await reloadAfterLeaving(
      organizationId,
      sessionCurrent
    );
    if (!organizations) return;
    const next = organizations[0];
    navigate(next ? `/org/${next.id}` : '/', { replace: true });
  };

  const handleDelete = async () => {
    const target = organization();
    if (!target || !nameMatches() || deleting()) return;
    setDeleting(true);
    const sessionCurrent = pinAuthSession();

    try {
      await OrganizationsService.deleteOrganization(target.id, typedName());
    } catch (error) {
      setDeleting(false);
      if (!sessionCurrent()) return;
      toast.error(errorMessage(error));
      return;
    }

    setDeleting(false);
    if (!sessionCurrent()) return;
    toast.success(t('organization.delete.deleted', { name: target.name }));
    close();
    await leaveDeletedOrganization(target.id, sessionCurrent);
  };

  return (
    <>
      <SectionCard
        class={styles.card}
        title={t('organization.delete.title')}
        description={t('organization.delete.description')}
      >
        <Button
          label={t('organization.delete.action')}
          color="danger"
          onClick={open}
        />
      </SectionCard>

      <Show when={organization()}>
        {(org) => (
          <Modal
            title={t('organization.delete.confirmTitle', {
              name: org().name,
            })}
            description={t('organization.delete.confirmDescription')}
            onCloseRequest={() => !deleting()}
            onClose={close}
          >
            <form
              class={styles.form}
              onSubmit={(e) => {
                e.preventDefault();
                handleDelete();
              }}
            >
              <ul class={styles.consequences}>
                <li>{t('organization.delete.consequenceContent')}</li>
                <li>{t('organization.delete.consequenceDevices')}</li>
                <li>{t('organization.delete.consequenceMembers')}</li>
              </ul>
              <FormItem
                label={t('organization.delete.typeName', {
                  name: org().name,
                })}
                id="delete-organization-name"
                value={typedName()}
                placeholder={org().name}
                autofocus
                onInput={(value) => setTypedName(String(value))}
              />
              <div class={styles.actions} data-modal-actions>
                <Button
                  type="submit"
                  color="danger"
                  label={
                    deleting()
                      ? t('organization.delete.deleting')
                      : t('organization.delete.confirmAction')
                  }
                  disabled={!nameMatches() || deleting()}
                />
                <Button
                  label={t('common.cancel')}
                  onClick={close}
                  disabled={deleting()}
                />
              </div>
            </form>
          </Modal>
        )}
      </Show>
    </>
  );
};

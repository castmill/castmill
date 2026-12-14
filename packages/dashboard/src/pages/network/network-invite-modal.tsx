/**
 * Invites a user to an organization of the network, with any organization
 * role (core or addon). Network admins pick the organization; network
 * managers invite from an organization they onboard.
 */
import { Component, Show, createResource, createSignal } from 'solid-js';
import {
  Button,
  ComboBox,
  Dropdown,
  FormItem,
  Modal,
  useToast,
} from '@castmill/ui-common';
import { NetworkService, Organization } from '../../services/network.service';
import { useDialogSession } from '../../hooks/useDialogSession';
import { store } from '../../store/store';
import { useI18n } from '../../i18n';
import { organizationRoleItems } from '../../utils/organization-roles';
import styles from './network.module.scss';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const NetworkInviteModal: Component<{
  /** Invite to this organization instead of letting the user pick one. */
  organization?: Organization;
  onClose: () => void;
  onInvited?: () => void;
}> = (props) => {
  const { t } = useI18n();
  const toast = useToast();
  const [email, setEmail] = createSignal('');
  const [selectedOrg, setSelectedOrg] = createSignal<Organization | undefined>(
    props.organization
  );
  const [role, setRole] = createSignal('admin');
  const [inviting, setInviting] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  // Ends when this modal closes, so a late response cannot close the modal
  // opened since.
  const modal = useDialogSession();
  // Network staff may belong to no organization, so the addon roles come
  // from the network, not from the selected organization's permissions.
  const [roleCatalog] = createResource(async () => {
    try {
      return await NetworkService.listRoles();
    } catch (err) {
      console.error('Failed to fetch the organization roles:', err);
      return undefined;
    }
  });

  const fetchOrganizations = async (
    page: number,
    pageSize: number,
    search: string
  ): Promise<{ count: number; data: Organization[] }> => {
    try {
      const result = await NetworkService.listOrganizations({
        page,
        pageSize,
        search,
      });
      return { count: result.pagination.total_count, data: result.data };
    } catch (err) {
      console.error('Failed to fetch organizations for invite:', err);
      return { count: 0, data: [] };
    }
  };

  const invite = async () => {
    const org = selectedOrg();
    if (!email().trim() || !org) {
      setError(t('network.users.inviteEmailRequired'));
      return;
    }
    if (!EMAIL_PATTERN.test(email())) {
      setError(t('network.users.inviteEmailInvalid'));
      return;
    }

    const isCurrent = modal.begin();
    setInviting(true);
    setError(null);
    try {
      await NetworkService.inviteUserToOrganization(org.id, email(), role());
      toast.success(t('network.users.inviteSuccess'));
      props.onInvited?.();
      if (isCurrent()) props.onClose();
    } catch (err) {
      console.error('Failed to invite user:', err);
      const message =
        err instanceof Error ? err.message : t('network.users.inviteError');
      setError(message);
      toast.error(message);
    } finally {
      setInviting(false);
    }
  };

  return (
    <Modal
      title={t('network.users.inviteModalTitle')}
      description={
        props.organization
          ? t('network.organizations.inviteDescription', {
              name: props.organization.name,
            })
          : t('network.users.inviteDescription')
      }
      onClose={props.onClose}
    >
      <div class={styles['invite-form']}>
        <Show when={!props.organization}>
          <ComboBox<Organization>
            closeLabel={t('common.close')}
            id="invite-org-selector"
            label={t('network.users.selectOrganization')}
            placeholder={t('network.users.selectOrganizationPlaceholder')}
            value={selectedOrg()}
            fetchItems={fetchOrganizations}
            renderItem={(org: Organization) => (
              <div class={styles['org-combobox-item']}>
                <div class={styles['org-name']}>{org.name}</div>
              </div>
            )}
            onSelect={(org: Organization) => setSelectedOrg(org)}
            clearable={true}
            clearLabel={t('common.clear')}
            onClear={() => setSelectedOrg(undefined)}
          />
        </Show>

        <FormItem
          label={t('network.users.inviteEmailLabel')}
          id="invite-email"
          value={email()}
          placeholder={t('network.users.inviteEmailPlaceholder')}
          type="email"
          onInput={(value) => setEmail(String(value))}
        />

        <Dropdown
          id="invite-role"
          name="role"
          label={t('network.users.roleLabel')}
          items={organizationRoleItems(
            t,
            roleCatalog()?.addon_roles ?? store.permissions?.addonRoles
          )}
          defaultValue={role()}
          onSelectChange={(value: string | null) => {
            if (value) setRole(value);
          }}
        />

        <Show when={error()}>
          <div class={styles['error-message']}>{error()}</div>
        </Show>

        <div class={styles['modal-actions']} data-modal-actions>
          <Button
            label={
              inviting() ? t('common.sending') : t('network.users.sendInvite')
            }
            onClick={invite}
            disabled={inviting() || !email().trim() || !selectedOrg()}
            color="success"
          />
          <Button
            label={t('common.cancel')}
            onClick={props.onClose}
            color="secondary"
          />
        </div>
      </div>
    </Modal>
  );
};

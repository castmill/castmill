import {
  Button,
  IconButton,
  Modal,
  TableView,
  FetchDataOptions,
  ConfirmDialog,
  TableViewRef,
  Timestamp,
  HttpError,
  useToast,
  Dropdown,
  tableCardLabels,
} from '@castmill/ui-common';
import { store, setStore } from '../../store/store';
import { isNetworkStaff } from '../../utils/network-staff';
import { organizationRoleItems } from '../../utils/organization-roles';
import { PermissionButton } from '../../components/permission-button/permission-button';
import { usePermissions } from '../../hooks/usePermissions';
import {
  BsCheckLg,
  BsClockHistory,
  BsPersonCheck,
  BsXCircle,
} from 'solid-icons/bs';
import { AiOutlineDelete } from 'solid-icons/ai';
import {
  memberCard,
  memberDisplayName,
} from '../../components/entity-cards/member-card';
import {
  createComputed,
  createEffect,
  createMemo,
  createSignal,
  on,
  Show,
} from 'solid-js';
import { User } from '../../interfaces/user.interface';
import { OrganizationsService } from '../../services/organizations.service';
import { OrganizationInviteForm } from './organization-invite-form';
import { QuotaIndicator } from '../../components/quota-indicator';
import { QuotasService, ResourceQuota } from '../../services/quotas.service';
import { OrganizationRole } from '../../types/organization-role.type';
import { useI18n } from '../../i18n';
import { getUser } from '../../components/auth';
import { useNavigate } from '@solidjs/router';
import styles from './organization-page.module.scss';
import {
  SupportAccessService,
  SupportAccessOverview,
  SupportGrant,
} from '../../services/support-access.service';
import { SupportBadge } from '../../components/support-access/support-badge';
import { SupportExtendForm } from '../../components/support-access/support-extend-form';
import supportStyles from '../../components/support-access/support-access.module.scss';
import { supportAccessErrorMessage } from '../../utils/support-access';
import { useDialogSession } from '../../hooks/useDialogSession';
import { reloadAfterLeaving } from '../../utils/organization-membership';
import { pinAuthSession } from '../../components/auth-session';
import {
  type OrganizationConfirmationTarget,
  useOrganizationConfirmation,
} from '../../hooks/useOrganizationConfirmation';

type MemberRow = {
  user: User;
  user_id: string;
  role: string;
  expires_at?: string | null;
  /** Network staff with time-limited support access. */
  support?: boolean;
  support_grant_id?: string | null;
};

const [data, setData] = createSignal<MemberRow[]>([], {
  equals: false,
});

const [selectedMembers, setSelectedMembers] = createSignal(new Set<string>());
const [selectedMembersMap, setSelectedMembersMap] = createSignal(
  new Map<string, { user: User; user_id: string }>()
);

const onRowSelect = (rowsSelected: Set<string>) => {
  const previousSelection = selectedMembers();
  setSelectedMembers(rowsSelected);

  // Update the map: remove deselected items, add newly selected items
  const newMap = new Map(selectedMembersMap());

  // Remove deselected members
  previousSelection.forEach((id) => {
    if (!rowsSelected.has(id)) {
      newMap.delete(id);
    }
  });

  // Add newly selected members from current data
  rowsSelected.forEach((memberId) => {
    if (!newMap.has(memberId)) {
      const member = data().find((d) => d.user_id === memberId);
      if (member) {
        newMap.set(memberId, member);
      }
    }
  });

  setSelectedMembersMap(newMap);
};

const itemsPerPage = 10;

export const OrganizationMembersView = (props: {
  organizationId: string;
  organizationName: string;
  onRemove: (member: User) => void;
}) => {
  const { t, tp } = useI18n();
  const cardLabels = tableCardLabels(t);
  const { canPerformAction } = usePermissions();
  const toast = useToast();
  const navigate = useNavigate();
  const resolveRemoveMemberError = (error: unknown) => {
    if (error instanceof HttpError) {
      switch (error.status) {
        case 422:
          // Check if it's the specific error message for last organization
          if (error.message === 'cannot_remove_user_from_last_organization') {
            return t(
              'organization.errors.cannotRemoveUserFromLastOrganization'
            );
          }
          return t('organization.errors.cannotRemoveLastAdmin');
        case 404:
          return t('errors.generic');
        default:
          return error.message;
      }
    }

    const message = (error as Error)?.message ?? t('errors.generic');
    if (message === 'cannot_remove_last_organization_admin') {
      return t('organization.errors.cannotRemoveLastAdmin');
    }
    if (message === 'cannot_remove_user_from_last_organization') {
      return t('organization.errors.cannotRemoveUserFromLastOrganization');
    }
    return message;
  };

  const currentUser = getUser();

  // Every dialog pins the organization it was opened for: the selected
  // organization (and so these props) can change while it is open.
  const organization = () => ({
    id: props.organizationId,
    name: props.organizationName,
  });
  const invitation = useOrganizationConfirmation(organization);
  const memberRemoval = useOrganizationConfirmation<User>(organization);
  const membersRemoval =
    useOrganizationConfirmation<{ id: string; name: string }[]>(organization);
  const grantEnd = useOrganizationConfirmation<SupportGrant>(organization);
  // The leaving member's id.
  const leaveWarning = useOrganizationConfirmation<string>(organization);

  // Support access of network staff: active grants and what the user may
  // do with them (extend, end, make permanent).
  const [support, setSupport] = createSignal<SupportAccessOverview | null>(
    null
  );
  // The limits are those of the grant's organization, which the overview
  // stops holding once another organization is selected.
  const grantExtension = useOrganizationConfirmation<{
    grant: SupportGrant;
    limits: SupportAccessOverview['limits'];
  }>(organization);
  const grantConversion =
    useOrganizationConfirmation<SupportGrant>(organization);
  const [convertRole, setConvertRole] = createSignal('member');
  const [savingGrant, setSavingGrant] = createSignal(false);
  // A grant dialog's session ends when it closes or shows another grant.
  const grantDialog = useDialogSession(() => [
    grantExtension.target(),
    grantConversion.target(),
    grantEnd.target(),
  ]);

  const grantFor = (item: MemberRow) =>
    item.support
      ? support()?.active.find((grant) => grant.id === item.support_grant_id)
      : undefined;
  const supportAllows = (
    item: MemberRow,
    action: keyof SupportAccessOverview['permissions']
  ) => !!grantFor(item) && !!support()?.permissions[action];

  // Each loader keeps only its latest response for the organization shown:
  // the view stays mounted when the user switches organizations.
  // Returns a `begin()` whose check turns false once a newer request starts,
  // the organization changes or the view unmounts.
  const latestRequests = () => {
    const requests = useDialogSession(() => props.organizationId);
    return () => {
      requests.end();
      return requests.begin();
    };
  };
  const beginSupportRequest = latestRequests();
  const beginUsersQuotaRequest = latestRequests();
  const beginMembersRequest = latestRequests();

  const loadSupport = async () => {
    const isCurrent = beginSupportRequest();
    let overview: SupportAccessOverview | null;
    try {
      overview = await SupportAccessService.get(props.organizationId);
    } catch {
      overview = null;
    }
    if (isCurrent()) setSupport(overview);
  };

  // Runs a support grant change, then reloads the members.
  const updateGrant = async (
    change: () => Promise<unknown>,
    successKey: string,
    grant: SupportGrant
  ) => {
    const isCurrent = grantDialog.begin();
    setSavingGrant(true);
    try {
      await change();
      toast.success(t(successKey, { name: grant.user_name ?? '' }));
      // Leave a dialog opened since then (and its input) alone.
      if (isCurrent()) {
        grantExtension.close();
        grantConversion.close();
        grantEnd.close();
      }
      refreshData();
    } catch (error) {
      toast.error(supportAccessErrorMessage(t, error));
    } finally {
      setSavingGrant(false);
    }
  };

  // A memo: addon roles arrive with the permissions, which can load after
  // this view mounts.
  const roleItems = createMemo(() =>
    organizationRoleItems(t, store.permissions?.addonRoles)
  );

  // Members whose role change is in flight: their dropdown is disabled, so
  // two unordered requests cannot leave a role other than the one shown.
  const [savingRoles, setSavingRoles] = createSignal<ReadonlySet<string>>(
    new Set()
  );
  const setSavingRole = (memberId: string, saving: boolean) =>
    setSavingRoles((current) => {
      const next = new Set(current);
      if (saving) next.add(memberId);
      else next.delete(memberId);
      return next;
    });

  const handleRoleChange = async (
    memberId: string,
    memberName: string,
    newRole: string | null
  ) => {
    if (!newRole || savingRoles().has(memberId)) return;

    if (!canPerformAction('organizations', 'update')) {
      toast.error(
        t('permissions.noUpdateOrganizations') ||
          "You don't have permission to update member roles"
      );
      return;
    }

    setSavingRole(memberId, true);
    try {
      await OrganizationsService.updateMemberRole(
        props.organizationId,
        memberId,
        newRole as OrganizationRole
      );

      refreshData();
      toast.success(
        t('organization.messages.roleUpdated', { name: memberName })
      );
    } catch (error) {
      const errorMessage =
        error instanceof HttpError
          ? error.message
          : t('organization.errors.updateRoleFailed');
      toast.error(errorMessage);
    } finally {
      setSavingRole(memberId, false);
    }
  };

  const currentMembership = createMemo(() => {
    if (!currentUser?.id) {
      return undefined;
    }
    return data().find((entry) => entry.user_id === currentUser.id);
  });

  const canLeaveOrganization = createMemo(() => {
    const membership = currentMembership();
    if (!membership) {
      return false;
    }

    // Non-admins can always leave (assuming there's at least one admin)
    if (membership.role !== 'admin') {
      return true;
    }

    // Keep a permanent admin after temporary access ends.
    return data().some(
      (entry) =>
        entry.user_id !== currentUser?.id &&
        entry.role === 'admin' &&
        !entry.expires_at
    );
  });

  const memberName = (item: any) => memberDisplayName(t, item, currentUser?.id);

  const memberRole = (item: any) => {
    const isCurrentUser = item.user_id === currentUser?.id;
    const canUpdate = canPerformAction('organizations', 'update');

    const roleLabel = () =>
      roleItems().find((r) => r.value === item.role)?.name || item.role;

    // A support member's role is fixed by the grant.
    if (item.support) {
      return (
        <span class={styles.supportRole}>
          <span>{roleLabel()}</span>
          <SupportBadge expiresAt={item.expires_at} />
        </span>
      );
    }

    // Disable role change for current user or if no permission
    if (isCurrentUser || !canUpdate) {
      return <span>{roleLabel()}</span>;
    }

    return (
      <Dropdown
        label={t('common.role')}
        variant="inline"
        items={roleItems()}
        value={item.role}
        id={`member-role-${item.user_id}`}
        name="member_role"
        disabled={savingRoles().has(item.user_id)}
        onSelectChange={(value: string | null) =>
          handleRoleChange(item.user_id, item.user.name, value)
        }
      />
    );
  };

  const columns = () => [
    {
      key: 'user.name',
      title: () => t('common.name'),
      sortable: true,
      render: memberName,
    },
    {
      key: 'role',
      title: () => t('common.role'),
      sortable: true,
      render: memberRole,
    },
    {
      key: 'expires_at',
      title: () => t('organization.accessExpiresAt'),
      render: (item: { expires_at?: string | null }) =>
        item.expires_at ? (
          <Timestamp value={item.expires_at} mode="relative" />
        ) : (
          t('organization.accessUnlimited')
        ),
    },
    {
      key: 'inserted_at',
      title: () => t('common.insertedAt'),
      sortable: true,
      render: (item: any) => (
        <Timestamp value={item.inserted_at} mode="relative" />
      ),
    },
  ];

  // Member rows are typed as users by TableView.
  const actions = [
    {
      icon: BsClockHistory,
      label: t('organization.supportAccess.extend'),
      hidden: (item: any) => !supportAllows(item, 'extend'),
      handler: (item: any) =>
        grantExtension.open({
          grant: grantFor(item)!,
          limits: support()!.limits,
        }),
    },
    {
      icon: BsPersonCheck,
      label: t('organization.supportAccess.makePermanent'),
      hidden: (item: any) => !supportAllows(item, 'convert'),
      handler: (item: any) => {
        setConvertRole('member');
        grantConversion.open(grantFor(item)!);
      },
    },
    {
      icon: BsXCircle,
      label: t('organization.supportAccess.end'),
      hidden: (item: any) =>
        // The support person leaves with "Leave organization" below.
        item.user_id === currentUser?.id || !supportAllows(item, 'end'),
      handler: (item: any) => grantEnd.open(grantFor(item)!),
    },
    {
      icon: AiOutlineDelete,
      // Support access ends with "End access" instead.
      hidden: (item: any) => !!item.support,
      handler: (item: any) => {
        if (!canPerformAction('organizations', 'delete')) {
          toast.error(
            t('permissions.noDeleteOrganizations') ||
              "You don't have permission to remove organization members"
          );
          return;
        }
        memberRemoval.open(item.user);
      },
      label: t('common.remove'),
    },
  ];

  const fetchData = async (opts: FetchDataOptions) => {
    const isCurrent = beginMembersRequest();
    const result = await OrganizationsService.fetchMembers(
      props.organizationId,
      opts
    );
    if (isCurrent()) setData(result.data);
    return result;
  };

  let tableViewRef: TableViewRef<string, User>;

  const setRef = (ref: TableViewRef<string, User>) => {
    tableViewRef = ref;
  };

  // The organization's users quota (members); invitations need room in it.
  const [usersQuota, setUsersQuota] = createSignal<ResourceQuota | null>(null);
  const membersFull = () => {
    const quota = usersQuota();
    return !!quota && quota.used >= quota.total;
  };

  const loadUsersQuota = async () => {
    const isCurrent = beginUsersQuotaRequest();
    let quota: ResourceQuota | null;
    try {
      const usage = await QuotasService.getQuotaUsage(props.organizationId);
      quota = usage?.users || null;
    } catch {
      quota = null;
    }
    if (isCurrent()) setUsersQuota(quota);
  };

  // Never show the previous organization's members, quota or grants.
  createComputed(
    on(
      () => props.organizationId,
      () => {
        setData([]);
        setUsersQuota(null);
        setSupport(null);
      },
      { defer: true }
    )
  );

  const refreshData = () => {
    if (tableViewRef) {
      tableViewRef.reloadData();
    }
    loadUsersQuota();
    loadSupport();
  };

  createEffect(() => {
    refreshData();
  });

  const confirmRemoveMemberFromOrganization = async () => {
    const target = memberRemoval.target();
    if (!target) {
      return;
    }
    const { organization, item: member } = target;

    try {
      await OrganizationsService.removeMemberFromOrganization(
        organization.id,
        member.id
      );

      refreshData();
      toast.success(
        t('organization.messages.memberRemoved', { name: member.name })
      );
      memberRemoval.close();
    } catch (error) {
      const errorMessage = resolveRemoveMemberError(error);
      toast.error(errorMessage);
    }
  };

  const confirmRemoveMultipleMembersFromOrganization = async () => {
    const target = membersRemoval.target();
    if (!target) {
      return;
    }

    try {
      await Promise.all(
        target.item.map((member) =>
          OrganizationsService.removeMemberFromOrganization(
            target.organization.id,
            member.id
          )
        )
      );

      refreshData();
      toast.success(t('organization.messages.membersRemoved'));
      membersRemoval.close();
      setSelectedMembersMap(new Map());
    } catch (error) {
      const errorMessage = resolveRemoveMemberError(error);
      toast.error(errorMessage);
    }
  };

  const handleLeaveOrganizationClick = () => {
    const membership = currentMembership();
    if (!membership) {
      return;
    }
    // Check if this is the user's last organization
    const totalOrganizations = store.organizations.data.length;

    // Ending support access never deletes the account.
    if (totalOrganizations <= 1 && !membership.support) {
      // Show warning dialog - this will effectively delete the account
      leaveWarning.open(membership.user_id);
    } else {
      // Safe to leave - user has other organizations
      leaveOrganization({
        organization: organization(),
        item: membership.user_id,
      });
    }
  };

  const leaveOrganization = async ({
    organization,
    item: userId,
  }: OrganizationConfirmationTarget<string>) => {
    const sessionCurrent = pinAuthSession();
    try {
      await OrganizationsService.removeMemberFromOrganization(
        organization.id,
        userId
      );
      // Signed out (or in as someone else) meanwhile: nothing left to do.
      if (!sessionCurrent()) return;

      toast.success(
        t('organization.messages.leftOrganization', {
          name: organization.name,
        })
      );

      // Reload organizations to get updated list
      const user = getUser();
      if (!user?.id) {
        // Shouldn't happen, but handle gracefully
        navigate('/login', { replace: true });
        return;
      }

      const updatedOrganizations = await reloadAfterLeaving(
        organization.id,
        sessionCurrent
      );
      if (!updatedOrganizations) return;

      // Navigate to another organization or login page
      if (updatedOrganizations.length > 0) {
        // Navigate to the first available organization
        const nextOrg = updatedOrganizations[0];
        navigate(`/org/${nextOrg.id}`, { replace: true });
      } else if (isNetworkStaff()) {
        // Network staff keep working from the network's organizations.
        navigate('/network/organizations', { replace: true });
      } else {
        // User has no organizations left - redirect to login with message
        toast.info(t('organization.messages.noOrganizationsRemaining'));
        navigate('/login', { replace: true });
      }
    } catch (error) {
      if (!sessionCurrent()) return;
      const errorMessage = resolveRemoveMemberError(error);
      toast.error(errorMessage);
    }
  };

  return (
    <>
      <Show when={invitation.target()}>
        {(target) => (
          <Modal
            title={t('organization.inviteMember')}
            description={`Add a new member to the organization ${target().organization.name}`}
            onClose={invitation.close}
          >
            <OrganizationInviteForm
              organizationId={target().organization.id}
              onSubmit={async (email, role, membershipDurationSeconds) => {
                try {
                  await OrganizationsService.inviteUser(
                    target().organization.id,
                    email,
                    role,
                    membershipDurationSeconds
                  );

                  refreshData();
                  toast.success(
                    t('organization.messages.invitationSent', { email })
                  );
                  invitation.close();
                } catch (error) {
                  if (error instanceof HttpError) {
                    const normalizedMessage =
                      error.message === 'role: is invalid'
                        ? t('organization.errors.invalidRole')
                        : error.message === 'invitation_busy'
                          ? t('organization.errors.invitationBusy', { email })
                          : error.message === 'quota_exceeded'
                            ? t('organization.errors.membersQuotaExceeded')
                            : error.message;

                    toast.error(normalizedMessage);
                    return;
                  }

                  toast.error((error as Error).message);
                }
              }}
            />
          </Modal>
        )}
      </Show>

      <ConfirmDialog
        show={!!memberRemoval.target()}
        title={t('organization.dialogs.removeMemberTitle')}
        message={t('organization.dialogs.removeMemberMessage', {
          name: memberRemoval.target()?.item.name || '',
        })}
        onClose={memberRemoval.close}
        onConfirm={confirmRemoveMemberFromOrganization}
      />

      <ConfirmDialog
        show={!!membersRemoval.target()}
        title={t('organization.dialogs.removeMembersTitle')}
        message={t('organization.dialogs.removeMembersMessage')}
        onClose={membersRemoval.close}
        onConfirm={confirmRemoveMultipleMembersFromOrganization}
      >
        <div style="margin: 1.5em; line-height: 1.5em;">
          {(membersRemoval.target()?.item ?? [])
            .filter((member) => member.name)
            .map((member) => {
              return <div>{`- ${member.name}`}</div>;
            })}
        </div>
      </ConfirmDialog>

      <TableView
        title=""
        resource="users"
        fetchData={fetchData}
        ref={setRef}
        toolbar={{
          searchPlaceholder: t('common.search'),
          mainAction: (
            <div class={styles['invite-action']}>
              <Show when={usersQuota()}>
                {(quota) => (
                  <QuotaIndicator
                    used={quota().used}
                    total={quota().total}
                    resourceName={t('usage.resources.users')}
                    compact
                  />
                )}
              </Show>
              <PermissionButton
                resource="organizations"
                action="create"
                label={() => t('organization.inviteMember')}
                onClick={() => invitation.open(true)}
                icon={BsCheckLg}
                color="primary"
                forceDisabled={membersFull()}
                title={
                  membersFull()
                    ? t('organization.errors.membersQuotaExceeded')
                    : undefined
                }
              />
            </div>
          ),
        }}
        selectionHint={t('common.selectionHint')}
        selectionLabel={t('common.selectionCount')}
        selectionActions={({ count, clear }) => (
          <button
            class="selection-action-btn danger"
            disabled={!canPerformAction('organizations', 'delete')}
            onClick={() =>
              membersRemoval.open(
                Array.from(selectedMembers()).map((id) => ({
                  id,
                  name: selectedMembersMap().get(id)?.user.name ?? '',
                }))
              )
            }
          >
            <AiOutlineDelete />
            {t('common.remove')}
          </button>
        )}
        table={{
          columns,
          actions,
          actionsLabel: t('common.actions'),
          onRowSelect,
          cardLayout: true,
          cardLabels,
          card: memberCard({
            t,
            currentUserId: currentUser?.id,
            role: memberRole,
          }),
        }}
        pagination={{ itemsPerPage }}
        itemIdKey="user_id"
      ></TableView>

      <Show when={currentMembership()}>
        <div class={styles.leaveOrganizationPanel}>
          <div class={styles.leaveOrganizationContent}>
            <h4>{t('organization.leaveOrganizationTitle')}</h4>
            <p>{t('organization.leaveOrganizationDescription')}</p>
            <Show when={!canLeaveOrganization()}>
              <p class={styles.leaveOrganizationWarning}>
                {t('organization.leaveOrganizationLastAdminWarning')}
              </p>
            </Show>
          </div>
          <Button
            label={t('organization.leaveOrganizationAction')}
            color="danger"
            onClick={handleLeaveOrganizationClick}
            disabled={!canLeaveOrganization()}
          />
        </div>
      </Show>

      <Show when={grantExtension.target()}>
        {(target) => (
          <Modal
            title={t('organization.supportAccess.extendTitle')}
            description={t('organization.supportAccess.extendDescription', {
              name: target().item.grant.user_name ?? '',
              max: tp(
                'organization.supportAccess.days',
                target().item.limits.max_days
              ),
            })}
            onClose={grantExtension.close}
          >
            <SupportExtendForm
              limits={target().item.limits}
              saving={savingGrant()}
              onCancel={grantExtension.close}
              onExtend={(days) =>
                updateGrant(
                  () =>
                    SupportAccessService.extend(
                      target().organization.id,
                      target().item.grant.id,
                      days
                    ),
                  'organization.supportAccess.extendSuccess',
                  target().item.grant
                )
              }
            />
          </Modal>
        )}
      </Show>

      <Show when={grantConversion.target()}>
        {(target) => (
          <Modal
            title={t('organization.supportAccess.makePermanentTitle')}
            description={t(
              'organization.supportAccess.makePermanentDescription',
              { name: target().item.user_name ?? '' }
            )}
            onClose={grantConversion.close}
          >
            <div class={supportStyles.form}>
              <Dropdown
                id="support-convert-role"
                name="support_convert_role"
                label={t('common.role')}
                items={roleItems()}
                value={convertRole()}
                onSelectChange={(value: string | null) => {
                  if (value) setConvertRole(value);
                }}
              />
              <div class={supportStyles.actions} data-modal-actions>
                <Button
                  label={t('organization.supportAccess.makePermanent')}
                  color="success"
                  disabled={savingGrant()}
                  onClick={() =>
                    updateGrant(
                      () =>
                        SupportAccessService.convert(
                          target().organization.id,
                          target().item.id,
                          convertRole()
                        ),
                      'organization.supportAccess.makePermanentSuccess',
                      target().item
                    )
                  }
                />
                <Button
                  label={t('common.cancel')}
                  color="secondary"
                  onClick={grantConversion.close}
                />
              </div>
            </div>
          </Modal>
        )}
      </Show>

      <ConfirmDialog
        show={!!grantEnd.target()}
        title={t('organization.supportAccess.endTitle')}
        message={t('organization.supportAccess.endConfirmation', {
          name: grantEnd.target()?.item.user_name ?? '',
        })}
        confirmLabel={t('organization.supportAccess.end')}
        cancelLabel={t('common.cancel')}
        onClose={grantEnd.close}
        onConfirm={() => {
          const target = grantEnd.target();
          if (target && !savingGrant())
            updateGrant(
              () =>
                SupportAccessService.end(
                  target.organization.id,
                  target.item.id
                ),
              'organization.supportAccess.endSuccess',
              target.item
            );
        }}
      />

      <ConfirmDialog
        show={!!leaveWarning.target()}
        title={t('organization.leaveLastOrganizationWarningTitle')}
        message={t('organization.leaveLastOrganizationWarningMessage')}
        onClose={leaveWarning.close}
        onConfirm={() => {
          const target = leaveWarning.target();
          leaveWarning.close();
          if (target) leaveOrganization(target);
        }}
      />
    </>
  );
};

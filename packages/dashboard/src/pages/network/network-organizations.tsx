/**
 * Network Organizations page — create, list, block/unblock, delete organizations.
 */
import { Component, Show, createSignal, onMount } from 'solid-js';
import {
  Button,
  Dropdown,
  FormItem,
  useToast,
  ToolBar,
  ConfirmDialog,
  Pagination,
  Modal,
  Table,
  type Column,
  type TableAction,
  type TableCardContent,
  tableCardLabels,
  EntityCardIcon,
} from '@castmill/ui-common';
import { NetworkService, Organization } from '../../services/network.service';
import { store } from '../../store/store';
import { useI18n } from '../../i18n';
import {
  BsPlusLg,
  BsTrash,
  BsSlashCircle,
  BsUnlock,
  BsSliders,
  BsBoxArrowInRight,
  BsBuilding,
  BsShieldCheck,
  BsPersonPlus,
  BsLifePreserver,
} from 'solid-icons/bs';
import { reloadOrganizations } from '../../utils/organization-membership';
import {
  DEFAULT_SUPPORT_DAYS,
  supportDayItems,
} from '../../utils/support-access';
import { SupportBadge } from '../../components/support-access/support-badge';
import { SupportGrantsModal } from '../../components/support-access/support-grants-modal';
import { NetworkInviteModal } from './network-invite-modal';
import { OrganizationIntegrationSettings } from './organization-integration-settings';
import { useNetworkContext } from './network-context';
import styles from './network.module.scss';
import { networkEntityCardParts } from '../../components/entity-cards/network-entity-card';

// The creator's access to a new organization: support access for a number
// of days, or (network admins) none or permanent administrator.
type CreateAccess = 'none' | 'permanent' | `${number}`;

const NetworkOrganizations: Component = () => {
  const { t, tp } = useI18n();
  const toast = useToast();
  const cardLabels = tableCardLabels(t);
  const { stats, setStats } = useNetworkContext();

  // Organizations state
  const [organizations, setOrganizations] = createSignal<Organization[]>([]);
  const [orgSearch, setOrgSearch] = createSignal('');
  const [orgPage, setOrgPage] = createSignal(1);
  const [orgPageSize] = createSignal(10);
  const [orgTotalCount, setOrgTotalCount] = createSignal(0);
  const [orgTotalPages, setOrgTotalPages] = createSignal(0);
  const [loadingOrgs, setLoadingOrgs] = createSignal(false);

  // Delete state
  const [orgToDelete, setOrgToDelete] = createSignal<Organization | null>(null);

  // Block/unblock state
  const [orgToBlock, setOrgToBlock] = createSignal<Organization | null>(null);
  const [orgForSettings, setOrgForSettings] = createSignal<Organization | null>(
    null
  );
  const [orgToUnblock, setOrgToUnblock] = createSignal<Organization | null>(
    null
  );
  const [blockingOrg, setBlockingOrg] = createSignal(false);
  const [blockOrgReason, setBlockOrgReason] = createSignal('');

  // New organization form
  const [newOrgName, setNewOrgName] = createSignal('');
  const [creatingOrg, setCreatingOrg] = createSignal(false);
  const [createAccess, setCreateAccess] = createSignal<CreateAccess>(
    `${DEFAULT_SUPPORT_DAYS}`
  );
  const [confirmPermanentCreate, setConfirmPermanentCreate] =
    createSignal(false);
  const [joiningOrgId, setJoiningOrgId] = createSignal<string | null>(null);
  const [orgToJoin, setOrgToJoin] = createSignal<Organization | null>(null);
  const [joinDays, setJoinDays] = createSignal(DEFAULT_SUPPORT_DAYS);
  const [orgToJoinPermanently, setOrgToJoinPermanently] =
    createSignal<Organization | null>(null);
  const [orgToInvite, setOrgToInvite] = createSignal<Organization | null>(null);
  // Network admins manage everyone's support access, member or not.
  const [orgForSupport, setOrgForSupport] = createSignal<Organization | null>(
    null
  );

  // Network managers only see the organizations and work in them with
  // time-limited support access; the other actions are for admins.
  const isAdmin = () => store.network.isAdmin;

  // Network staff only work in organizations they belong to.
  const isMember = (orgId: string) =>
    store.organizations.data.some((org) => org.id === orgId);

  const createAccessItems = () => [
    ...supportDayItems(tp).map((item) => ({
      ...item,
      name: t('network.organizations.supportFor', { duration: item.name }),
    })),
    ...(isAdmin()
      ? [
          { name: t('network.organizations.accessNone'), value: 'none' },
          {
            name: t('network.organizations.accessPermanent'),
            value: 'permanent',
          },
        ]
      : []),
  ];

  // Selects the organization the user just joined, so the sidebar and
  // organization pages are available right away.
  const showMyOrganization = (selected: { id: string }) =>
    reloadOrganizations(selected.id);

  onMount(async () => {
    await loadOrganizations();
  });

  const loadOrganizations = async () => {
    setLoadingOrgs(true);
    try {
      const result = await NetworkService.listOrganizations({
        page: orgPage(),
        pageSize: orgPageSize(),
        search: orgSearch() || undefined,
      });
      setOrganizations(result.data);
      setOrgTotalCount(result.pagination.total_count);
      setOrgTotalPages(result.pagination.total_pages);
    } catch (err) {
      console.error('Failed to load organizations:', err);
      toast.error(t('network.organizations.loadError'));
    } finally {
      setLoadingOrgs(false);
    }
  };

  const handleOrgSearch = (value: string) => {
    setOrgSearch(value);
    setOrgPage(1);
    loadOrganizations();
  };

  const handleOrgPageChange = (page: number) => {
    setOrgPage(page);
    loadOrganizations();
  };

  const handleCreateOrganization = async () => {
    const orgName = newOrgName().trim();
    if (!orgName) {
      toast.error(t('network.organizations.nameRequired'));
      return;
    }

    const access = createAccess();
    if (access === 'permanent' && !confirmPermanentCreate()) {
      setConfirmPermanentCreate(true);
      return;
    }
    setConfirmPermanentCreate(false);

    setCreatingOrg(true);
    try {
      const join = access !== 'none';
      const organization = await NetworkService.createOrganization(orgName, {
        join: access === 'permanent',
        supportDays:
          join && access !== 'permanent' ? Number(access) : undefined,
      });
      setNewOrgName('');
      const currentStats = stats();
      if (currentStats) {
        setStats({
          ...currentStats,
          organizations_count: currentStats.organizations_count + 1,
        });
      }
      await loadOrganizations();
      if (join) await showMyOrganization(organization);
      toast.success(t('network.organizations.createSuccess'));
    } catch (err) {
      console.error('Failed to create organization:', err);
      toast.error(
        err instanceof Error
          ? err.message
          : t('network.organizations.createError')
      );
    } finally {
      setCreatingOrg(false);
    }
  };

  // Joins with support access for `days`, or (admins) permanently.
  const handleJoinOrganization = async (org: Organization, days?: number) => {
    setOrgToJoin(null);
    setOrgToJoinPermanently(null);
    setJoiningOrgId(org.id);
    try {
      await NetworkService.joinOrganization(org.id, days);
      await showMyOrganization(org);
      await loadOrganizations();
      toast.success(
        days
          ? t('network.organizations.joinTemporarySuccess', {
              name: org.name,
              duration: tp('organization.supportAccess.days', days),
            })
          : t('network.organizations.joinSuccess', { name: org.name })
      );
    } catch (err) {
      console.error('Failed to join organization:', err);
      toast.error(
        err instanceof Error
          ? err.message
          : t('network.organizations.joinError')
      );
    } finally {
      setJoiningOrgId(null);
    }
  };

  const handleDeleteOrganization = async () => {
    const org = orgToDelete();
    if (!org) return;

    try {
      await NetworkService.deleteOrganization(org.id);
      const currentStats = stats();
      if (currentStats) {
        setStats({
          ...currentStats,
          organizations_count: Math.max(
            0,
            currentStats.organizations_count - 1
          ),
        });
      }
      await loadOrganizations();
      toast.success(t('network.organizations.deleteSuccess'));
    } catch (err) {
      console.error('Failed to delete organization:', err);
      toast.error(
        err instanceof Error
          ? err.message
          : t('network.organizations.deleteError')
      );
    } finally {
      setOrgToDelete(null);
    }
  };

  const handleBlockOrganization = async () => {
    const org = orgToBlock();
    if (!org) return;

    setBlockingOrg(true);
    try {
      const result = await NetworkService.blockOrganization(
        org.id,
        blockOrgReason()
      );
      setOrganizations((orgs) =>
        orgs.map((o) =>
          o.id === org.id
            ? {
                ...o,
                blocked_at: result.organization.blocked_at,
                blocked_reason: result.organization.blocked_reason,
              }
            : o
        )
      );
      toast.success(t('network.organizations.blockSuccess'));
    } catch (err) {
      console.error('Failed to block organization:', err);
      toast.error(
        err instanceof Error
          ? err.message
          : t('network.organizations.blockError')
      );
    } finally {
      setBlockingOrg(false);
      setOrgToBlock(null);
      setBlockOrgReason('');
    }
  };

  const handleUnblockOrganization = async () => {
    const org = orgToUnblock();
    if (!org) return;

    setBlockingOrg(true);
    try {
      const result = await NetworkService.unblockOrganization(org.id);
      setOrganizations((orgs) =>
        orgs.map((o) =>
          o.id === org.id
            ? {
                ...o,
                blocked_at: result.organization.blocked_at,
                blocked_reason: result.organization.blocked_reason,
              }
            : o
        )
      );
      toast.success(t('network.organizations.unblockSuccess'));
    } catch (err) {
      console.error('Failed to unblock organization:', err);
      toast.error(
        err instanceof Error
          ? err.message
          : t('network.organizations.unblockError')
      );
    } finally {
      setBlockingOrg(false);
      setOrgToUnblock(null);
    }
  };

  // Compact mobile card: blocked status · created
  const orgCard = (org: Organization): TableCardContent => {
    const network = networkEntityCardParts(t, org);
    return {
      visual: <EntityCardIcon icon={BsBuilding} />,
      busy: joiningOrgId() === org.id,
      meta: [
        org.support_access && (
          <SupportBadge expiresAt={org.support_access.expires_at} />
        ),
        ...network.meta,
      ],
      footer: network.footer,
    };
  };

  const orgColumns = (): Column<string, Organization>[] => [
    { key: 'name', title: () => t('network.organizations.name') },
    {
      key: 'blocked_at',
      title: () => t('common.status'),
      render: (org) => (
        <Show
          when={org.blocked_at}
          fallback={
            <span class={styles['status-active']}>
              {t('network.status.active')}
            </span>
          }
        >
          <span
            class={styles['status-blocked']}
            title={org.blocked_reason || ''}
          >
            {t('network.status.blocked')}
          </span>
        </Show>
      ),
    },
    {
      key: 'support_access',
      title: () => t('network.organizations.yourAccess'),
      render: (org) => (
        <Show
          when={org.support_access}
          fallback={isMember(org.id) ? t('network.organizations.member') : ''}
        >
          {(access) => <SupportBadge expiresAt={access().expires_at} />}
        </Show>
      ),
    },
    {
      key: 'inserted_at',
      title: () => t('common.created'),
      render: (org) => new Date(org.inserted_at).toLocaleDateString(),
    },
  ];

  const orgActions = (): TableAction<Organization>[] => [
    {
      icon: BsBoxArrowInRight,
      label: () => t('network.organizations.joinTemporary'),
      hidden: (org) => isMember(org.id),
      disabled: () => joiningOrgId() !== null,
      handler: (org) => {
        setJoinDays(DEFAULT_SUPPORT_DAYS);
        setOrgToJoin(org);
      },
    },
    {
      icon: BsShieldCheck,
      label: () => t('network.organizations.joinPermanent'),
      hidden: (org) => !isAdmin() || isMember(org.id),
      disabled: () => joiningOrgId() !== null,
      handler: (org) => setOrgToJoinPermanently(org),
    },
    {
      icon: BsPersonPlus,
      label: () => t('network.users.inviteButton'),
      hidden: (org) => !(isAdmin() || org.can_onboard),
      handler: (org) => setOrgToInvite(org),
    },
    {
      icon: BsLifePreserver,
      label: () => t('organization.supportAccess.manage'),
      hidden: () => !isAdmin(),
      handler: (org) => setOrgForSupport(org),
    },
    {
      icon: BsSliders,
      label: () => t('network.organizations.integrationSettings.action'),
      hidden: () => !isAdmin(),
      handler: (org) => setOrgForSettings(org),
    },
    {
      icon: BsSlashCircle,
      label: () => t('network.organizations.block'),
      hidden: (org) => !isAdmin() || !!org.blocked_at,
      handler: (org) => setOrgToBlock(org),
    },
    {
      icon: BsUnlock,
      label: () => t('network.organizations.unblock'),
      hidden: (org) => !isAdmin() || !org.blocked_at,
      handler: (org) => setOrgToUnblock(org),
    },
    {
      icon: BsTrash,
      label: () => t('common.delete'),
      hidden: () => !isAdmin(),
      handler: (org) => setOrgToDelete(org),
    },
  ];

  return (
    <div class={styles['network-page']}>
      {/* Header */}
      <div class={styles['page-header']}>
        <div>
          <h1>{t('network.tabs.organizations')}</h1>
          <p class={styles['page-description']}>
            {t('pageDescriptions.networkOrganizations')}
          </p>
        </div>
      </div>

      {/* Create Organization Form */}
      <div class={styles['create-org-form']}>
        <h3>{t('network.organizations.createTitle')}</h3>
        <p>{t('network.organizations.createDescription')}</p>
        <div class={styles['create-org-row']}>
          <FormItem
            label={t('network.organizations.name')}
            id="new-org-name"
            value={newOrgName()}
            placeholder={t('network.organizations.namePlaceholder')}
            onInput={(value) => setNewOrgName(value as string)}
          />
          <Button
            label={creatingOrg() ? t('common.creating') : t('common.create')}
            onClick={handleCreateOrganization}
            disabled={creatingOrg() || !newOrgName().trim()}
            icon={BsPlusLg}
            color="primary"
          />
        </div>
        <div class={styles['create-org-access']}>
          <Dropdown
            id="new-org-access"
            name="new_org_access"
            label={t('network.organizations.myAccess')}
            items={createAccessItems()}
            value={createAccess()}
            onSelectChange={(value: string | null) => {
              if (value) setCreateAccess(value as CreateAccess);
            }}
          />
        </div>
      </div>

      {/* Organizations List */}
      <div class={styles['org-list']}>
        <ToolBar
          onSearch={handleOrgSearch}
          initialSearchText={orgSearch()}
          searchPlaceholder={t('common.search')}
        />

        <Show when={loadingOrgs()}>
          <div class={styles['loading-overlay']}>{t('common.loading')}</div>
        </Show>

        <Show
          when={organizations().length > 0}
          fallback={
            <div class={styles['empty-list']}>
              {orgSearch()
                ? t('network.organizations.noSearchResults')
                : t('network.organizations.noOrganizations')}
            </div>
          }
        >
          <Table<string, Organization>
            cardLayout
            cardLabels={cardLabels}
            hideCheckboxes
            card={orgCard}
            columns={orgColumns}
            data={organizations()}
            actions={orgActions}
            actionsLabel={() => t('common.actions')}
          />

          <Show when={orgTotalPages() > 1}>
            <div class={styles['pagination-container']}>
              <Pagination
                currentPage={orgPage()}
                totalItems={orgTotalCount()}
                itemsPerPage={orgPageSize()}
                onPageChange={handleOrgPageChange}
              />
              <span class={styles['pagination-info']}>
                {t('network.organizations.showingOf', {
                  showing: organizations().length,
                  total: orgTotalCount(),
                })}
              </span>
            </div>
          </Show>
        </Show>
      </div>

      {/* Delete Confirmation Modal */}
      <ConfirmDialog
        show={!!orgToDelete()}
        title={t('network.organizations.deleteTitle')}
        message={t('network.organizations.deleteConfirmation', {
          name: orgToDelete()?.name || '',
        })}
        onConfirm={handleDeleteOrganization}
        onClose={() => setOrgToDelete(null)}
      />

      {/* Block Organization Modal */}
      <Show when={orgToBlock()}>
        <Modal
          title={t('network.organizations.blockTitle')}
          description={t('network.organizations.blockConfirmation', {
            name: orgToBlock()?.name || '',
          })}
          onClose={() => {
            setOrgToBlock(null);
            setBlockOrgReason('');
          }}
        >
          <div class={styles['block-form']}>
            <FormItem
              label={t('network.blockReason')}
              id="block-org-reason"
              value={blockOrgReason()}
              placeholder={t('network.blockReasonPlaceholder')}
              onInput={(value) => setBlockOrgReason(value as string)}
            />
            <div class={styles['modal-actions']} data-modal-actions>
              <Button
                label={
                  blockingOrg()
                    ? t('common.blocking')
                    : t('network.organizations.block')
                }
                onClick={handleBlockOrganization}
                disabled={blockingOrg()}
                color="warning"
              />
              <Button
                label={t('common.cancel')}
                onClick={() => {
                  setOrgToBlock(null);
                  setBlockOrgReason('');
                }}
              />
            </div>
          </div>
        </Modal>
      </Show>

      <Show when={orgForSettings()}>
        {(organization) => (
          <OrganizationIntegrationSettings
            organization={organization()}
            onClose={() => setOrgForSettings(null)}
          />
        )}
      </Show>

      {/* Join temporarily: pick the duration of the support access */}
      <Show when={orgToJoin()}>
        {(org) => (
          <Modal
            title={t('network.organizations.joinTemporaryTitle')}
            description={t('network.organizations.joinTemporaryDescription', {
              name: org().name,
            })}
            onClose={() => setOrgToJoin(null)}
          >
            <div class={styles['block-form']}>
              <Dropdown
                id="join-days"
                name="join_days"
                label={t('organization.supportAccess.duration')}
                items={supportDayItems(tp)}
                value={String(joinDays())}
                onSelectChange={(value: string | null) => {
                  if (value) setJoinDays(Number(value));
                }}
              />
              <div class={styles['modal-actions']} data-modal-actions>
                <Button
                  label={t('network.organizations.join')}
                  onClick={() => handleJoinOrganization(org(), joinDays())}
                  disabled={joiningOrgId() !== null}
                  color="success"
                />
                <Button
                  label={t('common.cancel')}
                  onClick={() => setOrgToJoin(null)}
                  color="secondary"
                />
              </div>
            </div>
          </Modal>
        )}
      </Show>

      {/* Permanent administrator: network admins only, after a confirm */}
      <ConfirmDialog
        show={!!orgToJoinPermanently()}
        title={t('network.organizations.joinPermanentTitle')}
        message={t('network.organizations.joinPermanentConfirmation', {
          name: orgToJoinPermanently()?.name || '',
        })}
        confirmLabel={t('network.organizations.joinPermanent')}
        cancelLabel={t('common.cancel')}
        onConfirm={() => handleJoinOrganization(orgToJoinPermanently()!)}
        onClose={() => setOrgToJoinPermanently(null)}
      />
      <ConfirmDialog
        show={confirmPermanentCreate()}
        title={t('network.organizations.joinPermanentTitle')}
        message={t('network.organizations.joinPermanentConfirmation', {
          name: newOrgName().trim(),
        })}
        confirmLabel={t('network.organizations.joinPermanent')}
        cancelLabel={t('common.cancel')}
        onConfirm={handleCreateOrganization}
        onClose={() => setConfirmPermanentCreate(false)}
      />

      <Show when={orgToInvite()}>
        {(org) => (
          <NetworkInviteModal
            organization={org()}
            onClose={() => setOrgToInvite(null)}
          />
        )}
      </Show>

      <Show when={orgForSupport()}>
        {(org) => (
          <SupportGrantsModal
            organization={org()}
            onClose={() => setOrgForSupport(null)}
            onChange={loadOrganizations}
          />
        )}
      </Show>

      {/* Unblock Organization Modal */}
      <ConfirmDialog
        show={!!orgToUnblock()}
        title={t('network.organizations.unblockTitle')}
        message={t('network.organizations.unblockConfirmation', {
          name: orgToUnblock()?.name || '',
        })}
        onConfirm={handleUnblockOrganization}
        onClose={() => setOrgToUnblock(null)}
      />
    </div>
  );
};

export default NetworkOrganizations;

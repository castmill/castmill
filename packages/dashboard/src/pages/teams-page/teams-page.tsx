import {
  Component,
  createEffect,
  createSignal,
  onCleanup,
  onMount,
  Show,
  untrack,
} from 'solid-js';

import {
  Button,
  IconButton,
  Column,
  TableView,
  TableViewRef,
  TableAction,
  ConfirmDialog,
  FetchDataOptions,
  useToast,
  useModalFromUrl,
  detailUrlOptions,
  closeDetailUrl,
  tableCardLabels,
  TableCardContent,
  EntityCardIcon,
  Timestamp,
} from '@castmill/ui-common';

import { store } from '../../store/store';
import { PermissionButton } from '../../components/permission-button/permission-button';
import { usePermissions } from '../../hooks/usePermissions';

import { BsCheckLg, BsEye } from 'solid-icons/bs';
import { AiOutlineDelete, AiOutlineTeam } from 'solid-icons/ai';

import { Team } from '../../interfaces/team';
import styles from './teams-page.module.scss';
import { useSearchParams } from '@solidjs/router';
import { TeamsService, TeamUpdate } from '../../services/teams.service';
import { TeamDetails, TeamView } from './team-view';
import { useI18n } from '../../i18n';
import { QuotaIndicator } from '../../components/quota-indicator';
import { QuotasService, ResourceQuota } from '../../services/quotas.service';
import { useKeyboardShortcuts } from '../../hooks/useKeyboardShortcuts';
import { useLocation } from '@solidjs/router';

const TeamsPage: Component = () => {
  const [searchParams, setSearchParams] = useSearchParams();
  const { t, locale } = useI18n();
  const cardLabels = tableCardLabels(t);
  const { canPerformAction } = usePermissions();
  const { registerShortcutAction, unregisterShortcutAction } =
    useKeyboardShortcuts();
  const location = useLocation();

  const toast = useToast();

  const itemsPerPage = 10; // Number of items to show per page

  const [data, setData] = createSignal<Team[]>([], {
    equals: false,
  });

  const [showModal, setShowModal] = createSignal(false);

  const [drawerSession, setDrawerSession] = createSignal(0);

  const [currentTeam, setCurrentTeam] = createSignal<TeamDetails>();

  const [selectedTeams, setSelectedTeams] = createSignal(new Set<number>());

  const [quota, setQuota] = createSignal<ResourceQuota | null>(null);
  const [quotaLoading, setQuotaLoading] = createSignal(true);

  const loadQuota = async () => {
    if (!store.organizations.selectedId) return;

    try {
      setQuotaLoading(true);
      const quotaData = await QuotasService.getResourceQuota(
        store.organizations.selectedId,
        'teams'
      );
      setQuota(quotaData);
    } catch (error) {
      console.error('Failed to fetch quota:', error);
    } finally {
      setQuotaLoading(false);
    }
  };

  onMount(() => {
    loadQuota();

    // Register keyboard shortcuts
    registerShortcutAction(
      'generic-create',
      () => {
        if (!isQuotaReached() && canPerformAction('teams', 'create')) {
          addTeam();
        }
      },
      () => location.pathname.includes('/teams')
    );

    registerShortcutAction(
      'generic-search',
      () => {
        if (tableViewRef) {
          tableViewRef.focusSearch();
        }
      },
      () => location.pathname.includes('/teams')
    );

    registerShortcutAction(
      'generic-delete',
      () => {
        if (selectedTeams().size > 0 && canPerformAction('teams', 'delete')) {
          setShowConfirmDialogMultiple(true);
        }
      },
      () => location.pathname.includes('/teams')
    );
  });

  // Reload data when organization changes
  createEffect(() => {
    const orgId = store.organizations.selectedId;
    if (orgId && tableViewRef) {
      tableViewRef.reloadData();
      loadQuota();
    }
  });

  // Sync modal state with URL itemId parameter
  useModalFromUrl({
    getItemIdFromUrl: () => searchParams.itemId,
    isModalOpen: () => showModal(),
    closeModal: () => {
      setDrawerSession((session) => session + 1);
      setShowModal(false);
    },
    openModal: (itemId: string) => {
      // Already shown by openTeamDrawer before the URL updated.
      if (untrack(() => showModal() && String(currentTeam()?.id) === itemId)) {
        return;
      }
      const team = data().find((t) => String(t.id) === String(itemId));
      if (team) {
        setDrawerSession((session) => session + 1);
        setCurrentTeam(team);
        setShowModal(true);
      }
    },
  });

  const isQuotaReached = () => {
    const q = quota();
    return q ? q.used >= q.total : false;
  };

  const columns = () =>
    [
      { key: 'name', title: () => t('common.name'), sortable: true },
    ] as Column<Team>[];

  interface TeamTableItem extends Team {}

  // Compact mobile card: last updated (the API returns snake_case fields)
  const teamCard = (item: Team): TableCardContent => {
    const updated =
      (item as Team & { updated_at?: string }).updated_at || item.updatedAt;
    return {
      visual: <EntityCardIcon icon={AiOutlineTeam} />,
      meta: [
        updated && (
          <span title={t('common.updated')}>
            <Timestamp value={updated} mode="relative" locale={locale()} />
          </span>
        ),
      ],
    };
  };

  const openTeamDrawer = (item: TeamTableItem) => {
    setDrawerSession((session) => session + 1);
    setCurrentTeam(item);
    setShowModal(true);
    setSearchParams({ itemId: String(item.id) }, detailUrlOptions());
  };

  const actions: TableAction<Team>[] = [
    {
      icon: BsEye,
      handler: openTeamDrawer,
      label: () => t('common.view'),
    },
    {
      icon: AiOutlineDelete,
      handler: (item: TeamTableItem) => {
        if (!canPerformAction('teams', 'delete')) {
          toast.error(
            t('permissions.noDeleteTeams') ||
              "You don't have permission to delete teams"
          );
          return;
        }
        setCurrentTeam(item);
        setShowConfirmDialog(true);
      },
      label: () => t('common.remove'),
    },
  ];

  // TableView ignores responses that finish out of order; the drawer lookup
  // must do the same so it never holds older rows than the table shows.
  let latestFetch = 0;
  const fetchData = async ({
    page,
    sortOptions,
    search,
    filters,
  }: FetchDataOptions) => {
    if (!store.organizations.selectedId) {
      return { count: 0, data: [] };
    }

    const request = ++latestFetch;
    const result = await TeamsService.fetchTeams(
      store.organizations.selectedId,
      {
        page,
        sortOptions,
        search,
        filters,
      }
    );

    if (request === latestFetch) setData(result.data);

    return result;
  };

  onCleanup(() => {
    unregisterShortcutAction('generic-create');
    unregisterShortcutAction('generic-search');
    unregisterShortcutAction('generic-delete');
  });

  const [showConfirmDialog, setShowConfirmDialog] = createSignal(false);
  const [showConfirmDialogMultiple, setShowConfirmDialogMultiple] =
    createSignal(false);

  const confirmRemoveTeam = async (team: TeamDetails | undefined) => {
    if (!team?.id) {
      return;
    }
    try {
      await TeamsService.removeTeam(store.organizations.selectedId!, team.id);
      refreshData();
      toast.success(t('teams.teamRemoved', { name: team.name || '' }));
      loadQuota(); // Reload quota after deletion
    } catch (error) {
      toast.error(
        t('teams.errors.removeTeam', {
          name: team.name || '',
          error: String(error),
        })
      );
    }
    setShowConfirmDialog(false);
  };

  const confirmRemoveMultipleTeams = async () => {
    try {
      await Promise.all(
        Array.from(selectedTeams()).map((teamId) =>
          TeamsService.removeTeam(store.organizations.selectedId!, teamId)
        )
      );

      refreshData();
      toast.success(t('teams.teamsRemovedSuccessfully'));
      loadQuota(); // Reload quota after deletion
    } catch (error) {
      toast.error(t('teams.errors.removeTeams', { error: String(error) }));
    }
    setShowConfirmDialogMultiple(false);
  };

  const onRowSelect = (rowsSelected: Set<number>) => {
    setSelectedTeams(rowsSelected);
  };

  let tableViewRef: TableViewRef<number, Team>;

  const setRef = (ref: TableViewRef<number, Team>) => {
    tableViewRef = ref;
  };

  const refreshData = () => {
    if (tableViewRef) {
      tableViewRef.reloadData();
    }
  };

  const updateItem = (itemId: number, item: TeamUpdate) => {
    if (tableViewRef) {
      tableViewRef.updateItem(itemId, item);
    }
  };
  // Function to close the modal and remove blur
  const closeModal = () => {
    // Always close the drawer, including "new team" mode where itemId is absent.
    setDrawerSession((session) => session + 1);
    setShowModal(false);
    closeDetailUrl(() =>
      setSearchParams({ itemId: undefined }, { replace: true })
    );
  };

  const addTeam = () => {
    setDrawerSession((session) => session + 1);
    setCurrentTeam();
    setShowModal(true);
  };

  const [title, setTitle] = createSignal('');

  createEffect(() => {
    if (currentTeam()?.id) {
      setTitle(t('teams.teamTitle', { name: currentTeam()?.name || '' }));
    } else {
      setTitle(t('teams.newTeam'));
    }
  });

  return (
    <div class={`${styles.teamsPage}`}>
      <Show when={showModal()}>
        <TeamView
          organizationId={store.organizations.selectedId!}
          team={currentTeam() || { name: '' }}
          title={title()}
          sessionId={drawerSession()}
          onClose={closeModal}
          onSubmit={async (team: TeamUpdate) => {
            const saveSession = drawerSession();
            try {
              if (!team.id) {
                const newTeam = await TeamsService.addTeam(
                  store.organizations.selectedId!,
                  team.name!
                );
                if (showModal() && drawerSession() === saveSession) {
                  setCurrentTeam(newTeam);
                }
                refreshData();

                toast.success(t('teams.teamCreated', { name: newTeam.name }));
                loadQuota(); // Reload quota after creation

                return newTeam;
              } else {
                const updatedTeam = await TeamsService.updateTeam(
                  store.organizations.selectedId!,
                  team
                );
                const refreshedTeam = {
                  ...team,
                  updated_at: new Date().toISOString(),
                };
                updateItem(team.id, refreshedTeam);
                if (
                  showModal() &&
                  drawerSession() === saveSession &&
                  currentTeam()?.id === team.id
                ) {
                  setCurrentTeam({ ...currentTeam(), ...refreshedTeam });
                }
                toast.success(
                  t('teams.teamUpdated', { name: team.name || '' })
                );
                return updatedTeam;
              }
            } catch (error) {
              toast.error(t('teams.errors.saveTeam', { error: String(error) }));
              return false;
            }
          }}
        />
      </Show>

      <ConfirmDialog
        show={showConfirmDialog()}
        title={t('teams.removeTeam')}
        message={t('teams.confirmRemoveTeam', {
          name: currentTeam()?.name || '',
        })}
        onClose={() => setShowConfirmDialog(false)}
        onConfirm={() => confirmRemoveTeam(currentTeam())}
      />

      <ConfirmDialog
        show={showConfirmDialogMultiple()}
        title={t('teams.removeTeams')}
        message={t('teams.confirmRemoveTeams')}
        onClose={() => setShowConfirmDialogMultiple(false)}
        onConfirm={() => confirmRemoveMultipleTeams()}
      >
        <div style="margin: 1.5em; line-height: 1.5em;">
          {Array.from(selectedTeams()).map((deviceId) => {
            const device = data().find((d) => d.id === deviceId);
            return <div>{`- ${device?.name}`}</div>;
          })}
        </div>
      </ConfirmDialog>

      <TableView
        title={() => t('teams.title')}
        resource="teams"
        params={[searchParams, setSearchParams]}
        fetchData={fetchData}
        ref={setRef}
        toolbar={{
          description: () => t('pageDescriptions.teams'),
          filters: [],
          searchPlaceholder: t('common.search'),
          mainAction: (
            <div style="display: flex; align-items: center; gap: 1rem;">
              <Show when={quota() && !quotaLoading()}>
                <QuotaIndicator
                  used={quota()!.used}
                  total={quota()!.total}
                  resourceName={t('teams.title')}
                  compact
                />
              </Show>
              <PermissionButton
                resource="teams"
                action="create"
                label={() => t('teams.addTeam')}
                onClick={addTeam}
                icon={BsCheckLg}
                color="primary"
                forceDisabled={isQuotaReached()}
              />
            </div>
          ),
        }}
        selectionHint={t('common.selectionHint')}
        selectionLabel={t('common.selectionCount')}
        selectionActions={({ count, clear }) => (
          <button
            class="selection-action-btn danger"
            disabled={!canPerformAction('teams', 'delete')}
            onClick={() => setShowConfirmDialogMultiple(true)}
          >
            <AiOutlineDelete />
            {t('common.delete')}
          </button>
        )}
        table={{
          cardLabels,
          card: teamCard,
          columns,
          actions,
          actionsLabel: t('common.actions'),
          onRowSelect,
          defaultRowAction: {
            icon: BsEye,
            handler: openTeamDrawer,
            label: t('common.view'),
          },
        }}
        pagination={{ itemsPerPage }}
      ></TableView>
    </div>
  );
};

export default TeamsPage;

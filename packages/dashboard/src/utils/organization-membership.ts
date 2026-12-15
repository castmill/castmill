/**
 * Keeps the user's organization list in the store in sync when memberships
 * start or end outside the current page (support access granted, ended or
 * expired, a member removed). ProtectedRoute redirects away from an
 * organization URL that is no longer in the list.
 */
import { getUser } from '../components/auth';
import { getAuthSession, pinAuthSession } from '../components/auth-session';
import { OrganizationsService } from '../services/organizations.service';
import { loadPermissions } from '../hooks/usePermissions';
import { store, setStore } from '../store/store';
import type { Organization } from '../interfaces/organization';

/**
 * The organization a reload should select: its ID, or a function that picks
 * one from the organizations the reload applies.
 */
export type OrganizationSelection =
  | string
  | ((organizations: Organization[]) => string | null | undefined);

const applyOrganizations = (
  organizations: Organization[],
  selection?: OrganizationSelection | null
) => {
  const preferredId =
    typeof selection === 'function' ? selection(organizations) : selection;
  const selected =
    organizations.find((org) => org.id === preferredId) ||
    organizations.find((org) => org.id === store.organizations.selectedId) ||
    organizations[0];

  setStore('organizations', {
    data: organizations,
    loaded: true,
    loading: false,
    selectedId: selected?.id ?? null,
    selectedName: selected?.name ?? '',
  });
};

// The latest reload wins: an older response must not restore an
// organization that a newer change removed.
let reloadRequest = 0;
let latestReload: Promise<Organization[] | undefined> =
  Promise.resolve(undefined);
// Bumped whenever an organization is dropped locally, so a response that was
// requested before the drop is refetched instead of applied.
let membershipRevision = 0;
// The selection a reload asked for, kept until a reload applies it so a
// newer reload that supersedes it still selects that organization.
let pendingSelection: OrganizationSelection | undefined;

/**
 * Reloads the user's organizations, selecting `selection` when given (and
 * still listed), else keeping the current selection when possible. Every
 * write of the fetched organization list must go through here.
 *
 * Resolves with the list that was applied, also when a newer reload
 * superseded this one (then with the newer reload's list), or `undefined`
 * when the session ended before the list arrived.
 */
export const reloadOrganizations = (
  selection?: OrganizationSelection | null
): Promise<Organization[] | undefined> => {
  const user = getUser();
  if (!user?.id) return Promise.resolve(undefined);
  const userId = user.id;
  const session = getAuthSession();
  if (selection) pendingSelection = selection;
  const request = ++reloadRequest;
  const sessionEnded = () => {
    if (getAuthSession() === session && getUser()?.id === userId) return false;
    if (request === reloadRequest) pendingSelection = undefined;
    return true;
  };

  const reload = (async () => {
    for (;;) {
      const revision = membershipRevision;
      let organizations: Organization[];
      try {
        organizations = await OrganizationsService.getAll(userId);
      } catch (error) {
        if (sessionEnded()) return undefined;
        if (request !== reloadRequest) return latestReload;
        throw error;
      }
      // Answered for a session that has since ended.
      if (sessionEnded()) return undefined;
      // Superseded: the newer reload applies its own list.
      if (request !== reloadRequest) return latestReload;
      if (revision === membershipRevision) {
        applyOrganizations(organizations, pendingSelection);
        pendingSelection = undefined;
        return organizations;
      }
    }
  })();
  latestReload = reload;
  return reload;
};

/** Removes an organization the user no longer belongs to. */
export const dropOrganization = (organizationId: string) => {
  membershipRevision++;
  if (!store.organizations.data.some((org) => org.id === organizationId)) {
    return;
  }
  applyOrganizations(
    store.organizations.data.filter((org) => org.id !== organizationId)
  );
};

/**
 * Updates the organization list after a request of this dashboard ended the
 * user's membership in `organizationId` (leaving it, deleting it).
 * `sessionCurrent` is a `pinAuthSession()` check taken before the request.
 *
 * Reloads instead of dropping, so the server's current memberships win: a
 * membership that started again before the response arrived (e.g. a new
 * support access grant) stays listed. The organization is only dropped when
 * reloading fails. Resolves with the user's organizations, or `undefined`
 * when the session changed, in which case the caller must not act on the
 * outcome (no toasts, no navigation).
 */
export const reloadAfterLeaving = async (
  organizationId: string,
  sessionCurrent: () => boolean = pinAuthSession()
): Promise<Organization[] | undefined> => {
  if (!sessionCurrent()) return undefined;
  try {
    return await reloadOrganizations();
  } catch {
    if (!sessionCurrent()) return undefined;
    dropOrganization(organizationId);
    return store.organizations.data;
  }
};

/**
 * Refreshes the user's access after their membership in `organizationId`
 * changed without starting or ending (a role change, support access extended
 * or converted to a regular role): reloads the organizations and, while it
 * stays selected, its permissions. Without `organizationId` (memberships may
 * have changed in any organization, e.g. while the socket was disconnected),
 * the selected organization's permissions are reloaded.
 */
export const refreshOrganizationAccess = async (organizationId?: string) => {
  await reloadOrganizations();
  const selectedId = store.organizations.selectedId;
  if (selectedId && (!organizationId || selectedId === organizationId)) {
    await loadPermissions(selectedId, { keepCurrent: true });
  }
};

/**
 * Keeps the user's organization list in the store in sync when memberships
 * start or end outside the current page (support access granted, ended or
 * expired, a member removed). ProtectedRoute redirects away from an
 * organization URL that is no longer in the list.
 */
import { getUser } from '../components/auth';
import { OrganizationsService } from '../services/organizations.service';
import { loadPermissions } from '../hooks/usePermissions';
import { store, setStore } from '../store/store';
import type { Organization } from '../interfaces/organization';

const applyOrganizations = (
  organizations: Organization[],
  preferredId?: string | null
) => {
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
// Bumped whenever an organization is dropped locally, so a response that was
// requested before the drop is refetched instead of applied.
let membershipRevision = 0;
// The selection a reload asked for, kept until a reload applies it so a
// newer reload that supersedes it still selects that organization.
let pendingSelectId: string | null | undefined;

/**
 * Reloads the user's organizations, selecting `selectId` when given (and
 * still listed), else keeping the current selection when possible.
 */
export const reloadOrganizations = async (selectId?: string | null) => {
  const user = getUser();
  if (!user?.id) return;
  if (selectId) pendingSelectId = selectId;
  const request = ++reloadRequest;
  for (;;) {
    const revision = membershipRevision;
    const organizations = await OrganizationsService.getAll(user.id);
    // Superseded, or answered for a user who has since signed out.
    if (request !== reloadRequest || getUser()?.id !== user.id) return;
    if (revision === membershipRevision) {
      applyOrganizations(organizations, pendingSelectId);
      pendingSelectId = undefined;
      return;
    }
  }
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

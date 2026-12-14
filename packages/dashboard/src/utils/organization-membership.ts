/**
 * Keeps the user's organization list in the store in sync when memberships
 * start or end outside the current page (support access granted, ended or
 * expired, a member removed). ProtectedRoute redirects away from an
 * organization URL that is no longer in the list.
 */
import { getUser } from '../components/auth';
import { OrganizationsService } from '../services/organizations.service';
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

/**
 * Reloads the user's organizations, selecting `selectId` when given (and
 * still listed), else keeping the current selection when possible.
 */
export const reloadOrganizations = async (selectId?: string | null) => {
  const user = getUser();
  if (!user?.id) return;
  applyOrganizations(await OrganizationsService.getAll(user.id), selectId);
};

/** Removes an organization the user no longer belongs to. */
export const dropOrganization = (organizationId: string) => {
  if (!store.organizations.data.some((org) => org.id === organizationId)) {
    return;
  }
  applyOrganizations(
    store.organizations.data.filter((org) => org.id !== organizationId)
  );
};

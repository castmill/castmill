import { createComputed, createSignal, untrack } from 'solid-js';
import { store } from '../store/store';

export interface OrganizationRef {
  id: string;
  name: string;
}

export interface OrganizationConfirmationTarget<T> {
  /** The organization the confirmation was opened for. */
  organization: OrganizationRef;
  /** What the confirmation acts on (a member, a grant...). */
  item: T;
}

/**
 * State for a confirmation that acts on an organization, such as removing
 * a member or ending access. `open()` pins the organization that is current
 * at that moment, so the dialog's message and its action keep naming and
 * targeting that organization even if the selected organization changes
 * while it is open (for example after a membership notification or a
 * reconnect refresh). The confirmation closes by itself when the pinned
 * organization leaves the user's organizations.
 *
 * ```ts
 * const removal = useOrganizationConfirmation<User>(() => ({
 *   id: props.organizationId,
 *   name: props.organizationName,
 * }));
 * removal.open(member);
 * // removal.target()?.organization.id is the organization to act on.
 * ```
 */
export const useOrganizationConfirmation = <T = true>(
  organization: () => OrganizationRef
) => {
  const [target, setTarget] =
    createSignal<OrganizationConfirmationTarget<T> | null>(null);

  createComputed(() => {
    const current = target();
    if (
      current &&
      store.organizations.loaded &&
      !store.organizations.data?.some(
        (org) => org.id === current.organization.id
      )
    ) {
      setTarget(null);
    }
  });

  return {
    target,
    open: (item: T) => {
      const { id, name } = untrack(organization);
      setTarget({ organization: { id, name }, item });
    },
    close: () => setTarget(null),
  };
};

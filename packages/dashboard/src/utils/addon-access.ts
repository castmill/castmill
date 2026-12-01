import type { AddOn } from '../interfaces/addon.interface';

/**
 * Whether an organization member with `role` may see `addon` in that
 * organization. Add-ons without `organization_roles` are shown to every
 * member; the others only to the roles they list, once the role is known.
 */
export const addonAllowedForRole = (
  addon: Pick<AddOn, 'organization_roles'>,
  role: string | undefined
): boolean =>
  !addon.organization_roles ||
  (!!role && addon.organization_roles.includes(role));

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

/** An organization role added by an addon, as the permissions API lists it. */
export interface AddonRole {
  id: string;
  name: string;
  name_key?: string | null;
}

/**
 * Role picker items for the roles addons add, labelled from the addon's
 * translations when it has them.
 */
export const addonRoleItems = (
  roles: AddonRole[] | undefined,
  t: (key: string) => string
) =>
  (roles ?? []).map((role) => {
    const label = role.name_key ? t(role.name_key) : role.name;
    return {
      name: label && label !== role.name_key ? label : role.name,
      value: role.id,
    };
  });

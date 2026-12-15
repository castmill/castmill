import type { AddonRole } from './addon-access';
import { addonRoleItems } from './addon-access';

/** Castmill's own organization roles, most powerful first. */
export const CORE_ORGANIZATION_ROLES = [
  { value: 'admin', key: 'organization.roleAdmin' },
  { value: 'manager', key: 'organization.roleManager' },
  { value: 'editor', key: 'organization.roleEditor' },
  { value: 'publisher', key: 'organization.rolePublisher' },
  { value: 'device_manager', key: 'organization.roleDeviceManager' },
  { value: 'member', key: 'organization.roleMember' },
  { value: 'guest', key: 'organization.roleGuest' },
] as const;

/**
 * Role picker items: the core roles followed by the roles addons add.
 */
export const organizationRoleItems = (
  t: (key: string) => string,
  addonRoles?: AddonRole[]
) => [
  ...CORE_ORGANIZATION_ROLES.map((role) => ({
    name: t(role.key),
    value: role.value as string,
  })),
  ...addonRoleItems(addonRoles, t),
];

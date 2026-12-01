import { describe, expect, it } from 'vitest';
import { addonAllowedForRole, addonRoleItems } from './addon-access';

describe('addonAllowedForRole', () => {
  it('allows add-ons without role limits for every role', () => {
    expect(addonAllowedForRole({}, 'guest')).toBe(true);
    expect(addonAllowedForRole({}, undefined)).toBe(true);
  });

  it('allows role-limited add-ons only for the listed roles', () => {
    const addon = { organization_roles: ['admin', 'accountant'] };
    expect(addonAllowedForRole(addon, 'admin')).toBe(true);
    expect(addonAllowedForRole(addon, 'accountant')).toBe(true);
    expect(addonAllowedForRole(addon, 'manager')).toBe(false);
  });

  it('hides role-limited add-ons until the role is known', () => {
    expect(
      addonAllowedForRole({ organization_roles: ['admin'] }, undefined)
    ).toBe(false);
  });
});

describe('addonRoleItems', () => {
  const t = (key: string) => (key === 'roles.reviewer' ? 'Granskare' : key);

  it('labels addon roles from their translations, or their names', () => {
    expect(
      addonRoleItems(
        [
          { id: 'reviewer', name: 'Reviewer', name_key: 'roles.reviewer' },
          { id: 'auditor', name: 'Auditor', name_key: 'roles.auditor' },
          { id: 'viewer', name: 'Viewer' },
        ],
        t
      )
    ).toEqual([
      { name: 'Granskare', value: 'reviewer' },
      { name: 'Auditor', value: 'auditor' },
      { name: 'Viewer', value: 'viewer' },
    ]);
  });

  it('has no items without addon roles', () => {
    expect(addonRoleItems(undefined, t)).toEqual([]);
  });
});

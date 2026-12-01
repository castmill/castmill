import { describe, expect, it } from 'vitest';
import { addonAllowedForRole } from './addon-access';

describe('addonAllowedForRole', () => {
  it('allows add-ons without role limits for every role', () => {
    expect(addonAllowedForRole({}, 'guest')).toBe(true);
    expect(addonAllowedForRole({}, undefined)).toBe(true);
  });

  it('allows role-limited add-ons only for the listed roles', () => {
    const addon = { organization_roles: ['admin', 'billing_manager'] };
    expect(addonAllowedForRole(addon, 'admin')).toBe(true);
    expect(addonAllowedForRole(addon, 'billing_manager')).toBe(true);
    expect(addonAllowedForRole(addon, 'manager')).toBe(false);
  });

  it('hides role-limited add-ons until the role is known', () => {
    expect(
      addonAllowedForRole({ organization_roles: ['admin'] }, undefined)
    ).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import { HttpError } from '@castmill/ui-common';
import { supportAccessErrorMessage, supportDayItems } from './support-access';
import { organizationRoleItems } from './organization-roles';

const t = (key: string) => key;
const tp = (key: string, count: number) => `${key}:${count}`;

describe('support access helpers', () => {
  it('offers durations up to the maximum', () => {
    expect(supportDayItems(tp).map((item) => item.value)).toEqual([
      '1',
      '3',
      '7',
      '14',
      '30',
    ]);
    expect(supportDayItems(tp, 7)).toEqual([
      { name: 'organization.supportAccess.days:1', value: '1' },
      { name: 'organization.supportAccess.days:3', value: '3' },
      { name: 'organization.supportAccess.days:7', value: '7' },
    ]);
  });

  it.each([
    ['limit_reached', 'organization.supportAccess.errors.limitReached'],
    ['not_active', 'organization.supportAccess.errors.notActive'],
    ['quota_exceeded', 'organization.errors.membersQuotaExceeded'],
    ['something_else', 'organization.supportAccess.errors.generic'],
  ])('maps the %s error', (code, key) => {
    expect(supportAccessErrorMessage(t, new HttpError(code, 409))).toBe(key);
  });

  it('uses the generic message for other errors', () => {
    expect(supportAccessErrorMessage(t, new Error('boom'))).toBe(
      'organization.supportAccess.errors.generic'
    );
  });

  it('lists core roles followed by addon roles', () => {
    const items = organizationRoleItems(t, [
      { id: 'billing_manager', name: 'Billing manager' },
    ]);
    expect(items[0]).toEqual({
      name: 'organization.roleAdmin',
      value: 'admin',
    });
    expect(items.at(-1)).toEqual({
      name: 'Billing manager',
      value: 'billing_manager',
    });
    expect(items).toHaveLength(8);
  });
});

import { describe, expect, it } from 'vitest';
import { membershipDurationLabel } from './membership-duration';

describe('membershipDurationLabel', () => {
  it.each([
    [3600, 'organization.accessOneHour'],
    [10800, 'organization.accessThreeHours'],
    [86400, 'organization.accessOneDay'],
    [604800, 'organization.accessOneWeek'],
    [null, 'organization.accessUnlimited'],
    [undefined, 'organization.accessUnlimited'],
  ])('labels duration %s', (seconds, key) => {
    expect(membershipDurationLabel(seconds, (value) => value)).toBe(key);
  });
});

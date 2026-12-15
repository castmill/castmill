import { HttpError } from '@castmill/ui-common';

/** Durations offered for support access, in days. */
export const SUPPORT_ACCESS_DAYS = [1, 3, 7, 14, 30] as const;

/** The default duration (the server's default when a network sets none). */
export const DEFAULT_SUPPORT_DAYS = 14;

/**
 * Dropdown items for a support access duration, limited to `maxDays`.
 */
export const supportDayItems = (
  tp: (key: string, count: number) => string,
  maxDays: number = SUPPORT_ACCESS_DAYS[SUPPORT_ACCESS_DAYS.length - 1]
) =>
  SUPPORT_ACCESS_DAYS.filter((days) => days <= maxDays).map((days) => ({
    name: tp('organization.supportAccess.days', days),
    value: String(days),
  }));

const ERROR_KEYS: Record<string, string> = {
  forbidden: 'organization.supportAccess.errors.forbidden',
  not_found: 'organization.supportAccess.errors.notActive',
  not_active: 'organization.supportAccess.errors.notActive',
  limit_reached: 'organization.supportAccess.errors.limitReached',
  quota_exceeded: 'organization.errors.membersQuotaExceeded',
  invalid_role: 'organization.errors.invalidRole',
};

/** A localized message for a support access API error. */
export const supportAccessErrorMessage = (
  t: (key: string) => string,
  error: unknown
) =>
  t(
    (error instanceof HttpError && ERROR_KEYS[error.message]) ||
      'organization.supportAccess.errors.generic'
  );

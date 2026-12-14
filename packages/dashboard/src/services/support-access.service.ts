/**
 * Time-limited support access of network staff to an organization
 * (`Castmill.SupportAccess` on the server), seen from the organization.
 */
import { baseUrl } from '../env';
import { authFetch } from '../components/auth';
import { handleResponse } from './util';

export type SupportGrantStatus = 'requested' | 'active' | 'ended';
export type SupportGrantOrigin =
  | 'onboarding'
  | 'network_join'
  | 'customer_request';
export type SupportGrantEndReason =
  | 'expired'
  | 'left'
  | 'revoked'
  | 'converted'
  | 'staff_removed'
  | 'account_deleted'
  | 'cancelled'
  | 'network_changed';

export interface SupportGrant {
  id: string;
  organization_id: string | null;
  organization_name: string;
  network_id: string;
  user_id: string | null;
  user_name: string | null;
  user_email: string | null;
  role: string;
  origin: SupportGrantOrigin;
  status: SupportGrantStatus;
  starts_at: string | null;
  expires_at: string | null;
  ended_at: string | null;
  end_reason: SupportGrantEndReason | null;
  granted_by_id: string | null;
  ended_by_id: string | null;
  message: string | null;
  inserted_at: string;
  updated_at: string;
}

export interface SupportAccessOverview {
  active: SupportGrant[];
  history: SupportGrant[];
  limits: { default_days: number; max_days: number };
  /** What the caller may do with the active grants. */
  permissions: { extend: boolean; end: boolean; convert: boolean };
}

/** The signed-in user's own support access, from the permissions payload. */
export interface SupportAccessInfo {
  grant_id: string;
  expires_at: string;
  origin: SupportGrantOrigin;
}

const grantsUrl = (organizationId: string, grantId?: string) =>
  `${baseUrl}/dashboard/organizations/${organizationId}/support-access${
    grantId ? `/grants/${grantId}` : ''
  }`;

const patchGrant = async (
  organizationId: string,
  grantId: string,
  body: { days: number } | { convert: string }
): Promise<SupportGrant> => {
  const response = await authFetch(grantsUrl(organizationId, grantId), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return (
    await handleResponse<{ data: SupportGrant }>(response, { parse: true })
  ).data;
};

export const SupportAccessService = {
  /** Active grants, history, limits and the caller's permissions. */
  async get(organizationId: string): Promise<SupportAccessOverview> {
    const response = await authFetch(grantsUrl(organizationId));
    return handleResponse<SupportAccessOverview>(response, { parse: true });
  },

  /** Adds `days` to the grant (capped at the network's maximum). */
  extend(organizationId: string, grantId: string, days: number) {
    return patchGrant(organizationId, grantId, { days });
  },

  /** Makes the support member a permanent member with `role`. */
  convert(organizationId: string, grantId: string, role: string) {
    return patchGrant(organizationId, grantId, { convert: role });
  },

  /** Ends the grant: the grantee leaves, admins revoke it. */
  async end(organizationId: string, grantId: string): Promise<SupportGrant> {
    const response = await authFetch(grantsUrl(organizationId, grantId), {
      method: 'DELETE',
    });
    return (
      await handleResponse<{ data: SupportGrant }>(response, { parse: true })
    ).data;
  },
};

import { Organization } from '../interfaces/organization';
import { baseUrl } from '../env';
import { FetchDataOptions, HttpError } from '@castmill/ui-common';
import { fetchOptionsToQueryString, handleResponse } from './util';
import { OrganizationRole } from '../types/organization-role.type';

import { authFetch } from '../components/auth';
export const OrganizationsService = {
  /**
   * Get all Organizations.
   *
   * @returns {Promise<Organization[]>} A promise that resolves to an array of Organizations.
   */
  async getAll(userId: string) {
    const response = await authFetch(
      `${baseUrl}/dashboard/users/${userId}/organizations`,
      {
        method: 'GET',
      }
    );

    if (response.status === 200) {
      return (await response.json())?.data as Organization[];
    } else {
      throw new Error('Failed to fetch organizations');
    }
  },

  /**
   * Get All members of an Organization.
   *
   */
  async fetchMembers(organizationId: string, opts: FetchDataOptions) {
    const queryString = fetchOptionsToQueryString(opts);

    const response = await authFetch(
      `${baseUrl}/dashboard/organizations/${organizationId}/members?${queryString}`,
      {
        method: 'GET',
      }
    );

    if (response.status === 200) {
      return await response.json();
    } else {
      throw new Error('Failed to fetch members');
    }
  },

  /**
   * Remove a member from an Organization.
   *
   */
  /**
   * Deletes an organization and everything in it. Irreversible: the server
   * requires the organization's exact name as confirmation.
   * Throws an error whose `code` is the server's error code, when it has one.
   */
  async deleteOrganization(organizationId: string, confirmName: string) {
    const response = await authFetch(
      `${baseUrl}/dashboard/organizations/${organizationId}`,
      {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm_name: confirmName }),
      }
    );

    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      const error: Error & { code?: string; status?: number } = new Error(
        'Failed to delete organization'
      );
      error.code = typeof data?.error === 'string' ? data.error : undefined;
      error.status = response.status;
      throw error;
    }
  },

  async removeMemberFromOrganization(organizationId: string, memberId: string) {
    const response = await authFetch(
      `${baseUrl}/dashboard/organizations/${organizationId}/members/${memberId}`,
      {
        method: 'DELETE',
      }
    );

    if (!response.ok) {
      let errorMessage = 'Failed to remove member from organization';

      try {
        const errorData = await response.json();
        if (typeof errorData?.error === 'string') {
          errorMessage = errorData.error;
        }
      } catch (error) {
        console.error(
          'Failed to parse remove organization member error response',
          error
        );
      }

      // Map specific error codes to user-friendly messages
      if (errorMessage === 'Failed to remove member from organization') {
        if (response.status === 422) {
          errorMessage = 'cannot_remove_last_organization_admin';
        } else if (response.status === 404) {
          errorMessage = 'member_not_found';
        }
      }

      throw new HttpError(errorMessage, response.status);
    }
  },

  /**
   * Add a member to an Organization.
   *
   */
  async addMemberToOrganization(
    organizationId: string,
    memberId: string,
    role: 'admin' | 'member' | 'guest'
  ) {
    const response = await authFetch(
      `${baseUrl}/dashboard/organizations/${organizationId}/members/${memberId}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ role }),
      }
    );

    if (response.status !== 200) {
      throw new Error('Failed to add member to team');
    }
  },

  /**
   * Invite member to an Organization
   */
  async inviteUser(
    organizationId: string,
    email: string,
    role: OrganizationRole,
    membershipDurationSeconds: number | null = null
  ) {
    const response = await authFetch(
      `${baseUrl}/dashboard/organizations/${organizationId}/invitations`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          email,
          role,
          membership_duration_seconds: membershipDurationSeconds,
        }),
      }
    );

    const { data } = await handleResponse<{ data: { id: number } }>(response, {
      parse: true,
    });
    return data;
  },

  async getInvitation(token: string) {
    const response = await authFetch(
      `${baseUrl}/dashboard/organizations_invitations/${token}`,
      {
        method: 'GET',
      }
    );

    if (response.status === 200) {
      return await response.json();
    } else {
      const errorData = await response.json().catch(() => ({}));
      throw new Error(errorData.error || 'Failed to fetch invitation');
    }
  },

  /**
   * Preview invitation without authentication (checks if user exists)
   */
  async previewInvitation(token: string) {
    const response = await authFetch(
      `${baseUrl}/dashboard/organizations_invitations/${token}/preview`,
      {
        method: 'GET',
      }
    );

    if (response.status === 200) {
      return await response.json();
    } else {
      const errorData = await response.json().catch(() => ({}));
      throw new Error(errorData.error || 'Failed to preview invitation');
    }
  },

  /**
   * Accept an invitation to an Organization.
   *
   * @param token
   * @returns
   */
  async acceptInvitation(token: string) {
    const response = await authFetch(
      `${baseUrl}/dashboard/organizations_invitations/${token}/accept`,
      {
        method: 'POST',
      }
    );

    if (response.status === 200) {
      return await response.json();
    } else {
      const errorData = await response.json().catch(() => ({}));
      throw new Error(errorData.error || 'Failed to accept invitation');
    }
  },

  /**
   * Reject an invitation to an Organization.
   *
   * @param token
   * @returns
   */
  async rejectInvitation(token: string) {
    const response = await authFetch(
      `${baseUrl}/dashboard/organizations_invitations/${token}/reject`,
      {
        method: 'POST',
      }
    );

    if (response.status === 200) {
      return await response.json();
    } else {
      const errorData = await response.json().catch(() => ({}));
      throw new Error(errorData.error || 'Failed to reject invitation');
    }
  },

  /**
   *
   * Remove an invitation from an Organization.
   *
   * @param organizationId
   * @param invitationId
   * @returns
   */
  async removeInvitationFromOrganization(
    organizationId: string,
    invitationId: number
  ) {
    const response = await authFetch(
      `${baseUrl}/dashboard/organizations/${organizationId}/invitations/${invitationId}`,
      {
        method: 'DELETE',
      }
    );

    if (response.status !== 200) {
      throw new Error('Failed to remove invitation from organization');
    }
  },

  /**
   * Send an invitation again with a new link and a new 7-day expiry. Links in
   * earlier emails stop working.
   *
   * Throws an HttpError (409) with `already_accepted`, `already_member` or
   * `already_invited` when the invitation cannot be sent again.
   */
  async resendInvitation(organizationId: string, invitationId: number) {
    const response = await authFetch(
      `${baseUrl}/dashboard/organizations/${organizationId}/invitations/${invitationId}/resend`,
      {
        method: 'POST',
      }
    );

    const { data } = await handleResponse<{
      data: { id: number; email: string; status: string; expires_at: string };
    }>(response, { parse: true });
    return data;
  },

  /**
   * Fetch invitations
   *
   */
  async fetchInvitations(organizationId: string, opts: FetchDataOptions) {
    const queryString = fetchOptionsToQueryString(opts);

    const response = await authFetch(
      `${baseUrl}/dashboard/organizations/${organizationId}/invitations?${queryString}`,
      {
        method: 'GET',
      }
    );

    if (response.status === 200) {
      return await response.json();
    } else {
      throw new Error('Failed to fetch invitations');
    }
  },

  /**
   * Update an Organization.
   *
   */
  async update(organizationId: string, organization: Partial<Organization>) {
    const response = await authFetch(
      `${baseUrl}/dashboard/organizations/${organizationId}`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(organization),
      }
    );

    if (response.status !== 200) {
      // Try to parse error response
      const errorData = await response.json().catch(() => ({}));
      const error: any = new Error('Failed to update organization');
      error.status = response.status;
      error.data = errorData;
      throw error;
    }

    return await response.json();
  },

  /**
   * Fetch a specific media belonging to an organization.
   */
  async fetchMedia(organizationId: string, mediaId: number) {
    const response = await authFetch(
      `${baseUrl}/dashboard/organizations/${organizationId}/medias/${mediaId}`,
      {
        method: 'GET',
      }
    );

    if (!response.ok) {
      const error = new Error('Failed to fetch organization media');
      (error as any).status = response.status;
      throw error;
    }

    return await response.json();
  },

  /**
   * Update a member's role in an Organization.
   *
   */
  async updateMemberRole(
    organizationId: string,
    memberId: string,
    role: OrganizationRole
  ) {
    const response = await authFetch(`${baseUrl}/dashboard/users/${memberId}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        access: role,
        organization_id: organizationId,
      }),
    });

    if (!response.ok) {
      let errorMessage = 'Failed to update member role';

      try {
        const errorData = await response.json();
        if (typeof errorData?.error === 'string') {
          errorMessage = errorData.error;
        }
      } catch (error) {
        console.error(
          'Failed to parse update member role error response',
          error
        );
      }

      throw new HttpError(errorMessage, response.status);
    }
  },

  /**
   * Complete onboarding by setting the organization name.
   *
   */
  async completeOnboarding(organizationId: string, name: string) {
    const response = await authFetch(
      `${baseUrl}/dashboard/organizations/${organizationId}/complete-onboarding`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name }),
      }
    );

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      let errorMessage = 'Failed to complete onboarding';

      // Check for specific error messages
      if (errorData.errors?.name) {
        errorMessage = Array.isArray(errorData.errors.name)
          ? errorData.errors.name[0]
          : errorData.errors.name;
      } else if (errorData.error) {
        errorMessage = errorData.error;
      }

      const error: any = new Error(errorMessage);
      error.status = response.status;
      error.data = errorData;
      throw error;
    }

    return await response.json();
  },
};

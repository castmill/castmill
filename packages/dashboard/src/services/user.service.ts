import { User, UserPreferences } from '../interfaces/user.interface';
import { baseUrl } from '../env';
import { HttpError } from '@castmill/ui-common';
import { handleResponse } from './util';

import { authFetch, getAuthSession } from '../components/auth';
export class SoleAdministratorError extends Error {
  constructor(
    public organizationName?: string,
    message?: string
  ) {
    super(message || 'Cannot delete account - sole administrator');
    this.name = 'SoleAdministratorError';
  }
}

/** The account is the only member of an organization with child organizations. */
export class ChildOrganizationsError extends Error {
  constructor(public organizationName?: string) {
    super('Cannot delete account - organization has child organizations');
    this.name = 'ChildOrganizationsError';
  }
}

/**
 * The account keeps the platform or a network running: it is a root admin,
 * or the last admin of a network (`networkName`).
 */
export class AccountDeletionRefusedError extends Error {
  constructor(
    public reason: 'root_admin' | 'last_network_admin',
    public networkName?: string
  ) {
    super(`Cannot delete account - ${reason}`);
    this.name = 'AccountDeletionRefusedError';
  }
}

let pendingPreferences:
  | { session: object; userId: string; promise: Promise<UserPreferences> }
  | undefined;

async function fetchPreferences(userId: string) {
  const response = await authFetch(
    `${baseUrl}/dashboard/users/${userId}/preferences`,
    { method: 'GET' }
  );

  const json = await handleResponse<{ data: UserPreferences }>(response, {
    parse: true,
  });
  return json.data;
}

export const UserService = {
  /**
   * Update current user's profile information
   */
  async updateProfile(userId: string, updates: Partial<User>) {
    const response = await authFetch(`${baseUrl}/dashboard/users/${userId}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ user: updates }),
    });

    return handleResponse<User>(response, { parse: true });
  },

  /**
   * Get the current user's dashboard UI preferences (theme and language).
   * Concurrent calls for the same user in the same sign-in session share
   * one request, as the theme and the language both load them when the user
   * signs in. A new session always starts a fresh request.
   */
  getPreferences(userId: string): Promise<UserPreferences> {
    const session = getAuthSession();
    if (
      pendingPreferences?.userId !== userId ||
      pendingPreferences.session !== session
    ) {
      const promise = fetchPreferences(userId).finally(() => {
        if (pendingPreferences?.promise === promise) {
          pendingPreferences = undefined;
        }
      });
      pendingPreferences = { session, userId, promise };
    }
    return pendingPreferences.promise;
  },

  /**
   * Update the current user's dashboard UI preferences (e.g. theme)
   */
  async updatePreferences(userId: string, preferences: UserPreferences) {
    const response = await authFetch(
      `${baseUrl}/dashboard/users/${userId}/preferences`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ preferences }),
      }
    );

    const json = await handleResponse<{ data: UserPreferences }>(response, {
      parse: true,
    });
    return json.data;
  },

  /**
   * Delete current user account
   */
  async deleteAccount(userId: string) {
    const response = await authFetch(`${baseUrl}/dashboard/users/${userId}`, {
      method: 'DELETE',
    });

    if (response.status !== 204) {
      // Try to extract error information from response
      try {
        const errorData = await response.json();

        // Check for structured error response
        if (errorData.error === 'sole_administrator') {
          throw new SoleAdministratorError(
            errorData.organization_name,
            `Cannot delete account. You are the sole administrator of '${errorData.organization_name}' which has other members.`
          );
        }

        if (errorData.error === 'has_child_organizations') {
          throw new ChildOrganizationsError(errorData.organization_name);
        }

        if (
          errorData.error === 'root_admin' ||
          errorData.error === 'last_network_admin'
        ) {
          throw new AccountDeletionRefusedError(
            errorData.error,
            errorData.network_name
          );
        }

        // Handle other error types
        if (errorData.error) {
          throw new HttpError(errorData.error, response.status);
        }

        // Legacy: handle old message format
        if (errorData.message) {
          throw new Error(errorData.message);
        }
      } catch (error) {
        // If it's already our custom error, re-throw it
        if (
          error instanceof SoleAdministratorError ||
          error instanceof ChildOrganizationsError ||
          error instanceof AccountDeletionRefusedError ||
          error instanceof HttpError
        ) {
          throw error;
        }
        // Otherwise, generic parsing error
      }

      // Fallback error
      throw new HttpError('Failed to delete account', response.status);
    }
  },

  /**
   * Get current user information
   */
  async getCurrentUser(userId: string) {
    const response = await authFetch(`${baseUrl}/dashboard/users/${userId}`, {
      method: 'GET',
    });

    return handleResponse<User>(response, { parse: true });
  },

  /**
   * Check if user owns any organizations that need ownership transfer
   */
  async checkOrganizationOwnership(userId: string) {
    // This endpoint might need to be implemented on the backend
    // For now, we'll return a placeholder
    return { hasOrganizations: false, organizations: [] };
  },

  /**
   * Get all user credentials/passkeys
   */
  async getUserCredentials(userId: string) {
    const response = await authFetch(
      `${baseUrl}/dashboard/users/${userId}/credentials`,
      {
        method: 'GET',
      }
    );

    return handleResponse<{
      credentials: Array<{
        id: string;
        name: string;
        inserted_at: string;
        updated_at: string;
      }>;
    }>(response, { parse: true });
  },

  /**
   * Delete a user credential/passkey
   */
  async deleteCredential(userId: string, credentialId: string) {
    const response = await authFetch(
      `${baseUrl}/dashboard/users/${userId}/credentials/${credentialId}`,
      {
        method: 'DELETE',
      }
    );

    if (response.status !== 204) {
      throw new Error('Failed to delete credential');
    }
  },

  /**
   * Update credential name
   */
  async updateCredentialName(
    userId: string,
    credentialId: string,
    name: string
  ) {
    const response = await authFetch(
      `${baseUrl}/dashboard/users/${userId}/credentials/${credentialId}`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name }),
      }
    );

    return handleResponse<{ status: string; message: string }>(response, {
      parse: true,
    });
  },

  /**
   * Send email verification for new email
   */
  async sendEmailVerification(userId: string, newEmail: string) {
    const response = await authFetch(
      `${baseUrl}/dashboard/users/${userId}/send-email-verification`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ email: newEmail }),
      }
    );

    return handleResponse<{ status: string; message: string }>(response, {
      parse: true,
    });
  },

  /**
   * Verify email with token
   */
  async verifyEmail(token: string, newEmail: string) {
    const response = await authFetch(`${baseUrl}/dashboard/verify-email`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ token, email: newEmail }),
    });

    return handleResponse<{ status: string; user: User }>(response, {
      parse: true,
    });
  },

  /**
   * Create a challenge for adding a new credential/passkey
   */
  async createCredentialChallenge(userId: string) {
    const response = await authFetch(
      `${baseUrl}/dashboard/users/${userId}/credentials/challenge`,
      {
        method: 'POST',
      }
    );

    return handleResponse<{
      challenge: string;
      user_id: string;
      challenge_token: string;
    }>(response, {
      parse: true,
    });
  },

  /**
   * Add a new credential/passkey
   */
  async addCredential(
    userId: string,
    credentialId: string,
    publicKeySpki: string,
    clientDataJSON: Uint8Array,
    challengeToken: string
  ) {
    const response = await authFetch(
      `${baseUrl}/dashboard/users/${userId}/credentials`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          credential_id: credentialId,
          public_key_spki: publicKeySpki,
          client_data_json: Array.from(clientDataJSON),
          challenge_token: challengeToken,
        }),
      }
    );

    return handleResponse<{
      status: string;
      message: string;
      credential: { id: string; name: string; inserted_at: string };
    }>(response, { parse: true });
  },
};

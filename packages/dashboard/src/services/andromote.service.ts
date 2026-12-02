import { baseUrl } from '../env';
import { authFetch } from '../components/auth';
import { handleResponse } from './util';

export interface AndromoteSessionGrant {
  session: { id: string; status: string };
  token: string;
  relay_path: string;
}

export interface AndromoteTokenGrant {
  token: string;
  relay_path?: string;
}

const andromoteUrl = (deviceId: string) =>
  `${baseUrl}/dashboard/devices/${encodeURIComponent(deviceId)}/andromote`;

const sessionUrl = (deviceId: string, sessionId: string) =>
  `${andromoteUrl(deviceId)}/sessions/${encodeURIComponent(sessionId)}`;

export const AndromoteService = {
  async createSession(deviceId: string): Promise<AndromoteSessionGrant> {
    const response = await authFetch(`${andromoteUrl(deviceId)}/sessions`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
    });
    return handleResponse<AndromoteSessionGrant>(response, { parse: true });
  },

  async refreshToken(
    deviceId: string,
    sessionId: string
  ): Promise<AndromoteTokenGrant> {
    const response = await authFetch(
      `${sessionUrl(deviceId, sessionId)}/token`,
      {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
      }
    );
    return handleResponse<AndromoteTokenGrant>(response, { parse: true });
  },

  /**
   * Ends a session. `keepalive` lets the request outlive a closing tab.
   */
  async endSession(
    deviceId: string,
    sessionId: string,
    keepalive = false
  ): Promise<void> {
    const response = await authFetch(sessionUrl(deviceId, sessionId), {
      method: 'DELETE',
      credentials: 'include',
      keepalive,
      headers: { 'Content-Type': 'application/json' },
    });
    await handleResponse(response);
  },
};

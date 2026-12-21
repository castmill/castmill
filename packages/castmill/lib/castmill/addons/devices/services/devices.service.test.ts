/**
 * Tests for DevicesService
 * Testing the multiple channel assignment functionality
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { DevicesService } from './devices.service';

// Mock fetch globally
global.fetch = vi.fn();

describe('DevicesService - Multiple Channel Assignment', () => {
  const baseUrl = 'http://test.com';
  const organizationId = 'org-123';
  const deviceId = 'device-123';

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('fetches the effective automations of a device', async () => {
    const payload = {
      data: {
        generated_at: 1,
        valid_until: 2,
        timezone: 'UTC',
        automations: [],
      },
    };
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(JSON.stringify(payload), { status: 200 })
    );
    expect(
      await DevicesService.getDeviceAutomations(baseUrl, deviceId)
    ).toEqual(payload);
    expect(fetch).toHaveBeenCalledWith(
      `${baseUrl}/dashboard/devices/${deviceId}/automations`,
      expect.objectContaining({ method: 'GET' })
    );
  });

  it('saves orientation in the organization-scoped update and returns the server device', async () => {
    const device = { id: deviceId, orientation: 270 };
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(JSON.stringify(device), { status: 200 })
    );
    expect(
      await DevicesService.updateDevice(baseUrl, organizationId, deviceId, {
        orientation: 270,
      })
    ).toEqual(device);
    expect(fetch).toHaveBeenCalledWith(
      `${baseUrl}/dashboard/organizations/${organizationId}/devices/${deviceId}`,
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ update: { orientation: 270 } }),
      })
    );
  });

  describe('addChannelToDevice', () => {
    it('should successfully add a channel to a device', async () => {
      const channelId = 1;
      const mockResponse = new Response(null, { status: 200 });

      (global.fetch as any).mockResolvedValueOnce(mockResponse);

      await DevicesService.addChannelToDevice(baseUrl, deviceId, channelId);

      expect(global.fetch).toHaveBeenCalledWith(
        `${baseUrl}/dashboard/devices/${deviceId}/channels`,
        expect.objectContaining({
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ channel_id: channelId }),
        })
      );
    });

    it('should throw an error when adding a channel fails', async () => {
      const channelId = 1;
      const mockResponse = new Response(
        JSON.stringify({ errors: { detail: 'Channel already assigned' } }),
        { status: 400 }
      );

      (global.fetch as any).mockResolvedValueOnce(mockResponse);

      await expect(
        DevicesService.addChannelToDevice(baseUrl, deviceId, channelId)
      ).rejects.toThrow('Channel already assigned');
    });

    it('should handle network errors', async () => {
      const channelId = 1;
      (global.fetch as any).mockRejectedValueOnce(new Error('Network error'));

      await expect(
        DevicesService.addChannelToDevice(baseUrl, deviceId, channelId)
      ).rejects.toThrow('Network error');
    });
  });

  describe('removeChannelFromDevice', () => {
    it('should successfully remove a channel from a device', async () => {
      const channelId = 1;
      const mockResponse = new Response(null, { status: 200 });

      (global.fetch as any).mockResolvedValueOnce(mockResponse);

      await DevicesService.removeChannelFromDevice(
        baseUrl,
        deviceId,
        channelId
      );

      expect(global.fetch).toHaveBeenCalledWith(
        `${baseUrl}/dashboard/devices/${deviceId}/channels/${channelId}`,
        expect.objectContaining({
          method: 'DELETE',
          headers: {
            'Content-Type': 'application/json',
          },
        })
      );
    });

    it('should throw an error when removing a channel fails', async () => {
      const channelId = 1;
      const mockResponse = new Response(
        JSON.stringify({ errors: { detail: 'Cannot remove last channel' } }),
        { status: 400 }
      );

      (global.fetch as any).mockResolvedValueOnce(mockResponse);

      await expect(
        DevicesService.removeChannelFromDevice(baseUrl, deviceId, channelId)
      ).rejects.toThrow('Cannot remove last channel');
    });

    it('should handle network errors', async () => {
      const channelId = 1;
      (global.fetch as any).mockRejectedValueOnce(new Error('Network error'));

      await expect(
        DevicesService.removeChannelFromDevice(baseUrl, deviceId, channelId)
      ).rejects.toThrow('Network error');
    });
  });

  describe('fetchChannelByDeviceId', () => {
    it('should fetch channels for a device', async () => {
      const mockChannels = {
        data: [
          {
            id: 1,
            name: 'Channel 1',
            timezone: 'America/New_York',
            organization_id: organizationId,
            default_playlist_id: 1,
            entries: [],
          },
          {
            id: 2,
            name: 'Channel 2',
            timezone: 'Europe/London',
            organization_id: organizationId,
            default_playlist_id: 2,
            entries: [],
          },
        ],
      };

      const mockResponse = new Response(JSON.stringify(mockChannels), {
        status: 200,
      });

      (global.fetch as any).mockResolvedValueOnce(mockResponse);

      const result = await DevicesService.fetchChannelByDeviceId(
        baseUrl,
        deviceId
      );

      expect(result).toEqual(mockChannels);
      expect(global.fetch).toHaveBeenCalledWith(
        `${baseUrl}/dashboard/devices/${deviceId}/channels`,
        expect.objectContaining({
          method: 'GET',
        })
      );
    });

    it('should throw an error when fetching channels fails', async () => {
      const mockResponse = new Response(null, {
        status: 500,
        statusText: 'Server Error',
      });

      (global.fetch as any).mockResolvedValueOnce(mockResponse);

      await expect(
        DevicesService.fetchChannelByDeviceId(baseUrl, deviceId)
      ).rejects.toThrow('Failed to fetch channel');
    });
  });

  describe('Multiple Channel Operations', () => {
    it('should handle adding multiple channels sequentially', async () => {
      const channelIds = [1, 2, 3];
      const mockResponse = new Response(null, { status: 200 });

      (global.fetch as any).mockResolvedValue(mockResponse);

      for (const channelId of channelIds) {
        await DevicesService.addChannelToDevice(baseUrl, deviceId, channelId);
      }

      expect(global.fetch).toHaveBeenCalledTimes(3);
    });

    it('should handle removing channels from a device with multiple channels', async () => {
      // First, mock fetching multiple channels
      const mockChannels = {
        data: [
          {
            id: 1,
            name: 'Channel 1',
            timezone: 'America/New_York',
            organization_id: organizationId,
            default_playlist_id: 1,
            entries: [],
          },
          {
            id: 2,
            name: 'Channel 2',
            timezone: 'Europe/London',
            organization_id: organizationId,
            default_playlist_id: 2,
            entries: [],
          },
          {
            id: 3,
            name: 'Channel 3',
            timezone: 'Asia/Tokyo',
            organization_id: organizationId,
            default_playlist_id: 3,
            entries: [],
          },
        ],
      };

      const fetchResponse = new Response(JSON.stringify(mockChannels), {
        status: 200,
      });
      const removeResponse = new Response(null, { status: 200 });

      (global.fetch as any)
        .mockResolvedValueOnce(fetchResponse)
        .mockResolvedValueOnce(removeResponse);

      const channels = await DevicesService.fetchChannelByDeviceId(
        baseUrl,
        deviceId
      );
      expect(channels.data).toHaveLength(3);

      // Remove one channel
      await DevicesService.removeChannelFromDevice(baseUrl, deviceId, 2);

      expect(global.fetch).toHaveBeenCalledTimes(2);
      expect(global.fetch).toHaveBeenLastCalledWith(
        `${baseUrl}/dashboard/devices/${deviceId}/channels/2`,
        expect.objectContaining({
          method: 'DELETE',
        })
      );
    });
  });

  describe('Error Handling', () => {
    it('should handle server errors with no error details', async () => {
      const channelId = 1;
      const mockResponse = new Response('Internal Server Error', {
        status: 500,
        statusText: 'Internal Server Error',
      });

      (global.fetch as any).mockResolvedValueOnce(mockResponse);

      await expect(
        DevicesService.addChannelToDevice(baseUrl, deviceId, channelId)
      ).rejects.toThrow('Internal Server Error');
    });

    it('should handle malformed JSON error responses', async () => {
      const channelId = 1;
      const mockResponse = new Response('Not JSON', {
        status: 400,
        statusText: 'Bad Request',
      });

      (global.fetch as any).mockResolvedValueOnce(mockResponse);

      await expect(
        DevicesService.addChannelToDevice(baseUrl, deviceId, channelId)
      ).rejects.toThrow('Bad Request');
    });
  });

  describe('deleteDeviceCache', () => {
    it('sends the explicit all-cache deletion request', async () => {
      const response = new Response(
        JSON.stringify({ success: true, deleted: 3 }),
        { status: 200 }
      );
      (global.fetch as any).mockResolvedValueOnce(response);

      await expect(
        DevicesService.deleteDeviceCache(baseUrl, deviceId, 'all', [])
      ).resolves.toEqual({ success: true, deleted: 3 });

      expect(global.fetch).toHaveBeenCalledWith(
        `${baseUrl}/dashboard/devices/${deviceId}/cache`,
        expect.objectContaining({
          method: 'DELETE',
          body: JSON.stringify({ type: 'all', urls: [] }),
        })
      );
    });
  });
});

describe('DevicesService - Andromote', () => {
  const baseUrl = 'http://test.com';
  const deviceId = 'device-1';
  const root = `${baseUrl}/dashboard/devices/${deviceId}/andromote`;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  const respond = (body: unknown, status = 200) =>
    vi
      .mocked(fetch)
      .mockResolvedValueOnce(
        new Response(body === null ? null : JSON.stringify(body), { status })
      );

  it('gets the installation status', async () => {
    const payload = { installation: null, session: null };
    respond(payload);
    expect(await DevicesService.getAndromote(baseUrl, deviceId)).toEqual(
      payload
    );
    expect(fetch).toHaveBeenCalledWith(
      root,
      expect.objectContaining({ method: 'GET' })
    );
  });

  it('approves and revokes installations', async () => {
    respond(null);
    await DevicesService.approveAndromote(baseUrl, deviceId);
    expect(fetch).toHaveBeenLastCalledWith(
      `${root}/approve`,
      expect.objectContaining({ method: 'POST' })
    );
    respond(null, 204);
    await DevicesService.revokeAndromote(baseUrl, deviceId);
    expect(fetch).toHaveBeenLastCalledWith(
      root,
      expect.objectContaining({ method: 'DELETE' })
    );
  });

  it('creates, refreshes and ends sessions', async () => {
    const grant = {
      session: { id: 's1', status: 'requested' },
      token: 'tok',
      relay_path: '/andromote/relay/websocket',
    };
    respond(grant);
    expect(
      await DevicesService.createAndromoteSession(baseUrl, deviceId)
    ).toEqual(grant);
    expect(fetch).toHaveBeenLastCalledWith(
      `${root}/sessions`,
      expect.objectContaining({ method: 'POST' })
    );

    respond({ token: 'tok2' });
    expect(
      await DevicesService.refreshAndromoteToken(baseUrl, deviceId, 's1')
    ).toEqual({ token: 'tok2' });
    expect(fetch).toHaveBeenLastCalledWith(
      `${root}/sessions/s1/token`,
      expect.objectContaining({ method: 'POST' })
    );

    respond(null, 204);
    await DevicesService.endAndromoteSession(baseUrl, deviceId, 's1');
    expect(fetch).toHaveBeenLastCalledWith(
      `${root}/sessions/s1`,
      expect.objectContaining({ method: 'DELETE' })
    );
  });

  it('lists audit events and accepts bare arrays', async () => {
    const event = { id: 1, event_type: 'session_started', inserted_at: 'x' };
    respond({ data: [event], count: 3 });
    expect(
      await DevicesService.listAndromoteEvents(baseUrl, deviceId, 2, 5)
    ).toEqual({ data: [event], count: 3 });
    expect(fetch).toHaveBeenLastCalledWith(
      `${root}/events?page=2&page_size=5`,
      expect.objectContaining({ method: 'GET' })
    );

    respond([event]);
    expect(await DevicesService.listAndromoteEvents(baseUrl, deviceId)).toEqual(
      { data: [event], count: 1 }
    );
  });

  it('requests updates and exposes refusal codes', async () => {
    const payload = { installation: null, session: null };
    respond(payload);
    expect(await DevicesService.updateAndromote(baseUrl, deviceId)).toEqual(
      payload
    );
    expect(fetch).toHaveBeenLastCalledWith(
      `${root}/update`,
      expect.objectContaining({ method: 'POST' })
    );

    respond({ error: 'session_open' }, 409);
    await expect(
      DevicesService.updateAndromote(baseUrl, deviceId)
    ).rejects.toMatchObject({ message: 'session_open', status: 409 });
  });

  it('throws HttpError with the status on failures', async () => {
    respond({ errors: { detail: 'Forbidden' } }, 403);
    await expect(
      DevicesService.createAndromoteSession(baseUrl, deviceId)
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe('DevicesService - Recovery windows', () => {
  const baseUrl = 'http://test.com';
  const deviceId = 'device-1';
  const url = `${baseUrl}/dashboard/devices/${deviceId}/recovery`;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('opens a recovery window for some minutes', async () => {
    const until = '2026-12-16T12:00:00Z';
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ autorecover_until: until }), {
        status: 200,
      })
    );

    expect(
      await DevicesService.openRecoveryWindow(baseUrl, deviceId, 1440)
    ).toEqual({ autorecover_until: until });
    expect(fetch).toHaveBeenCalledWith(
      url,
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ minutes: 1440 }),
      })
    );
  });

  it('closes it', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ autorecover_until: null }), {
        status: 200,
      })
    );

    expect(await DevicesService.closeRecoveryWindow(baseUrl, deviceId)).toEqual(
      { autorecover_until: null }
    );
    expect(fetch).toHaveBeenCalledWith(
      url,
      expect.objectContaining({ method: 'DELETE' })
    );
  });

  it('rejects when the user may not allow recovery', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ message: 'forbidden' }), { status: 403 })
    );

    await expect(
      DevicesService.openRecoveryWindow(baseUrl, deviceId, 60)
    ).rejects.toThrow();
  });
});

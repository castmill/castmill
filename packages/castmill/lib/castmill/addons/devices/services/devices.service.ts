import {
  Device,
  OsRelease,
  OsUpdateOverride,
  DisplayWall,
  DisplaysView,
  OsUpdatePolicy,
  PlayerUpdates,
} from '../interfaces/device.interface';
import {
  SortOptions,
  FetchDataOptions,
  fetchOptionsToQueryString,
  HttpError,
} from '@castmill/ui-common';
import { authFetch } from '../../common/services/auth-fetch';
import { DeviceCommand } from '../types/device-command.type';
import { DeviceEvent } from '../interfaces/device-event.interface';
import {
  AndromoteConnection,
  AndromoteUnregistered,
  AndromoteEventsPage,
  AndromoteSessionGrant,
  AndromoteStatus,
} from '../interfaces/andromote.interface';
import { DeviceUpdate } from '../components/device-details';

export interface DeviceAutomationRule {
  id: string;
  index: number;
  source: string;
  condition: string;
  kind: 'event' | 'state';
  /** Clock rules carry upcoming firings as UTC epoch milliseconds. */
  source_payload: { occurrences?: number[] } & Record<string, unknown>;
  action: string;
  action_config: Record<string, any>;
  cooldown_seconds: number;
}

export interface DeviceAutomation {
  id: number;
  name: string;
  via: Array<{ type: 'device' | 'channel'; id?: number; name?: string }>;
  rules: DeviceAutomationRule[];
}

export interface DeviceAutomationsPayload {
  generated_at: number;
  valid_until: number;
  timezone: string;
  automations: DeviceAutomation[];
}

export interface FetchDevicesOptions {
  page: number;
  page_size: number;
  sortOptions: SortOptions;
  search?: string;
  filters?: Record<string, string | boolean>;
  team_id?: number | null;
  tag_ids?: number[];
  tag_filter_mode?: 'any' | 'all';
  missing_tag_group_id?: number;
}
type HandleResponseOptions = {
  parse?: boolean;
};

export interface JsonChannelEntry {
  id: number;
  name: string;
  start: number;
  end: number;
  playlist_id: number;
  inserted_at: string;
  updated_at: string;
  repeat_weekly_until: number;
}

export interface JsonChannel {
  id: number;
  organization_id: string;
  name: string;
  timezone: string;

  default_playlist_id: number | null;
  entries: JsonChannelEntry[];

  // Sent with a device's channels (`fetchChannelByDeviceId`).
  default_playlist_name?: string | null;
  /** The playlist playing now: a scheduled one, else the default. */
  current_playlist_id?: number | null;
  current_playlist_name?: string | null;
  /** Whether a schedule entry, not the default playlist, plays now. */
  scheduled?: boolean;
  /** How many devices use the channel. */
  device_count?: number;
}

export interface JsonPlaylistSummary {
  id: number;
  name: string;
}

async function handleResponse<T = any>(
  response: Response,
  options: { parse: true }
): Promise<T>;
async function handleResponse<T = any>(
  response: Response,
  options?: { parse?: false }
): Promise<void>;
async function handleResponse<T = any>(
  response: Response,
  options: HandleResponseOptions = {}
): Promise<T | void> {
  if (response.status >= 200 && response.status < 300) {
    if (options.parse) {
      return (await response.json()) as T;
    }
  } else {
    let errMsg = '';
    let errorData: any = null;
    try {
      errorData = await response.json();
      const { errors } = errorData;

      // Check for specific error fields (e.g., pincode errors)
      if (errors && typeof errors === 'object') {
        // If errors is an object with field-specific errors, extract the first error message
        const errorFields = Object.keys(errors);
        if (errorFields.length > 0) {
          const firstField = errorFields[0];
          const fieldErrors = errors[firstField];
          if (Array.isArray(fieldErrors) && fieldErrors.length > 0) {
            // Pass both the error message and field name for translation
            errMsg = fieldErrors[0];
            // Throw HttpError with both message and error details
            throw new HttpError(errMsg, response.status, {
              field: firstField,
              errors: errorData.errors,
            });
          }
        }
      }

      // Fallback to detail or statusText
      errMsg = `${errors?.detail || response.statusText}`;
    } catch (error) {
      if (error instanceof HttpError) {
        throw error;
      }
      errMsg = `${response.statusText}`;
    }
    // Throw HttpError with status code for better error handling
    throw new HttpError(errMsg, response.status);
  }
}

export const DevicesService = {
  /**
   * Register Device.
   *
   * @returns Device
   */
  async registerDevice(
    baseUrl: string,
    organizationId: string,
    name: string,
    pincode: string
  ) {
    const response = await authFetch(
      `${baseUrl}/dashboard/organizations/${organizationId}/devices`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name, pincode }),
      }
    );

    return handleResponse<Device>(response, { parse: true });
  },

  /**
   * Fetch Devices.
   *
   * @returns { page: number, data: Device[], total: number }
   */
  async fetchDevices(
    baseUrl: string,
    organizationId: string,
    {
      page,
      page_size,
      sortOptions,
      search,
      filters,
      team_id,
      tag_ids,
      tag_filter_mode,
      missing_tag_group_id,
    }: FetchDevicesOptions
  ) {
    const filtersToString = (filters: Record<string, string | boolean>) => {
      return Object.entries(filters)
        .map(([key, value]) =>
          typeof value === 'boolean' ? `${key}` : `${key}:${value}`
        )
        .join(',');
    };

    const query = new URLSearchParams({
      direction: sortOptions.direction,
      page_size: page_size.toString(),
      page: page.toString(),
    });

    if (sortOptions.key) {
      query.set('key', sortOptions.key);
    }

    if (search) {
      query.set('search', search);
    }

    if (filters) {
      query.set('filters', filtersToString(filters));
    }

    if (team_id !== undefined && team_id !== null) {
      query.set('team_id', team_id.toString());
    }

    if (tag_ids && tag_ids.length > 0) {
      query.set('tag_ids', tag_ids.join(','));
    }

    if (tag_filter_mode) {
      query.set('tag_filter_mode', tag_filter_mode);
    }

    if (missing_tag_group_id !== undefined) {
      query.set('missing_tag_group_id', missing_tag_group_id.toString());
    }

    const queryString = query.toString();

    const response = await authFetch(
      `${baseUrl}/dashboard/organizations/${organizationId}/devices?${queryString}`,
      {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
      }
    );

    return handleResponse<{ data: Device[]; count: number }>(response, {
      parse: true,
    });
  },

  /**
   * Send Command.
   */
  async sendCommand(baseUrl: string, deviceId: string, command: DeviceCommand) {
    const response = await authFetch(
      `${baseUrl}/dashboard/devices/${deviceId}/commands`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ command }),
      }
    );

    handleResponse(response);
  },

  /**
   * Get Device Logs.
   */
  async getDeviceEvents(
    baseUrl: string,
    deviceId: string,
    page: number,
    page_size: number,
    sortOptions: SortOptions,
    types?: string[]
  ) {
    const params: Record<string, string> = {
      ...sortOptions,
      page_size: page_size.toString(),
      page: page.toString(),
    };

    // Add event type filters if provided
    if (types && types.length > 0) {
      params.types = types.join(',');
    }

    const query = new URLSearchParams(params).toString();

    const response = await authFetch(
      `${baseUrl}/dashboard/devices/${deviceId}/events?${query}`,
      {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
      }
    );

    return handleResponse<{ data: DeviceEvent[]; count: number }>(response, {
      parse: true,
    });
  },

  /**
   * Delete Device Events
   * @param baseUrl API base URL
   * @param deviceId Device ID
   * @param type Optional event type to delete ('o', 'x', 'e', 'w', 'i'). If not provided, deletes all events.
   */
  async deleteDeviceEvents(baseUrl: string, deviceId: string, type?: string) {
    const params = type ? `?type=${encodeURIComponent(type)}` : '';
    const response = await authFetch(
      `${baseUrl}/dashboard/devices/${deviceId}/events${params}`,
      {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
        },
      }
    );

    return handleResponse<{ success: boolean; deleted: number }>(response, {
      parse: true,
    });
  },

  /**
   * Get Device Cache
   */
  async getDeviceCache(
    baseUrl: string,
    deviceId: string,
    {
      type,
      page,
      page_size,
      sortOptions,
      search,
      filters,
    }: FetchDevicesOptions & { type: string }
  ) {
    const query = new URLSearchParams({
      ...sortOptions,
      page_size: page_size.toString(),
      page: page.toString(),
      type: type || 'data',
    }).toString();

    const response = await authFetch(
      `${baseUrl}/dashboard/devices/${deviceId}/cache?${query}`,
      {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
      }
    );

    return handleResponse<{ data: any[]; count: number }>(response, {
      parse: true,
    });
  },

  /**
   * Delete Device Cache Entries
   * @param baseUrl API base URL
   * @param deviceId Device ID
   * @param type Cache type ('data', 'code', 'media', or 'all' to clear everything)
   * @param urls URLs to delete. An empty array is valid only with type 'all'.
   */
  async deleteDeviceCache(
    baseUrl: string,
    deviceId: string,
    type: string,
    urls: string[]
  ) {
    const response = await authFetch(
      `${baseUrl}/dashboard/devices/${deviceId}/cache`,
      {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ type, urls }),
      }
    );

    return handleResponse<{ success: boolean; deleted: number }>(response, {
      parse: true,
    });
  },

  /**
   * Get telemetry data from the device (proxied through the backend WebSocket).
   */
  async getDeviceTelemetry(baseUrl: string, deviceId: string) {
    const response = await authFetch(
      `${baseUrl}/dashboard/devices/${deviceId}/telemetry`,
      {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
      }
    );

    return handleResponse<Record<string, any>>(response, {
      parse: true,
    });
  },

  /**
   * Effective automations of a device (directly or via its channels), with
   * the upcoming clock firings precomputed by the server.
   */
  async getDeviceAutomations(baseUrl: string, deviceId: string) {
    const response = await authFetch(
      `${baseUrl}/dashboard/devices/${deviceId}/automations`,
      {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
      }
    );

    return handleResponse<{ data: DeviceAutomationsPayload }>(response, {
      parse: true,
    });
  },

  /**
   * Get device timers (proxied through the backend WebSocket).
   */
  async getDeviceTimers(baseUrl: string, deviceId: string) {
    const response = await authFetch(
      `${baseUrl}/dashboard/devices/${deviceId}/timers`,
      {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
      }
    );

    return handleResponse<{
      on: Array<{
        hours: number;
        minutes: number;
        weekDays: string[];
      }>;
      off: Array<{
        hours: number;
        minutes: number;
        weekDays: string[];
      }>;
    }>(response, {
      parse: true,
    });
  },

  /**
   * Set device timers (proxied through the backend WebSocket).
   */
  async setDeviceTimers(
    baseUrl: string,
    deviceId: string,
    timers: {
      on: Array<{
        hours: number;
        minutes: number;
        weekDays: string[];
      }>;
      off: Array<{
        hours: number;
        minutes: number;
        weekDays: string[];
      }>;
    }
  ) {
    const response = await authFetch(
      `${baseUrl}/dashboard/devices/${deviceId}/timers`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(timers),
      }
    );

    return handleResponse<{ success: boolean }>(response, {
      parse: true,
    });
  },

  /**
   * Get device schedule from the database.
   */
  async getDeviceSchedule(baseUrl: string, deviceId: string) {
    const response = await authFetch(
      `${baseUrl}/dashboard/devices/${deviceId}/schedule`,
      {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
      }
    );

    return handleResponse<{
      entries: Array<{
        startHour: number;
        startMinute?: number;
        endHour: number;
        endMinute?: number;
        days: number[];
      }>;
    }>(response, {
      parse: true,
    });
  },

  /**
   * Set device schedule in the database and push timers to device.
   */
  async setDeviceSchedule(
    baseUrl: string,
    deviceId: string,
    entries: Array<{
      startHour: number;
      startMinute: number;
      endHour: number;
      endMinute: number;
      days: number[];
    }>
  ) {
    const response = await authFetch(
      `${baseUrl}/dashboard/devices/${deviceId}/schedule`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ entries }),
      }
    );

    return handleResponse<{ success: boolean; timers_sent: boolean }>(
      response,
      {
        parse: true,
      }
    );
  },

  /** Android and webOS: the installed and newest app and firmware. */
  async getPlayerUpdates(baseUrl: string, deviceId: string) {
    const response = await authFetch(
      `${baseUrl}/dashboard/devices/${deviceId}/updates`,
      { method: 'GET', headers: { 'Content-Type': 'application/json' } }
    );
    return handleResponse<PlayerUpdates>(response, { parse: true });
  },

  /** Castmill OS: the organization's OS update policy and the releases. */
  async getOsUpdates(baseUrl: string, organizationId: string) {
    const response = await authFetch(
      `${baseUrl}/dashboard/organizations/${organizationId}/os-updates`,
      { method: 'GET', headers: { 'Content-Type': 'application/json' } }
    );
    return handleResponse<{ policy: OsUpdatePolicy; releases: OsRelease[] }>(
      response,
      { parse: true }
    );
  },

  /** Castmill OS: sets the organization's OS update policy. */
  async setOsUpdatePolicy(
    baseUrl: string,
    organizationId: string,
    policy: OsUpdatePolicy
  ) {
    const response = await authFetch(
      `${baseUrl}/dashboard/organizations/${organizationId}/os-updates`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(policy),
      }
    );
    return handleResponse<{ policy: OsUpdatePolicy }>(response, {
      parse: true,
    });
  },

  /**
   * Lets a player that lost its credentials recover the device for
   * `minutes` (at most 24 hours; admins and device managers only). The
   * first recovery closes it.
   */
  async openRecoveryWindow(baseUrl: string, deviceId: string, minutes: number) {
    const response = await authFetch(
      `${baseUrl}/dashboard/devices/${deviceId}/recovery`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ minutes }),
      }
    );
    return handleResponse<{ autorecover_until: string | null }>(response, {
      parse: true,
    });
  },

  /** Closes a device's recovery window. */
  async closeRecoveryWindow(baseUrl: string, deviceId: string) {
    const response = await authFetch(
      `${baseUrl}/dashboard/devices/${deviceId}/recovery`,
      { method: 'DELETE' }
    );
    return handleResponse<{ autorecover_until: string | null }>(response, {
      parse: true,
    });
  },

  /** Castmill OS: sets a device's OS version override. */
  async setDeviceOsUpdate(
    baseUrl: string,
    deviceId: string,
    override: OsUpdateOverride
  ) {
    const response = await authFetch(
      `${baseUrl}/dashboard/devices/${deviceId}/os-update`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(override),
      }
    );
    return handleResponse<{ os_update: OsUpdateOverride }>(response, {
      parse: true,
    });
  },

  /** Castmill OS: the outputs of the device's PC and its video walls. */
  async getDisplays(baseUrl: string, deviceId: string) {
    const response = await authFetch(
      `${baseUrl}/dashboard/devices/${deviceId}/displays`,
      { method: 'GET', headers: { 'Content-Type': 'application/json' } }
    );
    return handleResponse<{ displays: DisplaysView | null }>(response, {
      parse: true,
    });
  },

  /**
   * Castmill OS: sets the video wall the device shows (its screen is the
   * wall's first one), or removes it with null. Other walls of the PC stay.
   */
  async setDisplays(
    baseUrl: string,
    deviceId: string,
    wall: DisplayWall | null
  ) {
    const response = await authFetch(
      `${baseUrl}/dashboard/devices/${deviceId}/displays`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ wall }),
      }
    );
    return handleResponse<{ displays: DisplaysView }>(response, {
      parse: true,
    });
  },

  /** Castmill OS: shows each screen's number on the PC's screens. */
  async identifyDisplays(baseUrl: string, deviceId: string) {
    const response = await authFetch(
      `${baseUrl}/dashboard/devices/${deviceId}/displays/identify`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' } }
    );
    return handleResponse(response);
  },

  /**
   * Remove Device.
   */
  async removeDevice(
    baseUrl: string,
    organizationId: string,
    deviceId: string
  ) {
    const response = await authFetch(
      `${baseUrl}/dashboard/organizations/${organizationId}/devices/${deviceId}`,
      {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
        },
      }
    );

    handleResponse(response);
  },

  /**
   * Update Device
   * */
  async updateDevice(
    baseUrl: string,
    organizationId: string,
    deviceId: string,
    device: DeviceUpdate
  ) {
    const response = await authFetch(
      `${baseUrl}/dashboard/organizations/${organizationId}/devices/${deviceId}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ update: device }),
      }
    );

    return handleResponse<Device>(response, { parse: true });
  },

  /**
   * Get all the available channels
   */
  async fetchChannels(
    baseUrl: string,
    organizationId: string,
    opts: FetchDataOptions
  ) {
    const queryString = fetchOptionsToQueryString(opts);
    const response = await authFetch(
      `${baseUrl}/dashboard/organizations/${organizationId}/channels?${queryString}`,
      {
        method: 'GET',
      }
    );

    if (response.status === 200) {
      return await response.json();
    } else {
      throw new Error('Failed to fetch channels');
    }
  },

  /**
   * Get the current channel of a device
   */
  async fetchPlaylists(
    baseUrl: string,
    organizationId: string,
    opts: FetchDataOptions
  ): Promise<{ data: JsonPlaylistSummary[]; count: number }> {
    const queryString = fetchOptionsToQueryString(opts);
    const response = await authFetch(
      `${baseUrl}/dashboard/organizations/${organizationId}/playlists?${queryString}`,
      { method: 'GET' }
    );
    return handleResponse(response, { parse: true });
  },

  /** Sets the playlist a channel plays when nothing is scheduled. */
  async setChannelDefaultPlaylist(
    baseUrl: string,
    organizationId: string,
    channelId: number,
    playlistId: number
  ) {
    const response = await authFetch(
      `${baseUrl}/dashboard/organizations/${organizationId}/channels/${channelId}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ update: { default_playlist_id: playlistId } }),
      }
    );
    return handleResponse(response);
  },

  async fetchChannelByDeviceId(baseUrl: string, deviceId: string) {
    const response = await authFetch(
      `${baseUrl}/dashboard/devices/${deviceId}/channels`,
      {
        method: 'GET',
      }
    );

    if (response.status === 200) {
      return await response.json();
    } else {
      throw new Error('Failed to fetch channel');
    }
  },

  /**
   * Add a channel to a device without replacing existing channels.
   * This method ensures that the specified channel is added to the device
   * while preserving any other channels already associated with it.
   *
   * @param baseUrl API base URL
   * @param deviceId Device ID
   * @param channelId Channel ID to add
   * @returns Promise that resolves when the channel is added
   */
  async addChannelToDevice(
    baseUrl: string,
    deviceId: string,
    channelId: number
  ) {
    return await addChannelToDevice(baseUrl, deviceId, channelId);
  },

  /**
   * Remove a channel from a device.
   *
   * @param baseUrl API base URL
   * @param deviceId Device ID
   * @param channelId Channel ID to remove
   * @returns Promise that resolves when the channel is removed
   */
  async removeChannelFromDevice(
    baseUrl: string,
    deviceId: string,
    channelId: number
  ) {
    return await removeChannelFromDevice(baseUrl, deviceId, channelId);
  },

  /**
   * Andromote installation and open session of a device.
   */
  async getAndromote(baseUrl: string, deviceId: string) {
    const response = await authFetch(andromoteUrl(baseUrl, deviceId), {
      method: 'GET',
      headers: { 'Content-Type': 'application/json' },
    });
    return handleResponse<AndromoteStatus>(response, { parse: true });
  },

  /**
   * Approves an installation that is waiting for approval.
   */
  async approveAndromote(baseUrl: string, deviceId: string) {
    const response = await authFetch(
      `${andromoteUrl(baseUrl, deviceId)}/approve`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' } }
    );
    await handleResponse(response);
  },

  /**
   * Revokes the installation and ends its session.
   */
  async revokeAndromote(baseUrl: string, deviceId: string) {
    const response = await authFetch(andromoteUrl(baseUrl, deviceId), {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
    });
    await handleResponse(response);
  },

  /**
   * Asks the device's Andromote to update itself to the newest version.
   * Rejects with an HttpError whose message is the server's error code
   * (`session_open`, `offline`, `updating`, `up_to_date`, ...).
   */
  async updateAndromote(baseUrl: string, deviceId: string) {
    const response = await authFetch(
      `${andromoteUrl(baseUrl, deviceId)}/update`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' } }
    );
    if (response.status === 409) {
      const body = await response.json().catch(() => null);
      throw new HttpError(String(body?.error || 'conflict'), 409);
    }
    return handleResponse<AndromoteStatus>(response, { parse: true });
  },

  /**
   * Opens a remote session (ending earlier ones) and returns a viewer token.
   */
  async createAndromoteSession(baseUrl: string, deviceId: string) {
    const response = await authFetch(
      `${andromoteUrl(baseUrl, deviceId)}/sessions`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' } }
    );
    return handleResponse<AndromoteSessionGrant>(response, { parse: true });
  },

  /**
   * Fresh viewer token for reconnecting to a session.
   */
  async refreshAndromoteToken(
    baseUrl: string,
    deviceId: string,
    sessionId: string
  ) {
    const response = await authFetch(
      `${andromoteUrl(baseUrl, deviceId)}/sessions/${encodeURIComponent(sessionId)}/token`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' } }
    );
    return handleResponse<{ token: string; relay_path?: string }>(response, {
      parse: true,
    });
  },

  /**
   * Ends a session.
   */
  async endAndromoteSession(
    baseUrl: string,
    deviceId: string,
    sessionId: string
  ) {
    const response = await authFetch(
      `${andromoteUrl(baseUrl, deviceId)}/sessions/${encodeURIComponent(sessionId)}`,
      { method: 'DELETE', headers: { 'Content-Type': 'application/json' } }
    );
    await handleResponse(response);
  },

  /**
   * Audit events, newest first.
   */
  async listAndromoteConnections(
    baseUrl: string,
    deviceId: string,
    limit = 10
  ): Promise<AndromoteConnection[]> {
    const query = new URLSearchParams({ limit: String(limit) });
    const response = await authFetch(
      `${andromoteUrl(baseUrl, deviceId)}/connections?${query}`,
      { method: 'GET', headers: { 'Content-Type': 'application/json' } }
    );
    const result = await handleResponse<{ data: AndromoteConnection[] }>(
      response,
      { parse: true }
    );
    return result?.data ?? [];
  },

  async listAndromoteEvents(
    baseUrl: string,
    deviceId: string,
    page = 1,
    pageSize = 20
  ) {
    const query = new URLSearchParams({
      page: String(page),
      page_size: String(pageSize),
    });
    const response = await authFetch(
      `${andromoteUrl(baseUrl, deviceId)}/events?${query}`,
      { method: 'GET', headers: { 'Content-Type': 'application/json' } }
    );
    const result = await handleResponse<
      AndromoteEventsPage | AndromoteEventsPage['data']
    >(response, { parse: true });
    if (Array.isArray(result)) {
      return { data: result, count: result.length };
    }
    const data = result?.data ?? [];
    return { data, count: result?.count ?? data.length };
  },

  /**
   * Andromote installations of removed devices (admins and device managers).
   */
  async listUnregisteredAndromote(
    baseUrl: string,
    organizationId: string
  ): Promise<AndromoteUnregistered[]> {
    const response = await authFetch(
      `${baseUrl}/dashboard/organizations/${encodeURIComponent(
        organizationId
      )}/andromote/unregistered`,
      { method: 'GET', headers: { 'Content-Type': 'application/json' } }
    );
    const result = await handleResponse<{ data: AndromoteUnregistered[] }>(
      response,
      { parse: true }
    );
    return result?.data ?? [];
  },
};

const andromoteUrl = (baseUrl: string, deviceId: string) =>
  `${baseUrl}/dashboard/devices/${encodeURIComponent(deviceId)}/andromote`;

/**
 * Adds a channel to a device.
 *
 * @param baseUrl API base URL
 * @param deviceId Device ID
 * @param channelId Channel ID to add
 * @returns Promise that resolves when the channel is added
 */
const addChannelToDevice = async (
  baseUrl: string,
  deviceId: string,
  channelId: number
) => {
  const response = await authFetch(
    `${baseUrl}/dashboard/devices/${deviceId}/channels`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ channel_id: channelId }),
    }
  );

  return handleResponse(response);
};

/**
 * Removes a channel from a device.
 *
 * @param baseUrl API base URL
 * @param deviceId Device ID
 * @param channelId Channel ID to remove
 * @returns Promise that resolves when the channel is removed
 */
const removeChannelFromDevice = async (
  baseUrl: string,
  deviceId: string,
  channelId: number
) => {
  const response = await authFetch(
    `${baseUrl}/dashboard/devices/${deviceId}/channels/${channelId}`,
    {
      method: 'DELETE',
      headers: {
        'Content-Type': 'application/json',
      },
    }
  );

  return handleResponse(response);
};

/**
 * Gets all channels of a device.
 *
 * @param baseUrl API base URL
 * @param deviceId Device ID
 * @returns Promise that resolves with the channels of the device
 */
const getChannelsOfDevice = async (baseUrl: string, deviceId: string) => {
  const response = await authFetch(
    `${baseUrl}/dashboard/devices/${deviceId}/channels`,
    {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
      },
    }
  );

  return handleResponse(response, { parse: true });
};

import { JsonPlaylist } from '@castmill/player';
import {
  FetchDataOptions,
  JsonCreator,
  fetchOptionsToQueryString,
  HttpError,
} from '@castmill/ui-common';

import { authFetch } from '../components/auth';
type HandleResponseOptions = {
  parse?: boolean;
};

export interface ChannelDeleteError {
  detail: string;
  devices?: string[];
}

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
  /** Only in resource lists: the user who created the channel. */
  created_by?: JsonCreator | null;
  organization_id: string;
  name: string;
  timezone: string;

  default_playlist_id: number | null;
  default_playlist_name: string | null;
  current_playlist_name: string | null;
  entries: JsonChannelEntry[];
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
      const { errors } = await response.json();
      errorData = errors;
      // Handle both array errors and object errors with detail
      if (Array.isArray(errors)) {
        errMsg = errors.join(', ');
      } else if (typeof errors === 'object' && errors.detail) {
        errMsg = errors.detail;
      } else {
        errMsg = `${errors.detail || response.statusText}`;
      }
    } catch (error) {
      errMsg = `${response.statusText}`;
    }

    // Throw HttpError with status code and error data for better error handling
    throw new HttpError(errMsg, response.status, errorData);
  }
}

export class ChannelsService {
  constructor(
    private baseUrl: string,
    private organizationId: string
  ) {}

  /**
   * Fetch Playlists.
   *
   * @returns { page: number, data: JsonPlaylist[], total: number }
   */
  async fetchPlaylists(fetchDataOptions: FetchDataOptions) {
    const queryString = fetchOptionsToQueryString(fetchDataOptions);
    const response = await authFetch(
      `${this.baseUrl}/dashboard/organizations/${this.organizationId}/playlists?${queryString}`,
      {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
      }
    );

    return handleResponse<{ data: JsonPlaylist[]; count: number }>(response, {
      parse: true,
    });
  }

  /**
   * Fetch Playlist.
   */
  async fetchPlaylist(playlistId: number): Promise<{ data: JsonPlaylist }> {
    const response = await authFetch(
      `${this.baseUrl}/dashboard/organizations/${this.organizationId}/playlists/${playlistId}`,
      {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
      }
    );

    return handleResponse<{ data: JsonPlaylist }>(response, { parse: true });
  }

  /**
   * Adds a Channel.
   *
   * @returns Channel
   */
  async addChannel(name: string, timezone: string, teamId?: number | null) {
    const channelData: { name: string; timezone: string; team_id?: number } = {
      name,
      timezone,
    };
    if (teamId !== null && teamId !== undefined) {
      channelData.team_id = teamId;
    }

    const response = await authFetch(
      `${this.baseUrl}/dashboard/organizations/${this.organizationId}/channels`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ channel: channelData }),
      }
    );

    return handleResponse<{ data: JsonChannel }>(response, { parse: true });
  }

  /**
   * Fetch Channels.
   *
   * @returns { page: number, data: JsonPlaylist[], total: number }
   */
  async fetchChannels(opts: FetchDataOptions) {
    const queryString = fetchOptionsToQueryString(opts);
    const response = await authFetch(
      `${this.baseUrl}/dashboard/organizations/${this.organizationId}/channels?${queryString}`,
      {
        method: 'GET',
      }
    );

    return handleResponse<{ data: JsonChannel[]; count: number }>(response, {
      parse: true,
    });
  }

  /**
   * Fetch channels with tag & team filtering (used by tree view).
   */
  async fetchChannelsFiltered(options: {
    page: number;
    page_size: number;
    sortOptions: { key?: string; direction: string };
    tag_ids?: number[];
    tag_filter_mode?: 'any' | 'all';
    team_id?: number | null;
    missing_tag_group_id?: number;
  }) {
    const query = new URLSearchParams({
      page: options.page.toString(),
      page_size: options.page_size.toString(),
      direction: options.sortOptions.direction,
    });
    if (options.sortOptions.key) {
      query.set('key', options.sortOptions.key);
    }
    if (options.team_id !== undefined && options.team_id !== null) {
      query.set('team_id', options.team_id.toString());
    }
    if (options.tag_ids && options.tag_ids.length > 0) {
      query.set('tag_ids', options.tag_ids.join(','));
    }
    if (options.tag_filter_mode) {
      query.set('tag_filter_mode', options.tag_filter_mode);
    }
    if (options.missing_tag_group_id !== undefined) {
      query.set(
        'missing_tag_group_id',
        options.missing_tag_group_id.toString()
      );
    }
    const response = await authFetch(
      `${this.baseUrl}/dashboard/organizations/${this.organizationId}/channels?${query}`,
      {
        method: 'GET',
      }
    );
    return handleResponse<{ data: JsonChannel[]; count: number }>(response, {
      parse: true,
    });
  }

  async getChannel(channelId: number): Promise<JsonChannel> {
    const response = await authFetch(
      `${this.baseUrl}/dashboard/organizations/${this.organizationId}/channels/${channelId}`,
      {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
      }
    );

    const { data } = await handleResponse<{ data: JsonChannel }>(response, {
      parse: true,
    });
    return data;
  }

  async getChannelEntries(
    channelId: number,
    startDate: number,
    endDate: number
  ) {
    const query = new URLSearchParams({
      start_date: Math.round(startDate).toString(),
      end_date: Math.round(endDate).toString(),
    });

    const response = await authFetch(
      `${this.baseUrl}/dashboard/organizations/${this.organizationId}/channels/${channelId}/entries?${query}`,
      {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
      }
    );

    const entries = await handleResponse<JsonChannelEntry[]>(response, {
      parse: true,
    });
    return entries;
  }

  /**
   * Insert widget into playlist
   */
  async addEntryToChannel(channelId: number, item: Partial<JsonChannelEntry>) {
    const response = await authFetch(
      `${this.baseUrl}/dashboard/organizations/${this.organizationId}/channels/${channelId}/entries`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(item),
      }
    );

    const { data } = await handleResponse<{ data: { id: number } }>(response, {
      parse: true,
    });
    return data;
  }

  async removeEntryFromChannel(channelId: number, entryId: number) {
    const response = await authFetch(
      `${this.baseUrl}/dashboard/organizations/${this.organizationId}/channels/${channelId}/entries/${entryId}`,
      {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
        },
      }
    );

    return handleResponse(response);
  }

  async updateChannelEntry(
    channelId: number,
    entryId: number,
    update: Record<string, any>
  ) {
    const response = await authFetch(
      `${this.baseUrl}/dashboard/organizations/${this.organizationId}/channels/${channelId}/entries/${entryId}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(update),
      }
    );

    return handleResponse(response);
  }

  /**
   * Remove Channel
   * Returns the error data if the channel cannot be removed
   */
  async removeChannel(
    channelId: number
  ): Promise<{ success: boolean; error?: ChannelDeleteError }> {
    const response = await authFetch(
      `${this.baseUrl}/dashboard/organizations/${this.organizationId}/channels/${channelId}`,
      {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
        },
      }
    );

    if (response.status >= 200 && response.status < 300) {
      return { success: true };
    } else if (response.status === 409) {
      try {
        const { errors } = await response.json();
        return {
          success: false,
          error: errors as ChannelDeleteError,
        };
      } catch (error) {
        return {
          success: false,
          error: {
            detail: 'Cannot delete channel that is assigned to devices',
          },
        };
      }
    } else {
      try {
        await handleResponse(response);
        return { success: true };
      } catch (error) {
        return {
          success: false,
          error: { detail: (error as Error).message },
        };
      }
    }
  }

  /**
   * Update playlist
   * */
  async updateChannel(channel: Partial<JsonChannel>) {
    const response = await authFetch(
      `${this.baseUrl}/dashboard/organizations/${this.organizationId}/channels/${channel.id}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ update: channel }),
      }
    );

    return handleResponse(response);
  }
}

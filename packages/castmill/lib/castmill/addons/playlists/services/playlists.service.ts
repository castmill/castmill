import {
  JsonPlaylist,
  JsonWidget,
  JsonWidgetConfig,
  JsonPlaylistItem,
  JsonPlaylistSettings,
} from '@castmill/player';

import { SortOptions, HttpError, Choice } from '@castmill/ui-common';
import { authFetch } from '../../common/services/auth-fetch';

export interface FetchPlaylistsOptions {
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
/**
 * Error from the widget choices endpoint. `code` is the server's error code
 * (e.g. `provider_error`), or `unknown`.
 */
export class WidgetChoicesError extends Error {
  constructor(
    public code: string,
    public status?: number
  ) {
    super(code);
    this.name = 'WidgetChoicesError';
  }
}

export interface WidgetChoicesRequest {
  /** Values of the fields the choice field depends on. */
  options: Record<string, unknown>;
  query: string;
  cursor: string | null;
  values: string[];
}

type HandleResponseOptions = {
  parse?: boolean;
};

export interface PlaylistUpdate {
  name: string;
  description: string;
  settings?: JsonPlaylistSettings & {
    aspect_ratio?: {
      width: number;
      height: number;
    };
  };
}

interface PlaylistItemInsertPayload {
  widget_id: number;
  offset: number;
  duration?: number;
  options: Record<string, any>;
  prev_item_id?: number;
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
      const jsonResponse = await response.json();
      errorData = jsonResponse.errors;
      errMsg = `${errorData.detail || response.statusText}`;
    } catch (error) {
      errMsg = `${response.statusText}`;
    }
    // Throw HttpError with status code and error data for better error handling
    const httpError = new HttpError(errMsg, response.status);
    // Attach additional error data (like channels list) to the error object
    (httpError as any).errorData = errorData;
    throw httpError;
  }
}

export const PlaylistsService = {
  /**
   * Adds a playlist.
   *
   * @returns JsonPlaylist
   */
  async addPlaylist(
    baseUrl: string,
    organizationId: string,
    name: string,
    aspectRatio?: { width: number; height: number },
    teamId?: number | null
  ) {
    const playlistData: {
      name: string;
      team_id?: number;
      settings?: {
        aspect_ratio?: { width: number; height: number };
      };
    } = { name };

    if (teamId !== null && teamId !== undefined) {
      playlistData.team_id = teamId;
    }

    if (aspectRatio) {
      playlistData.settings = {
        aspect_ratio: aspectRatio,
      };
    }

    const response = await authFetch(
      `${baseUrl}/dashboard/organizations/${organizationId}/playlists`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ playlist: playlistData }),
      }
    );

    return handleResponse<{ data: JsonPlaylist }>(response, { parse: true });
  },

  /**
   * Fetch Playlists.
   *
   * @returns { page: number, data: JsonPlaylist[], total: number }
   */
  async fetchPlaylists(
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
    }: FetchPlaylistsOptions
  ) {
    const filtersToString = (filters: Record<string, string | boolean>) => {
      return Object.entries(filters)
        .map(([key, value]) =>
          typeof value === 'boolean' ? `${key}` : `${key}:${value}`
        )
        .join(',');
    };

    const query = {
      ...sortOptions,
      page_size: page_size.toString(),
      page: page.toString(),
    } as Record<string, string>;

    if (search) {
      query['search'] = search;
    }

    if (filters) {
      query['filters'] = filtersToString(filters);
    }

    if (team_id !== undefined && team_id !== null) {
      query['team_id'] = team_id.toString();
    }

    if (tag_ids && tag_ids.length > 0) {
      query['tag_ids'] = tag_ids.join(',');
    }

    if (tag_filter_mode) {
      query['tag_filter_mode'] = tag_filter_mode;
    }

    if (missing_tag_group_id !== undefined) {
      query['missing_tag_group_id'] = missing_tag_group_id.toString();
    }

    const queryString = new URLSearchParams(query).toString();

    const response = await authFetch(
      `${baseUrl}/dashboard/organizations/${organizationId}/playlists?${queryString}`,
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
  },

  async getPlaylist(
    baseUrl: string,
    organizationId: string,
    playlistId: number
  ) {
    const response = await authFetch(
      `${baseUrl}/dashboard/organizations/${organizationId}/playlists/${playlistId}`,
      {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
      }
    );

    const { data } = await handleResponse<{ data: JsonPlaylist }>(response, {
      parse: true,
    });
    return data;
  },

  /**
   * Insert widget into playlist
   */
  async insertWidgetIntoPlaylist(
    baseUrl: string,
    organizationId: string,
    playlistId: number,
    item: PlaylistItemInsertPayload
  ) {
    const response = await authFetch(
      `${baseUrl}/dashboard/organizations/${organizationId}/playlists/${playlistId}/items`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(item),
      }
    );

    const { data } = await handleResponse<{
      data: { id: number; widget_config_id: string };
    }>(response, {
      parse: true,
    });
    return data;
  },

  async removeItemFromPlaylist(
    baseUrl: string,
    organizationId: string,
    playlistId: number,
    itemId: number
  ) {
    const response = await authFetch(
      `${baseUrl}/dashboard/organizations/${organizationId}/playlists/${playlistId}/items/${itemId}`,
      {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
        },
      }
    );

    return handleResponse(response);
  },

  async updateItemInPlaylist(
    baseUrl: string,
    organizationId: string,
    playlistId: number,
    itemId: number,
    options: Partial<JsonPlaylistItem>
  ) {
    const response = await authFetch(
      `${baseUrl}/dashboard/organizations/${organizationId}/playlists/${playlistId}/items/${itemId}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ options }),
      }
    );

    return handleResponse(response);
  },

  async updateWidgetConfig(
    baseUrl: string,
    organizationId: string,
    playlistId: number,
    itemId: number,
    config: Omit<JsonWidgetConfig, 'id' | 'widget_id'>
  ) {
    const response = await authFetch(
      `${baseUrl}/dashboard/organizations/${organizationId}/playlists/${playlistId}/items/${itemId}/config`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ config }),
      }
    );

    return handleResponse(response);
  },

  async moveItemInPlaylist(
    baseUrl: string,
    organizationId: string,
    playlistId: number,
    itemId: number,
    targetId: number | null
  ) {
    const response = await authFetch(
      `${baseUrl}/dashboard/organizations/${organizationId}/playlists/${playlistId}/items/${itemId}`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ target_id: targetId }),
      }
    );

    return handleResponse(response);
  },

  /**
   * Remove Playlist
   */
  async removePlaylist(
    baseUrl: string,
    organizationId: string,
    playlistId: number
  ) {
    const response = await authFetch(
      `${baseUrl}/dashboard/organizations/${organizationId}/playlists/${playlistId}`,
      {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
        },
      }
    );

    await handleResponse(response);
  },

  /**
   * Update playlist
   * */
  async updatePlaylist(
    baseUrl: string,
    organizationId: string,
    playlistId: string,
    playlist: PlaylistUpdate
  ) {
    const response = await authFetch(
      `${baseUrl}/dashboard/organizations/${organizationId}/playlists/${playlistId}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ update: playlist }),
      }
    );

    await handleResponse(response);
  },

  async getWidgets(baseUrl: string, organizationId: string, search?: string) {
    const query: Record<string, string> = { page: '1', page_size: '100' };

    if (search) {
      query['search'] = search;
    }

    const widgets: JsonWidget[] = [];
    let page = 1;
    let count = 0;

    do {
      query.page = String(page);
      const queryString = new URLSearchParams(query).toString();
      const url = `${baseUrl}/dashboard/organizations/${organizationId}/widgets?${queryString}`;
      const response = await authFetch(url, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
      });
      const result = await handleResponse<{
        data: JsonWidget[];
        count: number;
      }>(response, { parse: true });
      count = result.count;
      if (result.data.length === 0 && widgets.length < count) {
        throw new Error(
          'Widget pagination returned an empty page before completion'
        );
      }
      widgets.push(...result.data);
      page += 1;
    } while (widgets.length < count);

    return { data: widgets, count };
  },

  /**
   * Check if a widget's integration credentials are configured.
   *
   * @param baseUrl - The base URL of the server
   * @param organizationId - The organization ID
   * @param widgetId - The widget ID to check
   * @returns Promise with credentials status
   */
  async checkWidgetCredentials(
    baseUrl: string,
    organizationId: string,
    widgetId: number
  ): Promise<{
    configured: boolean;
    missing_integrations: string[];
  }> {
    const url = `${baseUrl}/dashboard/organizations/${organizationId}/widgets/${widgetId}/credentials-status`;

    const response = await authFetch(url, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
      },
    });

    const result = await handleResponse<{
      data: {
        configured: boolean;
        missing_integrations: string[];
      };
    }>(response, { parse: true });

    return result.data;
  },

  /**
   * Prefetch integration data for a widget before it's added to a playlist.
   * This warms up the cache so that when the widget is actually inserted,
   * the data is already available, improving perceived performance.
   *
   * @param baseUrl - The base URL of the server
   * @param organizationId - The organization ID
   * @param widgetId - The widget ID to prefetch data for
   * @param options - Optional widget options for discriminator calculation
   * @param opts.widgetConfigId - Existing widget config used to authorize and
   *   scope config-specific preview data
   * @param opts.preview - When true the fetch is ephemeral: the server caches
   *   the data but does not create a background polling scheduler for these
   *   options (used by the live preview while the user edits a widget).
   * @returns Promise with prefetch result (data, status, etc.)
   */
  async prefetchWidgetData(
    baseUrl: string,
    organizationId: string,
    widgetId: number,
    options?: Record<string, any>,
    opts?: { preview?: boolean; widgetConfigId?: string }
  ): Promise<{
    data: Record<string, any> | null;
    discriminator_id?: string | null;
    status:
      | 'cached'
      | 'fetched'
      | 'error'
      | 'credentials_required'
      | 'no_integration';
    message?: string;
  }> {
    try {
      const url = `${baseUrl}/dashboard/organizations/${organizationId}/widgets/${widgetId}/prefetch-data`;
      const response = await authFetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          options: options || {},
          preview: opts?.preview === true,
          widget_config_id: opts?.widgetConfigId,
        }),
      });

      if (response.status === 204) {
        // No integrations for this widget
        return { data: null, status: 'no_integration' };
      }

      if (response.ok) {
        return await response.json();
      }

      return { data: null, status: 'error', message: 'Failed to prefetch' };
    } catch (error) {
      console.warn('Failed to prefetch widget data:', error);
      return { data: null, status: 'error', message: String(error) };
    }
  },

  /**
   * Lists the integration-provided choices for a widget option field.
   *
   * @throws WidgetChoicesError with the server's error code.
   */
  async listWidgetChoices(
    baseUrl: string,
    organizationId: string,
    widgetId: number | string,
    field: string,
    request: WidgetChoicesRequest
  ): Promise<{ items: Choice[]; next: string | null }> {
    const url = `${baseUrl}/dashboard/organizations/${organizationId}/widgets/${encodeURIComponent(
      String(widgetId)
    )}/choices/${encodeURIComponent(field)}`;

    let response: Response;
    try {
      response = await authFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
    } catch {
      throw new WidgetChoicesError('network_error');
    }

    const body = await response.json().catch(() => null);

    if (!response.ok) {
      const code =
        body && typeof body.error === 'string' ? body.error : 'unknown';
      throw new WidgetChoicesError(code, response.status);
    }

    return {
      items: Array.isArray(body?.items) ? body.items : [],
      next: typeof body?.next === 'string' ? body.next : null,
    };
  },

  /**
   * Fetch integration data for a widget config.
   * This triggers an on-demand fetch if no cached data exists.
   *
   * @param baseUrl - The base URL of the server
   * @param widgetConfigId - The widget config ID
   * @returns Promise with the integration data or null if not available
   */
  async fetchWidgetConfigData(
    baseUrl: string,
    widgetConfigId: string
  ): Promise<Record<string, any> | null> {
    try {
      const url = `${baseUrl}/dashboard/widget-configs/${widgetConfigId}/data`;
      const response = await authFetch(url);

      if (response.ok) {
        const result = await response.json();
        if (result.data) {
          return result.data;
        }
      }
      return null;
    } catch (error) {
      console.warn('Failed to fetch widget config data:', error);
      return null;
    }
  },
};

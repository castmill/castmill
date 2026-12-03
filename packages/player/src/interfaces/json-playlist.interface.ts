// Note: Currently this is a duplicate of the JsonPlaylist interface in packages/device/src/interfaces/json-playlist.ts
// Temporary until we can figure out how to refactor the interface from the device package.
import { JsonPlaylistItem } from './json-playlist-item.interface';
import { JsonPlaylistTransition } from '../transitions/playlist-transition';

export interface JsonPlaylistSettings {
  /** Transition between consecutive items, see `resolvePlaylistTransition`. */
  transition?: JsonPlaylistTransition | null;
  [key: string]: any;
}
export interface JsonPlaylist {
  id: number;
  name: string;
  status: 'draft' | 'live' | 'archived';
  items: JsonPlaylistItem[];
  settings?: JsonPlaylistSettings;
  /** The organization's display locale, used by template formatters. */
  locale?: string;
  inserted_at?: string;
  updated_at?: string;
  /** Only in dashboard resource lists: the user who created the playlist. */
  created_by?: { id: string; name: string | null } | null;
}

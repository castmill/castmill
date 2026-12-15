import { JsonWidget } from './json-widget.interface';
import { JsonWidgetConfig } from './json-widget-config.interface';
import { JsonPlaylistTransition } from '../transitions/playlist-transition';

export interface JsonPlaylistItem {
  id: number;
  duration: number;
  offset: number;
  widget: JsonWidget;
  slack: number;
  name: string;

  config: JsonWidgetConfig;
  /**
   * Transition from the previous item into this one (from the last item for
   * the first). Overrides the playlist transition; missing or null keeps it.
   */
  transition?: JsonPlaylistTransition | null;
  inserted_at?: string;
  updated_at?: string;

  // Error message if integration data fetch failed
  integration_error?: string;
}

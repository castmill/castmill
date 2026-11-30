import { JSX } from 'solid-js';

import { JsonWidget } from './json-widget.interface';
import { JsonWidgetConfig } from './json-widget-config.interface';
import { JsonPlaylistTransition } from '../transitions/playlist-transition';
export interface JsonLayer {
  name: string;
  duration?: number;
  slack: number;
  config: JsonWidgetConfig;
  widget: JsonWidget;
  /** Overrides the playlist transition into this layer, see `resolveItemTransition`. */
  transition?: JsonPlaylistTransition | null;
  style?: JSX.CSSProperties;
}

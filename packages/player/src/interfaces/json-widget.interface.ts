/**
 * JsonWidget
 *
 * Represents the JSON object return by the server for a widget.
 *
 */

import { Schema } from './schema.interface';
import { JsonWidgetTemplate } from './json-widget-template';

/**
 * A custom font loaded with the widget. Every font must load before the widget
 * renders, unless it is `optional`: a failed optional font is logged and the
 * widget renders with its CSS fallback families.
 */
export interface JsonWidgetFont {
  url: string;
  name: string;
  optional?: boolean;
}

export interface JsonWidget {
  id?: number;
  name: string;
  slug?: string;
  description?: string;
  template: JsonWidgetTemplate;
  options_schema?: Schema;
  data_schema?: Schema;
  meta?: any;
  icon?: string;
  small_icon?: string;
  aspect_ratio?: string;
  update_interval_seconds?: number;
  // Availability for the requesting organization (dashboard API only)
  scope?: 'system' | 'network' | 'organization' | 'unassigned';
  // Whether the requesting organization owns (and may change or delete) the widget
  can_manage?: boolean;
  // Custom fonts included with the widget
  fonts?: JsonWidgetFont[];
  // Original assets definition from widget.json
  assets?: {
    icons?: Record<
      string,
      { path: string; type: string; description?: string }
    >;
    images?: Record<
      string,
      { path: string; type: string; description?: string }
    >;
    fonts?: Record<
      string,
      { path: string; name: string; type: string; description?: string }
    >;
    styles?: Record<
      string,
      { path: string; type: string; description?: string }
    >;
  };
  // Widget-provided translations keyed by locale code
  translations?: Record<
    string,
    {
      name?: string;
      description?: string;
      options?: Record<
        string,
        {
          label?: string;
          description?: string;
          placeholder?: string;
          /** Labels of `enum` values, keyed by value. */
          values?: Record<string, string>;
        }
      >;
    }
  >;
}

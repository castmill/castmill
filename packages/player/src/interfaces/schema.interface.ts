/**
 * Represents a schema for a document.
 *
 */
export type SimpleType = 'string' | 'number' | 'boolean';
export type ComplexType = 'map' | 'list';

/**
 * Location value structure with coordinates and address information.
 * Coordinates (lat/lng) are the source of truth.
 */
export interface LocationValue {
  /** Latitude coordinate (-90 to 90) */
  lat: number;
  /** Longitude coordinate (-180 to 180) */
  lng: number;
  /** Human-readable address (optional) */
  address?: string;
  /** City name (optional) */
  city?: string;
  /** Country name (optional) */
  country?: string;
  /** Postal/ZIP code (optional) */
  postalCode?: string;
}

/**
 * Takes a field's values from a list provided by the widget's integration
 * (e.g. listings or photos) instead of free input. See
 * agents/systems/WIDGET-OPTION-CHOICES.md.
 */
export interface ChoicesAttributes {
  /** Name of the choice list the integration provides. */
  list: string;
  display?: 'list' | 'cards' | 'grid';
  search?: boolean;
  /** Several values; only on list fields. */
  multiple?: boolean;
  /** With multiple: the selection order is kept and can be changed. */
  ordered?: boolean;
  min?: number;
  max?: number;
  /** Fields whose values the provider needs. */
  depends_on?: string[];
}

/**
 * Shows a top-level options field only while every referenced field (a
 * string, number or boolean without its own condition) has one of the listed
 * values, or its default does. Hidden fields are not required and their values
 * are not saved.
 */
export type VisibleWhen = Record<string, Array<string | number | boolean>>;

export interface FieldAttributes {
  type: SimpleType;
  required?: boolean;
  default?: string | number | boolean;
  description?: string;
  min?: number;
  max?: number;
  order?: number;
  /** Only on string fields: the allowed values, shown as a select. */
  enum?: string[];
  strict_enum?: boolean;
  nonblank?: boolean;
  /** Only on string fields. */
  choices?: ChoicesAttributes;
  visible_when?: VisibleWhen;
}

export interface ReferenceAttributes {
  type: 'ref';
  required?: boolean;
  /** A selected media file may be unavailable without holding playback. */
  optional_playback?: boolean;
  collection: string;
  description?: string;
  visible_when?: VisibleWhen;
}

export interface ComplexFieldAttributes {
  type: ComplexType;
  schema: Schema;
  required?: boolean;
  default?: any;
  visible_when?: VisibleWhen;
}

/**
 * A list field. With `choices`, items must be strings.
 */
export interface ListFieldAttributes {
  type: 'list';
  items: SimpleType | FieldAttributes | { type: 'map'; schema: Schema };
  min?: number;
  max?: number;
  required?: boolean;
  default?: any[];
  description?: string;
  order?: number;
  choices?: ChoicesAttributes;
  visible_when?: VisibleWhen;
}

/**
 * Schema attributes for a location field.
 * Allows selecting a geographic location with coordinates and address.
 */
export interface LocationFieldAttributes {
  type: 'location';
  required?: boolean;
  description?: string;
  order?: number;
  /** Default location value */
  default?: LocationValue;
  /** Initial zoom level for the map (1-18, default: 13) */
  defaultZoom?: number;
  visible_when?: VisibleWhen;
}

/**
 * Represents a zone/container within a layout.
 * All dimensions are percentages (0-100) for resolution independence.
 */
export interface LayoutZone {
  /** Unique identifier for the zone */
  id: string;
  /** Human-readable name for the zone */
  name: string;
  /** Position and size as percentages of the layout area */
  rect: {
    /** X position as percentage (0-100) */
    x: number;
    /** Y position as percentage (0-100) */
    y: number;
    /** Width as percentage (0-100) */
    width: number;
    /** Height as percentage (0-100) */
    height: number;
  };
  /** Z-order for overlapping zones (higher = on top) */
  zIndex: number;
  /** The playlist ID to display in this zone */
  playlistId?: number;
}

/**
 * Value structure for layout option type.
 * Defines a resolution-independent multi-zone layout.
 */
export interface LayoutOptionValue {
  /** Aspect ratio of the layout (e.g., "16:9", "9:16", "4:3") */
  aspectRatio: string;
  /** Array of zones/containers in the layout */
  zones: LayoutZone[];
}

/**
 * Schema attributes for a layout option field.
 * Used in widget options_schema to define a layout editor field.
 */
export interface LayoutFieldAttributes {
  type: 'layout';
  required?: boolean;
  description?: string;
  order?: number;
  /** Default layout configuration */
  default?: LayoutOptionValue;
  /** Available aspect ratio presets */
  aspectRatios?: string[];
  visible_when?: VisibleWhen;
}

/**
 * Value structure for layout reference with zone-playlist assignments.
 * Used when a widget references an existing layout and assigns playlists to zones.
 */
export interface LayoutRefValue {
  /** The ID of the referenced layout */
  layoutId: number;
  /** The aspect ratio of the layout */
  aspectRatio: string;
  /** The zones from the layout (stored for player rendering) */
  zones: {
    zones: Array<{
      id: string;
      name: string;
      rect: { x: number; y: number; width: number; height: number };
      zIndex: number;
    }>;
  };
  /** Map of zone ID to playlist assignment */
  zonePlaylistMap: Record<string, { playlistId: number; playlist?: any }>;
}

/**
 * Schema attributes for a layout reference field.
 * Allows selecting an existing layout and assigning playlists to its zones.
 */
export interface LayoutRefFieldAttributes {
  type: 'layout-ref';
  required?: boolean;
  description?: string;
  order?: number;
  visible_when?: VisibleWhen;
}

export type Schema = {
  [fieldName: string]:
    | SimpleType
    | FieldAttributes
    | ComplexFieldAttributes
    | ListFieldAttributes
    | ReferenceAttributes
    | LayoutFieldAttributes
    | LayoutRefFieldAttributes
    | LocationFieldAttributes;
};

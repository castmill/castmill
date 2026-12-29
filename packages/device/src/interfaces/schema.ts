/**
 * Represents a schema for a document.
 *
 */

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

type SimpleType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'color'
  | 'url'
  | 'location';
type ComplexType = 'map' | 'list';

interface BaseAttributes {
  label?: string;
  placeholder?: string;
  help?: string;
  required?: boolean;
  default?: any;
}

interface FieldAttributes extends BaseAttributes {
  type: SimpleType;
  strict_enum?: boolean;
  nonblank?: boolean;
  default?: string | number | boolean;
}

interface ReferenceAttributes extends BaseAttributes {
  type: 'ref';
  collection: string;
  optional_playback?: boolean;
}

interface ComplexFieldAttributes extends BaseAttributes {
  type: ComplexType;
  schema: Schema;
  default?: any;
}

/**
 * A list of simple values or structured entries.
 * Mirrors the player's ListFieldAttributes.
 */
interface ListFieldAttributes extends BaseAttributes {
  type: 'list';
  items: SimpleType | FieldAttributes | { type: 'map'; schema: Schema };
  min?: number;
  max?: number;
  default?: any[];
  description?: string;
  order?: number;
  choices?: object;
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
interface LayoutFieldAttributes extends BaseAttributes {
  type: 'layout';
  /** Default layout configuration */
  default?: LayoutOptionValue;
  /** Available aspect ratio presets */
  aspectRatios?: string[];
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
interface LayoutRefFieldAttributes extends BaseAttributes {
  type: 'layout-ref';
}

/**
 * Schema attributes for a location field.
 * Allows selecting a geographic location with coordinates and address.
 */
interface LocationFieldAttributes extends BaseAttributes {
  type: 'location';
  /** Default location value */
  default?: LocationValue;
  /** Initial zoom level for the map (1-18, default: 13) */
  defaultZoom?: number;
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

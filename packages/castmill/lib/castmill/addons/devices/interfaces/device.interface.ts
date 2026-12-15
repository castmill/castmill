import type { DeviceInfo, Orientation, OsUpdateStatus } from '@castmill/device';
import type { JsonCreator } from '@castmill/ui-common';

type DeviceCapabilities = NonNullable<DeviceInfo['capabilities']>;

export interface Device {
  id: string;
  /** Only in resource lists: the user who registered the device. */
  created_by?: JsonCreator | null;
  name: string;
  description: string;
  orientation?: Orientation;
  orientation_status?: {
    orientation: Orientation;
    status: 'applied' | 'error';
    mode: 'native' | 'css' | 'unknown';
  } | null;
  online: boolean;
  last_online: Date;
  location: string;
  /** Set in the dashboard: where the device is. */
  loc_lat?: number | null;
  loc_long?: number | null;
  loc_address?: string | null;
  city: string;
  country: string;
  last_ip: string;
  inserted_at: Date;
  updated_at: Date;
  autorecover_until?: string | null;
  /** Castmill OS: this device's override of the organization's OS update policy. */
  os_update?: OsUpdateOverride | null;
  /** Castmill OS: the last OS update status the device reported. */
  os_status?: (OsUpdateStatus & { received_at?: string }) | null;
  /** Castmill OS: what the device last reported about its PC's outputs. */
  displays_report?: { revision?: number; received_at?: string } | null;
  info?:
    | (Partial<DeviceInfo> & { capabilities?: Partial<DeviceCapabilities> })
    | null;
  timezone?: string;
  user_agent?: string;
  version?: string;
  log_level: 'info' | 'warning' | 'error' | 'debug' | 'critical' | 'trace';
}

/** A device's choice of Castmill OS version. */
export interface OsUpdateOverride {
  mode: 'follow' | 'version';
  version?: string | null;
  /** Activate right away instead of in the maintenance window. */
  now?: boolean;
}

/** An organization's Castmill OS update policy. */
export interface OsUpdatePolicy {
  mode: 'manual' | 'latest' | 'version';
  version?: string | null;
  prereleases: boolean;
}

/** A Castmill OS release imported from GitHub. */
export interface OsRelease {
  version: string;
  prerelease: boolean;
  security: boolean;
  published_at: string;
  notes_url?: string | null;
  artifacts: Record<string, { url: string; sha256: string; size: number }>;
}

/** An installed version and the newest one on the update host. */
export interface PlayerUpdateStatus {
  current: string | null;
  latest: string | null;
  /** The newest version is newer (or the installed one is unknown). */
  available: boolean;
}

/**
 * Android and webOS player updates (`GET /dashboard/devices/:id/updates`).
 * `app` and `firmware` are null for what the device can't update this way.
 */
export interface PlayerUpdates {
  configured: boolean;
  app: PlayerUpdateStatus | null;
  firmware: PlayerUpdateStatus | null;
}

/** A video wall of a Castmill OS PC: a grid of outputs that one device fills. */
export interface DisplayWall {
  /** Columns x rows, e.g. "2x1". */
  grid: string;
  /** Row by row; the first output's device shows the wall. */
  outputs: string[];
  /** Gap between screens in pixels: horizontal, vertical. */
  bezel: [number, number];
}

/** One output (HDMI or DisplayPort socket) of a Castmill OS PC. */
export interface DisplayOutput {
  name: string;
  /** The number "Identify" shows on the screen. */
  number: number;
  connected: boolean;
  /** For example "1920x1080@60"; empty when unknown. */
  mode: string;
  /** A device of another organization uses it: it can't be changed here. */
  in_use: boolean;
  /** This organization's device on the output. */
  device: { id: string; name: string; online: boolean } | null;
}

/** The "Screens" section of a Castmill OS device (castmill-os ADR-0013). */
export interface DisplaysView {
  host: string;
  /** The output of the device the section was opened for. */
  output: string;
  /**
   * Devices of another organization are registered on this PC: its walls
   * can't be changed or identified from Castmill.
   */
  shared: boolean;
  revision: number;
  /** The PC hasn't applied the last change yet, or undid it (see errors). */
  pending: boolean;
  /** The PC is checking that the new layout works. */
  trial: boolean;
  errors: string[];
  outputs: DisplayOutput[];
  walls: DisplayWall[];
}

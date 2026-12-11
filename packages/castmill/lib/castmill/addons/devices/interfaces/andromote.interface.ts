export type AndromoteInstallationStatus = 'pending' | 'active' | 'revoked';

export type AndromoteRootMode = 'su' | 'adb' | 'shell';

export interface AndromoteScreen {
  width: number;
  height: number;
  rotation: number;
  density: number;
}

export interface AndromoteInstallation {
  status: AndromoteInstallationStatus;
  online: boolean;
  last_seen_at: string | null;
  app_version?: string | null;
  agent_version?: string | null;
  android_version?: string | null;
  sdk_int?: number | null;
  model?: string | null;
  root_mode?: AndromoteRootMode | string | null;
  id_source?: string | null;
  capabilities?: Record<string, boolean> | null;
  screen?: AndromoteScreen | null;
  /** The newest published Andromote version (false/null when unknown). */
  update?: AndromoteUpdateInfo | false | null;
  /** The latest remote self-update of the app. */
  app_update?: AndromoteAppUpdate | null;
}

export interface AndromoteUpdateInfo {
  current: string | null;
  latest: string | null;
  available: boolean;
}

export type AndromoteAppUpdateState =
  | 'requested'
  | 'downloading'
  | 'verifying'
  | 'preflight'
  | 'installing'
  | 'probation'
  | 'succeeded'
  | 'failed'
  | 'rolled_back';

export interface AndromoteAppUpdate {
  state: AndromoteAppUpdateState;
  version: string;
  from_version?: string | null;
  error?: string | null;
  requested_at?: string | null;
  updated_at?: string | null;
}

export interface AndromoteSessionSummary {
  id: string;
  status: 'requested' | 'active' | 'ended';
  user_id: string | null;
  inserted_at: string;
  /** Optional display fields; shown when the backend includes them. */
  user_name?: string | null;
  user_email?: string | null;
}

export interface AndromoteStatus {
  installation: AndromoteInstallation | null;
  session: AndromoteSessionSummary | null;
}

export interface AndromoteSessionGrant {
  session: { id: string; status: string };
  token: string;
  relay_path: string;
}

export interface AndromoteEvent {
  id: number | string;
  event_type: string;
  inserted_at: string;
  session_id?: string | null;
  user_id?: string | null;
  user_name?: string | null;
  user_email?: string | null;
  ip?: string | null;
  metadata?: Record<string, any> | null;
}

/** A remote session that reached the device. */
export interface AndromoteConnection {
  id: string;
  status: 'requested' | 'active' | 'ended';
  end_reason?: string | null;
  client_ip?: string | null;
  started_at: string;
  ended_at?: string | null;
  user_id?: string | null;
  user_name?: string | null;
  user_email?: string | null;
}

export interface AndromoteEventsPage {
  data: AndromoteEvent[];
  count: number;
}

/** Andromote on a device that was removed from Castmill. */
export interface AndromoteUnregistered {
  id: string;
  device_name: string | null;
  hardware_id: string | null;
  online: boolean;
  last_seen_at: string | null;
  last_ip: string | null;
  unregistered_at: string | null;
  model?: string | null;
  android_version?: string | null;
  app_version?: string | null;
  session: { id: string; status: string; user_id: string | null } | null;
}

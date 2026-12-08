import type {
  DeviceInfo,
  HardwareCapabilities,
  TelemetryData,
} from '@castmill/device';

export type HardwareInfo = Pick<
  DeviceInfo,
  'cpu' | 'memory' | 'display' | 'videoDecoding'
>;

export interface PrivilegeStatus {
  privileged: boolean;
  /** Asking again later may return privileged. */
  pending?: boolean;
  /** When the native check is retried next (pending only). */
  retryAfterMs?: number;
}

export interface CastmillPlugin {
  /**
   * Whether the app can run privileged commands (root or a local adb shell),
   * which reboot, shutdown and updates need.
   */
  getPrivileges(): Promise<PrivilegeStatus>;

  /**
   * Restart the Castmill application. Works without privileges.
   */
  restart(): Promise<void>;

  /**
   * Reboot the device. Needs privileges.
   */
  reboot(): Promise<void>;

  /**
   * Power off the device. Needs privileges.
   */
  shutdown(): Promise<void>;

  /**
   * Quit the Castmill application.
   */
  quit(): Promise<void>;

  /**
   * Install a newer app version from the update manifest at manifestUrl.
   * Needs privileges. `updated` is false when the app is up to date.
   */
  installUpdate(options: {
    manifestUrl: string;
  }): Promise<{ updated: boolean }>;

  /**
   * Clear the WebView's HTTP cache.
   */
  clearCache(): Promise<void>;

  /**
   * Memory, storage, CPU, temperature, network and uptime readings.
   */
  getTelemetry(): Promise<TelemetryData>;

  /**
   * CPU, installed memory, display mode and hardware video formats.
   */
  getHardwareInfo(): Promise<HardwareInfo>;

  /**
   * What the hardware can do: the displays it drives and how many videos its
   * hardware decoders can play at once. Unknown values are left out.
   */
  getHardwareCapabilities(): Promise<HardwareCapabilities>;
}

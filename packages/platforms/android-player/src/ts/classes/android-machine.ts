import { Device } from '@capacitor/device';
import { App } from '@capacitor/app';
import { Preferences } from '@capacitor/preferences';
import {
  Machine,
  DeviceInfo,
  SettingKey,
  TelemetryData,
  HardwareCapabilities,
  getBrowserLocation,
  pickHardwareInfo,
  DEFAULT_SERVERS,
  getServerUpdateUrl,
  updateFileUrl,
  type DeviceServer,
} from '@castmill/device';
import { Castmill } from '../../plugins/castmill';

export interface AndroidMachineOptions {
  /**
   * The app can run privileged commands (root or a local adb shell). Reboot,
   * shutdown and updates are only offered then.
   */
  privileged?: boolean;
  /**
   * Update manifest URL for servers without an update host (e.g. a custom
   * server).
   */
  updateUrl?: string;
  /**
   * The build's servers (default `DEFAULT_SERVERS`). The player updates from
   * the update host of the server it is connected to; app updates are only
   * offered when a server has one or `updateUrl` is set.
   */
  servers?: readonly DeviceServer[];
}

/** The GL renderer (GPU) name, when the WebView exposes it. */
export function getWebglRenderer(doc: Document = document): string | undefined {
  try {
    const canvas = doc.createElement('canvas');
    const gl = (canvas.getContext('webgl') ||
      canvas.getContext('experimental-webgl')) as WebGLRenderingContext | null;
    if (!gl) return undefined;
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    const renderer = gl.getParameter(
      debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER
    );
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return typeof renderer === 'string' && renderer !== ''
      ? renderer
      : undefined;
  } catch {
    return undefined;
  }
}

export class AndroidMachine implements Machine {
  /**
   * Creates the machine with the maintenance actions this device supports.
   * The Device reports a capability for every method that is present.
   */
  static async create(
    updateUrl: string | undefined = import.meta.env.VITE_ANDROID_UPDATE_URL
  ): Promise<AndroidMachine> {
    let privileged = false;
    let pending = false;
    let retryAfterMs: number | undefined;
    try {
      ({
        privileged,
        pending = false,
        retryAfterMs,
      } = await Castmill.getPrivileges());
    } catch (error) {
      console.error(`Unable to check device privileges: ${error}`);
    }
    const machine = new AndroidMachine({ privileged, updateUrl });
    if (pending) void machine.awaitPrivileges(retryAfterMs);
    return machine;
  }

  reboot?: () => Promise<void>;
  shutdown?: () => Promise<void>;
  update?: () => Promise<void>;

  private updateUrl?: string;
  private servers: readonly DeviceServer[];
  private capabilityListeners: Array<() => void> = [];

  constructor(options: AndroidMachineOptions = {}) {
    this.updateUrl = options.updateUrl;
    this.servers = options.servers ?? DEFAULT_SERVERS;
    if (options.privileged) this.enablePrivilegedActions();
  }

  private enablePrivilegedActions() {
    this.reboot = () => Castmill.reboot();
    this.shutdown = () => Castmill.shutdown();
    if (this.updateUrl || this.servers.some((server) => server.updateUrl)) {
      // Resolves without restarting when the app is up to date; after an
      // install Android kills the app and starts the new version.
      this.update = async () => {
        await Castmill.installUpdate({
          manifestUrl: await this.getUpdateManifestUrl(),
        });
      };
    }
  }

  /** The manifest on the update host of the server the player uses. */
  private async getUpdateManifestUrl(): Promise<string> {
    const updateUrl = getServerUpdateUrl(
      await this.getSetting('BASE_URL'),
      this.servers
    );
    if (updateUrl) return updateFileUrl(updateUrl, { type: 'android-app' });
    if (this.updateUrl) return this.updateUrl;
    throw new Error('No update server is configured for this Castmill server');
  }

  /**
   * Keeps waiting for a privilege check that outlived the startup deadline,
   * e.g. while someone grants root on the screen, and then offers the
   * privileged actions. Each native call waits for the check up to its
   * deadline. A failed check is retried natively later (e.g. when adb comes
   * up), so then the next call waits until that retry is due.
   */
  private async awaitPrivileges(
    waitMs = 0,
    retryDelayMs = 1000
  ): Promise<void> {
    for (;;) {
      if (waitMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
      let result: Awaited<ReturnType<typeof Castmill.getPrivileges>>;
      try {
        result = await Castmill.getPrivileges();
      } catch (error) {
        console.error(`Unable to check device privileges: ${error}`);
        return;
      }
      if (result.privileged) {
        this.enablePrivilegedActions();
        for (const listener of this.capabilityListeners.slice()) listener();
        return;
      }
      if (!result.pending) return;
      waitMs = Math.max(retryDelayMs, result.retryAfterMs ?? 0);
    }
  }

  onCapabilitiesChange(listener: () => void): () => void {
    this.capabilityListeners.push(listener);
    return () => {
      const index = this.capabilityListeners.indexOf(listener);
      if (index !== -1) this.capabilityListeners.splice(index, 1);
    };
  }

  supportsRemoteManagement(): boolean {
    return true;
  }

  async setSetting(key: SettingKey, value: string): Promise<void> {
    await Preferences.set({
      key,
      value,
    });
  }

  async getSetting(key: SettingKey): Promise<string | null> {
    const { value } = await Preferences.get({ key });
    return value;
  }

  async getMachineGUID(): Promise<string> {
    const deviceId = await Device.getId();
    return deviceId.identifier;
  }

  async storeCredentials(credentials: string): Promise<void> {
    await Preferences.set({
      key: 'credentials',
      value: credentials,
    });
  }

  async getCredentials(): Promise<string | null> {
    const { value } = await Preferences.get({ key: 'credentials' });
    return value;
  }

  async removeCredentials(): Promise<void> {
    await Preferences.remove({ key: 'credentials' });
  }

  async getLocation(): Promise<
    undefined | { latitude: number; longitude: number }
  > {
    return getBrowserLocation();
  }

  async getTimezone(): Promise<string> {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  }

  getHardwareCapabilities(): Promise<HardwareCapabilities> {
    return Castmill.getHardwareCapabilities();
  }

  async getDeviceInfo(): Promise<DeviceInfo> {
    let appInfo;
    try {
      appInfo = await App.getInfo();
    } catch (error) {
      console.error(
        `Error getting app info. This is expected when running in a browser: ${error}`
      );
      // App plugin not available
      // This is the case when running in a browser
      appInfo = { version: 'N/A' };
    }
    const deviceInfo = await Device.getInfo();

    let hardware: Partial<DeviceInfo> = {};
    try {
      hardware = pickHardwareInfo(await Castmill.getHardwareInfo());
    } catch (error) {
      console.error(`Error getting hardware info: ${error}`);
    }

    const gpu = getWebglRenderer();

    return {
      appType: deviceInfo.platform,
      appVersion: appInfo.version,
      os: deviceInfo.operatingSystem,
      hardware: deviceInfo.model,
      environmentVersion: deviceInfo.osVersion,
      chromiumVersion: deviceInfo.webViewVersion,
      ...hardware,
      ...(gpu ? { gpu } : {}),
      userAgent: navigator.userAgent,
    };
  }

  /**
   * Restart the device application.
   */
  restart(): Promise<void> {
    return Castmill.restart();
  }

  /**
   * Quit the device application.
   */
  quit(): Promise<void> {
    return Castmill.quit();
  }

  /** Clears the WebView's HTTP cache. */
  clearCache(): Promise<void> {
    return Castmill.clearCache();
  }

  /**
   * Telemetry from the native plugin (memory, storage, CPU, temperatures,
   * network, uptime) plus the battery. Without the plugin (a browser), the
   * Capacitor device readings are used.
   */
  async getTelemetry(): Promise<TelemetryData> {
    let telemetry: TelemetryData;
    try {
      telemetry = await Castmill.getTelemetry();
    } catch (error) {
      console.error('Error getting native telemetry:', error);
      telemetry = await this.getFallbackTelemetry();
    }

    try {
      const batteryInfo = await Device.getBatteryInfo();
      if (batteryInfo.batteryLevel !== undefined) {
        telemetry.battery = {
          levelPercent: Math.round(batteryInfo.batteryLevel * 100),
          isCharging: batteryInfo.isCharging ?? false,
        };
      }
    } catch (error) {
      console.error('Error getting battery info:', error);
    }

    return telemetry;
  }

  private async getFallbackTelemetry(): Promise<TelemetryData> {
    const telemetry: TelemetryData = {};

    try {
      const info = await Device.getInfo();

      if (info.realDiskTotal !== undefined && info.realDiskFree !== undefined) {
        telemetry.storage = {
          totalBytes: info.realDiskTotal,
          usedBytes: info.realDiskTotal - info.realDiskFree,
        };
      } else if (info.diskTotal !== undefined && info.diskFree !== undefined) {
        telemetry.storage = {
          totalBytes: info.diskTotal,
          usedBytes: info.diskTotal - info.diskFree,
        };
      }
    } catch (error) {
      console.error('Error getting device info for telemetry:', error);
    }

    // Network Information API
    const nav = navigator as Navigator & {
      connection?: { type?: string; effectiveType?: string };
    };
    const connection = nav.connection;
    if (connection) {
      telemetry.network = {
        type: connection.type || connection.effectiveType || undefined,
      };
    }

    return telemetry;
  }
}

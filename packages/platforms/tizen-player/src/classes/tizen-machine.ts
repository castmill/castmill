import {
  DEFAULT_SERVERS,
  getServerUpdateUrl,
  requireUpdateTarget,
  type DeviceInfo,
  type DeviceServer,
  type HardwareCapabilities,
  type Machine,
  type SettingKey,
  type TelemetryData,
  type UpdateTarget,
} from '@castmill/device';
import { getWebosHardwareCapabilities } from '@castmill/webos-player/shared';
import { sha256 } from 'js-sha256';
import { version } from '../../package.json';
import { BUILD_COMMIT } from '../build-info';
import {
  b2bcontrol,
  callNative,
  getTizenVersion,
  network,
  productinfo,
  readNative,
  tizen,
} from '../native/samsung';

/** Total telemetry budget; the dashboard request times out after 5 s. */
export const TELEMETRY_BUDGET_MS = 4_000;
/** The file the SSSP URL Launcher reads from an update folder. */
export const SSSP_CONFIG_FILE = 'sssp_config.xml';

const SETTING_PREFIX = 'castmill-tizen-';
const CREDENTIALS_KEY = 'castmill-tizen-credentials';

/** `webapis.network.getActiveConnectionType()` values. */
const CONNECTION_WIFI = 1;
const CONNECTION_ETHERNET = 3;

/** Lower-case, colon-separated, so every Samsung API yields the same ID. */
export function normalizeMac(mac: string | undefined): string | undefined {
  const hex = (mac ?? '').replace(/[^a-f0-9]/gi, '').toLowerCase();
  if (hex.length !== 12 || /^0+$/.test(hex)) return undefined;
  return hex.match(/../g)!.join(':');
}

function toNumber(value: unknown): number | undefined {
  const number = typeof value === 'string' ? parseFloat(value) : value;
  return typeof number === 'number' && Number.isFinite(number)
    ? number
    : undefined;
}

/**
 * Machine integration for Samsung Smart Signage (SSSP) displays running
 * Tizen, such as the OM55N-S. Uses the B2B control API for power and app
 * updates, the product and network APIs for identification, and Tizen
 * system info for telemetry. Settings and credentials are kept in the app's
 * persistent localStorage.
 */
export class TizenMachine implements Machine {
  /**
   * @param servers The build's servers. The player only installs updates
   * from the update host of the server it is connected to.
   */
  constructor(
    private readonly servers: readonly DeviceServer[] = DEFAULT_SERVERS
  ) {}

  async setSetting(key: SettingKey, value: string): Promise<void> {
    localStorage.setItem(`${SETTING_PREFIX}${key}`, value);
  }

  async getSetting(key: SettingKey): Promise<string | null> {
    return localStorage.getItem(`${SETTING_PREFIX}${key}`);
  }

  async getMachineGUID(): Promise<string> {
    const mac =
      normalizeMac(readNative(b2bcontrol(), 'getMACAddress')) ??
      normalizeMac(readNative(network(), 'getMac'));
    if (!mac) throw new Error('No mac address found');
    return sha256(mac);
  }

  async storeCredentials(credentials: string): Promise<void> {
    localStorage.setItem(CREDENTIALS_KEY, credentials);
  }

  async getCredentials(): Promise<string | null> {
    return localStorage.getItem(CREDENTIALS_KEY);
  }

  async removeCredentials(): Promise<void> {
    localStorage.removeItem(CREDENTIALS_KEY);
  }

  async getLocation(): Promise<undefined> {
    return undefined;
  }

  async getTimezone(): Promise<string> {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  }

  getHardwareCapabilities(): Promise<HardwareCapabilities> {
    // Same decoder budget and single panel as the WebOS displays.
    return getWebosHardwareCapabilities();
  }

  async getDeviceInfo(): Promise<DeviceInfo> {
    const product = productinfo();
    const control = b2bcontrol();
    const tizenVersion = getTizenVersion();
    return {
      appType: 'Samsung Tizen',
      appVersion: version,
      ...(BUILD_COMMIT ? { appCommit: BUILD_COMMIT } : {}),
      os: tizenVersion ? `Samsung Tizen ${tizenVersion}` : 'Samsung Tizen',
      hardware:
        readNative(product, 'getRealModel') ||
        readNative(product, 'getModel') ||
        'Samsung Tizen',
      environmentVersion:
        readNative(control, 'getFirmwareVersion') ||
        readNative(product, 'getFirmware') ||
        '',
      chromiumVersion: /Chrome\/([0-9.]+)/.exec(navigator.userAgent)?.[1],
      userAgent: navigator.userAgent,
    };
  }

  /** Reloads the player. */
  async restart(): Promise<void> {
    window.location.reload();
  }

  async reboot(): Promise<void> {
    const control = b2bcontrol();
    if (!control?.rebootDevice) {
      throw new Error('Reboot is not supported by this display');
    }
    await callNative('rebootDevice', (ok, fail) =>
      control.rebootDevice!(ok, fail)
    );
  }

  async shutdown(): Promise<void> {
    const control = b2bcontrol();
    if (!control?.setPowerOff) {
      throw new Error('Shutdown is not supported by this display');
    }
    await callNative('setPowerOff', (ok, fail) =>
      control.setPowerOff!(ok, fail)
    );
  }

  /**
   * Installs `target`, the newest Tizen player on the update host of the
   * server the player uses (`{updateUrl}/tizen/app/{version}/sssp_config.xml`):
   * the display's URL Launcher is pointed at the version folder and the
   * display reboots, then downloads and installs the `.wgt` listed there.
   */
  async update(target?: UpdateTarget): Promise<void> {
    const { url } = requireUpdateTarget(
      target,
      getServerUpdateUrl(await this.getSetting('BASE_URL'), this.servers)
    );
    if (!url.endsWith(`/${SSSP_CONFIG_FILE}`)) {
      throw new Error(`The update is not an SSSP package: ${url}`);
    }
    const control = b2bcontrol();
    if (!control?.setURLLauncherAddress || !control.rebootDevice) {
      throw new Error('App updates are not supported by this display');
    }
    const folder = url.slice(0, -SSSP_CONFIG_FILE.length);
    await callNative('setURLLauncherAddress', (ok, fail) =>
      control.setURLLauncherAddress!(folder, ok, fail)
    );
    return this.reboot();
  }

  /**
   * Returns telemetry from the display. Sections are collected within
   * TELEMETRY_BUDGET_MS so a silent Samsung API cannot outlast the dashboard
   * request; whatever was collected by then is returned.
   */
  async getTelemetry(): Promise<TelemetryData> {
    const telemetry: TelemetryData = {};
    this.collectTemperature(telemetry);
    this.collectUptime(telemetry);
    this.collectMemory(telemetry);
    this.collectNetwork(telemetry);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, TELEMETRY_BUDGET_MS);
    });
    await Promise.race([
      Promise.all([this.collectStorage(telemetry), this.collectCpu(telemetry)]),
      deadline,
    ]);
    clearTimeout(timer);
    // Late results must not change the returned snapshot.
    return { ...telemetry };
  }

  private collectTemperature(telemetry: TelemetryData): void {
    const celsius = toNumber(readNative(b2bcontrol(), 'getCurrentTemperature'));
    if (celsius !== undefined) {
      telemetry.temperatures = [{ label: 'Panel', celsius }];
    }
  }

  private collectUptime(telemetry: TelemetryData): void {
    const seconds = toNumber(readNative(b2bcontrol(), 'getSystemUpTime'));
    if (seconds !== undefined && seconds >= 0) {
      telemetry.uptimeSeconds = seconds;
    }
  }

  private collectMemory(telemetry: TelemetryData): void {
    const systeminfo = tizen()?.systeminfo;
    const total = toNumber(readNative(systeminfo, 'getTotalMemory'));
    const available = toNumber(readNative(systeminfo, 'getAvailableMemory'));
    if (total !== undefined && available !== undefined && total > 0) {
      telemetry.memory = {
        totalBytes: total,
        usedBytes: Math.max(0, total - available),
      };
    }
  }

  private collectNetwork(telemetry: TelemetryData): void {
    const api = network();
    const type = readNative(api, 'getActiveConnectionType');
    const ipAddress = readNative(api, 'getIp') || undefined;
    if (type === CONNECTION_ETHERNET) {
      telemetry.network = { type: 'ethernet', ipAddress };
    } else if (type === CONNECTION_WIFI) {
      // Samsung reports Wi-Fi strength as a level from 1 to 5.
      const level = toNumber(readNative(api, 'getWiFiSignalStrengthLevel'));
      const ssid = readNative(api, 'getWiFiSsid');
      telemetry.network = {
        type: 'wifi',
        ipAddress,
        ...(ssid ? { ssid } : {}),
        ...(level !== undefined
          ? {
              wifiSignalStrengthPercent: Math.min(100, Math.max(0, level * 20)),
            }
          : {}),
      };
    }
  }

  private async getProperty<T>(property: string): Promise<T | undefined> {
    const systeminfo = tizen()?.systeminfo;
    if (!systeminfo) return undefined;
    return callNative<T>(`systeminfo.${property}`, (ok, fail) =>
      systeminfo.getPropertyValue(
        property,
        ok as (value: unknown) => void,
        fail
      )
    );
  }

  private async collectStorage(telemetry: TelemetryData): Promise<void> {
    try {
      const storage = await this.getProperty<{
        units?: Array<{
          type?: string;
          capacity?: number;
          availableCapacity?: number;
        }>;
      }>('STORAGE');
      const unit =
        storage?.units?.find((entry) => entry.type === 'INTERNAL') ??
        storage?.units?.[0];
      const total = toNumber(unit?.capacity);
      const available = toNumber(unit?.availableCapacity);
      if (total !== undefined && available !== undefined && total > 0) {
        telemetry.storage = {
          totalBytes: total,
          usedBytes: Math.max(0, total - available),
        };
      }
    } catch (error) {
      console.error('Error getting storage info:', error);
    }
  }

  private async collectCpu(telemetry: TelemetryData): Promise<void> {
    try {
      const cpu = await this.getProperty<{ load?: number }>('CPU');
      const load = toNumber(cpu?.load);
      if (load !== undefined) {
        telemetry.cpuUsagePercent = Math.round(
          Math.min(100, Math.max(0, load * 100))
        );
      }
    } catch (error) {
      console.error('Error getting CPU load:', error);
    }
  }
}

/**
 * A version to install, chosen by the server from the files on the update
 * host of the server the player is connected to (`Castmill.PlayerUpdates`):
 * the Android and Electron players' `manifest.json`, the webOS player's
 * `.ipk` or the webOS firmware's `.epk`. Players check it with `requireUpdateTarget`.
 */
export interface UpdateTarget {
  version: string;
  url: string;
}

export interface DeviceInfo {
  appType: string; // Electron, Android, iOS, etc.
  appVersion: string; // 0.0.0-todo-hardcode
  appCommit?: string; // Short git commit the player app was built from, e.g. abcd1234
  appPlatform?: string; // The build's platform for app updates, e.g. linux-x64 (Electron)
  os: string; // OS e.g. LG WebOs 3.2, Android 8, Linux Raspbian 3, Windows 11, etc.
  hardware: string; // E.g. LG 52XS4FMC
  environmentVersion?: string; // The version of the environment e.g. Electron v28.0.0
  chromiumVersion?: string; // The version of the chromium engine e.g. 98.0.4758.102
  v8Version?: string; // The version of the V8 engine if available e.g. 9.8.0
  nodeVersion?: string; // The version of the Node.js if available e.g. 16.13.0
  cpu?: string; // E.g. Intel N100 (4 cores)
  memory?: string; // Installed RAM, e.g. 8 GB
  gpu?: string; // The GPU (GL renderer), e.g. Mesa Intel(R) Graphics (ADL-N)
  graphicsAcceleration?: 'hardware' | 'software'; // Whether the player renders on the GPU
  videoDecoding?: string[]; // Video formats decoded in hardware, e.g. ['H.264', 'HEVC']
  display?: string; // The display output and mode, e.g. HDMI-A-1, 3840 × 2160, 60 Hz
  userAgent: string; // The user agent string
  // Web platform features (reported by the legacy adapter, to plan device
  // keys): WebCrypto's crypto.subtle, IndexedDB, and a secure context.
  cryptoSubtle?: boolean;
  indexedDB?: boolean;
  secureContext?: boolean;
  capabilities?: DeviceCapabilities;
}

/**
 * What the player's hardware can do, to decide which content it can play
 * well, e.g. whether it can run a video mosaic. A missing value is unknown.
 * Keys are snake_case because the server reads them from the device info.
 */
export interface HardwareCapabilities {
  /** Independent display outputs the player drives, e.g. HDMI ports. */
  display_outputs?: number;
  /** Whether the player renders on the GPU rather than in software. */
  gpu?: boolean;
  /** Whether CSS transforms, opacity and animations are GPU-composited. */
  css_hardware?: boolean;
  /** How many videos can decode and play at the same time. */
  max_videos?: number;
}

export interface DeviceCapabilities extends HardwareCapabilities {
  restart: boolean;
  quit: boolean;
  reboot: boolean;
  shutdown: boolean;
  update: boolean;
  updateFirmware: boolean;
  orientation?: boolean;
  /** Remote management (screen, input, files) is available, e.g. Andromote. */
  remote_management?: boolean;
  /** Automation event sources this player can evaluate, e.g. `clock`. */
  automation_sources?: string[];
  /** Automation actions this player can run, e.g. `interrupt`. */
  automation_actions?: string[];
}

export type Orientation = 0 | 90 | 180 | 270;

export interface OrientationResult {
  mode: 'native' | 'css';
}

export function isOrientation(value: unknown): value is Orientation {
  return value === 0 || value === 90 || value === 180 || value === 270;
}

/**
 * Possible values for the weekDays property of the TimerEntry interface. "all" means
 * that the timer should be active every day of the week.
 */
export type WeekDay =
  | 'MON'
  | 'TUE'
  | 'WED'
  | 'THU'
  | 'FRI'
  | 'SAT'
  | 'SUN'
  | 'ALL';

/**
 * Represents a timer entry. The timer entry is used to turn the device on or off
 * at specific times. The hours and minutes properties represent the time at which
 * the device should be turned on or off. The weekDays property represents the days
 * of the week when the timer should be active.
 */
export interface TimerEntry {
  hours: number;
  minutes: number;
  weekDays: WeekDay[];
}

/**
 * Represents the timers set on the device. The on property represents the timers
 * that turn the device on at specific times. The off property represents the timers
 * that turn the device off at specific times.
 */
export interface Timers {
  on: TimerEntry[];
  off: TimerEntry[];
}

/**
 * Telemetry data collected from the device hardware.
 * All properties are optional since availability varies by platform.
 */
export interface TelemetryData {
  /** Storage usage information */
  storage?: {
    totalBytes: number;
    usedBytes: number;
  };

  /** Memory (RAM) usage information */
  memory?: {
    totalBytes: number;
    usedBytes: number;
  };

  /** Current CPU usage as a percentage (0-100) */
  cpuUsagePercent?: number;

  /** CPU load averages (1, 5, and 15 minute intervals) */
  cpuLoadAvg?: {
    one: number;
    five: number;
    fifteen: number;
  };

  /** Temperature readings from various sensors */
  temperatures?: Array<{
    label: string;
    celsius: number;
  }>;

  /** Fan speed readings */
  fanSpeeds?: Array<{
    label: string;
    rpm: number;
  }>;

  /** Network connection information */
  network?: {
    type?: string;
    wifiSignalStrengthPercent?: number;
    ssid?: string;
    ipAddress?: string;
  };

  /** Battery information (for portable/tablet devices) */
  battery?: {
    levelPercent: number;
    isCharging: boolean;
  };

  /** System uptime in seconds */
  uptimeSeconds?: number;
}

/** Items and bytes stored in one category of the content cache. */
export interface CacheUsage {
  items: number;
  bytes: number;
}

/**
 * Telemetry sent to the dashboard: the platform readings (`TelemetryData`)
 * plus player statistics collected by the device on every platform.
 */
export interface DeviceTelemetryData extends TelemetryData {
  player?: {
    /** Seconds since the player started. */
    uptimeSeconds: number;
    /** Seconds since the server connection was last (re)established. */
    connectedSeconds?: number;
    /** JavaScript heap usage, when the runtime exposes it (Chromium). */
    heap?: {
      usedBytes: number;
      limitBytes: number;
    };
  };
  /** Content cache usage per category. */
  cache?: CacheUsage & {
    types: Record<'code' | 'data' | 'media', CacheUsage>;
  };
}

// The keys of the settings that the machine can store. For type safety defined
// as a union type.
export type SettingKey = 'BASE_URL' | 'TIMERS' | 'TIMER_OFF' | 'ORIENTATION';

export interface Machine {
  /**
   * Whether the platform supports remote management of the whole device
   * (Andromote on Android). Omitted means unsupported.
   */
  supportsRemoteManagement?(): boolean;

  /**
   * Apply native content rotation, or explicitly select the device CSS path
   * when native rotation is unsupported. Unexpected native failures reject.
   */
  setOrientation?(orientation: Orientation): Promise<OrientationResult>;

  /**
   * Get the the value of the setting with the given key.
   */
  getSetting(key: SettingKey): Promise<string | null>;

  /**
   * Set the value of the setting with the given key.
   */
  setSetting(key: SettingKey, value: string): Promise<void>;

  /**
   * Returns the machine's unique identifier.
   *
   * This ID must be unique across all machines. And the call to this
   * method should always return the same value for a given machine.
   *
   * A good way to generate this ID is to use the machine's MAC address.
   * Whatever this method will return it will always be properly hashed before
   * being sent to the server to avoid leaking the machine's ID.
   *
   */
  getMachineGUID(): Promise<string>;

  /**
   *
   * Store the credentials in a secure location on the device.
   *
   * When a device is registered, the server will send back a set of credentials
   * that are necessary for the device to connect to the server and receive
   * content and configuration updates.
   *
   * @param credentials
   *
   */
  storeCredentials(credentials: string): Promise<void>;

  /**
   *  Returns the credentials stored on the device.
   *
   */
  getCredentials(): Promise<string | null>;

  /**
   * Remove the credentials from the device.
   */
  removeCredentials(): Promise<void>;

  /**
   * Returns the machine's location as a latitude and longitude
   * float numbers.
   */
  getLocation?(): Promise<
    | undefined
    | {
        latitude: number;
        longitude: number;
      }
  >;

  /**
   * Returns the machine's timezone identifier as a string.
   * Examples:
   *  "America/New_York"
   *  "Europe/Paris"
   *  "Asia/Tokyo"
   *  "Australia/Sydney"
   *  "Pacific/Auckland"
   */
  getTimezone?(): Promise<string>;

  /**
   * Returns the device information, such as the software and hardware versions.
   */
  getDeviceInfo(): Promise<DeviceInfo>;

  /**
   * What the hardware can do (see HardwareCapabilities). Report only what
   * the platform knows for sure; the device detects the rest where it can.
   */
  getHardwareCapabilities?(): Promise<HardwareCapabilities>;

  /**
   * Restart the device application.
   */
  restart?(): Promise<void>;

  /**
   * Quit the device application.
   */
  quit?(): Promise<void>;

  /**
   * Reboot the device. This should perform a clean hardware reboot of the device.
   *
   */
  reboot?(): Promise<void>;

  /**
   * Shutdown the device. This should perform a clean hardware shutdown of the device.
   * i.e. after this method is called the device should be completely powered off.
   */
  shutdown?(): Promise<void>;

  /**
   * Updates the device's application to `target`, the newest version on the
   * update host as the server sees it (see `UpdateTarget`). Players that
   * update some other way ignore it.
   */
  update?(target?: UpdateTarget): Promise<void>;

  /**
   * Calls the listener when the optional maintenance methods change after
   * startup, e.g. once root is granted, so the device reports its new
   * capabilities. Returns a function that removes the listener.
   */
  onCapabilitiesChange?(listener: () => void): () => void;

  /**
   * Updates the device's firmware to `target`, the newest firmware for the
   * device's model on the update host (see `UpdateTarget`).
   */
  updateFirmware?(target?: UpdateTarget): Promise<void>;

  /**
   * Returns the current timers set on the device. The timers are used to turn the
   * device on and off at specific times.
   */
  getTimers?(): Promise<Timers>;

  /**
   * Set the timers on the device. The timers are used to turn the device on and off
   * at specific times.
   */
  setTimers?(timers: Timers): Promise<void>;

  /**
   * Returns telemetry data from the device hardware, including storage, memory,
   * CPU usage, temperatures, fan speeds, network info, battery status, and uptime.
   * Availability of data varies by platform.
   */
  getTelemetry?(): Promise<TelemetryData>;

  /**
   * Clears platform-level caches (e.g. the embedded browser's HTTP cache) when
   * the dashboard sends a clear-cache command. Castmill's content cache is
   * cleared by the device before this is called; failures are logged and the
   * player still reloads.
   */
  clearCache?(): Promise<void>;

  /**
   * Castmill OS: hands the OS version Castmill chose for this device (the
   * `os_update` channel message) to the operating system, which downloads,
   * installs and activates it in its maintenance window.
   */
  setOsUpdate?(target: OsUpdateTarget): Promise<void>;

  /**
   * Castmill OS: the progress of the OS update, reported to Castmill
   * (`os_update:report`). Undefined when the OS can't report it.
   */
  getOsUpdateStatus?(): Promise<OsUpdateStatus | undefined>;

  /**
   * Castmill OS: the outputs of the PC this device runs on and its video
   * walls, reported to Castmill (`displays:report`). The device app asks for
   * it when it starts, registered or not: on Castmill OS that tells the OS
   * that a display layout on trial works. Undefined when the OS can't
   * report it.
   */
  getDisplays?(): Promise<DisplaysReport | undefined>;

  /**
   * Castmill OS: hands the PC's video walls from Castmill (the `displays`
   * channel message) to the operating system. It refuses a layout for
   * another PC, an older revision and invalid walls, and undoes a layout
   * whose players don't start.
   */
  setDisplays?(layout: DisplaysLayout): Promise<void>;

  /**
   * Castmill OS: shows a number on each of the given outputs for a while
   * (the `identify` channel message), so an operator can tell the screens
   * apart.
   */
  identifyDisplays?(outputs: Record<string, number>): Promise<void>;

  /**
   * Wi-Fi of the device, for the menu: the network it's connected to and,
   * while it's offline, the networks in range. Undefined when the platform
   * can't report it.
   */
  getWifiStatus?(): Promise<WifiStatus | undefined>;

  /**
   * Joins a Wi-Fi network (`psk` empty for open networks). Platforms may
   * refuse while the device is online, so that whoever can reach a working
   * screen can't change its network; the error says why.
   */
  connectWifi?(ssid: string, psk: string, hidden?: boolean): Promise<void>;
}

export interface WifiNetwork {
  ssid: string;
  /** Signal strength, 0-100. */
  signal: number;
  secure: boolean;
  /** The device is connected to it. */
  active?: boolean;
}

export interface WifiStatus {
  /** The device has Wi-Fi. */
  available: boolean;
  online: boolean;
  current?: WifiNetwork;
  /** In range, strongest first; only listed while the device is offline. */
  networks: WifiNetwork[];
  error?: string;
}

/** A video wall: a grid of outputs that one player fills. */
export interface DisplayWall {
  /** Columns x rows, e.g. "2x1". */
  grid: string;
  /** Row by row; the first output's device shows the wall. */
  outputs: string[];
  /** Gap between screens in pixels: horizontal, vertical. */
  bezel?: [number, number];
}

/** The video walls Castmill wants on a Castmill OS PC: all of them. */
export interface DisplaysLayout {
  /** The PC it is for (its machine ID). */
  host: string;
  /** Grows with every change; the PC ignores one that isn't newer. */
  revision: number;
  walls: DisplayWall[];
}

/** The outputs and video walls of a Castmill OS PC. */
export interface DisplaysReport {
  host: string;
  /** Revision of the layout that runs. */
  revision: number;
  outputs: {
    name: string;
    connected: boolean;
    mode?: string;
    /** Runs its own player (false for the outputs a wall takes). */
    device: boolean;
  }[];
  walls: DisplayWall[];
  errors: string[];
  /** The layout isn't confirmed yet. */
  trial?: boolean;
  /** Revision of the last layout the OS undid. */
  undone?: number;
}

/** The OS version Castmill wants a Castmill OS device to run. */
export interface OsUpdateTarget {
  /** Null: no update. */
  version: string | null;
  url?: string;
  sha256?: string;
  size?: number;
  security?: boolean;
  /** "window": in the maintenance window; "now": right away. */
  activate?: 'window' | 'now';
  /** Chosen for this device: may install an older version. */
  override?: boolean;
}

/** OS update progress of a Castmill OS device. */
export interface OsUpdateStatus {
  compatible: string;
  current_version?: string;
  target_version?: string;
  state:
    | 'idle'
    | 'installing'
    | 'installed'
    | 'activating'
    | 'running'
    | 'rolled_back'
    | 'failed'
    | 'unsupported';
  version?: string;
  progress?: number;
  last_error?: string;
  updated?: string;
}

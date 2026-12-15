import { ElectronAPI } from '@electron-toolkit/preload';
import {
  StorageInfo,
  StorageItem,
  StoreOptions,
  StoreFileReturnValue,
} from '@castmill/cache';
import { HardwareCapabilities, TelemetryData } from '@castmill/device';

export interface ApplicationAPI {
  relaunch: () => void;
  quit: () => void;
  shutdown: () => void;
  reboot: () => void;
  /** Installs the version of an update manifest.json and restarts. */
  update: (manifestUrl: string) => Promise<void>;
  getMachineGUID: () => Promise<string>;
  setItem: (key: string, value: string) => void;
  getItem: (key: string) => Promise<string>;
  deleteItem: (key: string) => void;
  getTelemetry: () => Promise<TelemetryData>;
  getHardwareCapabilities: () => Promise<HardwareCapabilities>;
}

export interface AppInfo {
  version: string;
  /** The build's platform on the update host, e.g. linux-x64. */
  platform?: string;
  /** Whether the app can install updates. */
  updatable: boolean;
}

interface OsInfo {
  type: string;
  platform: string;
  release: string;
}

interface FsApi {
  init: (storagePath: string) => Promise<void>;
  info: (storagePath: string) => Promise<StorageInfo>;
  listFiles: (storagePath: string) => Promise<StorageItem[]>;
  storeFile: (
    storagePath: string,
    url: string,
    data?: StoreOptions
  ) => Promise<StoreFileReturnValue>;
  retrieveFile: (storagePath: string, url: string) => Promise<string>;
  deleteFile: (storagePath: string, url: string) => Promise<void>;
  deleteAllFiles: (storagePath: string) => Promise<void>;
}

declare global {
  interface Window {
    electron: ElectronAPI;
    api: ApplicationAPI;
    osInfo: OsInfo;
    hardwareInfo: () => Promise<string>;
    fsApi: FsApi;
    appInfo: AppInfo;
  }
}

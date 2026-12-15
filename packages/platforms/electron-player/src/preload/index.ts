import os from 'os';
import si from 'systeminformation';
import { contextBridge, ipcRenderer } from 'electron';
import { electronAPI } from '@electron-toolkit/preload';
import type { AppInfo, ApplicationAPI } from './index.d';
import { Action } from '../common';

// Custom APIs for renderer
const api: ApplicationAPI = {
  relaunch: () => ipcRenderer.send(Action.RELAUNCH),
  quit: () => ipcRenderer.send(Action.QUIT),
  shutdown: () => ipcRenderer.send(Action.SHUTDOWN),
  reboot: () => ipcRenderer.send(Action.REBOOT),
  update: (manifestUrl: string) =>
    ipcRenderer.invoke(Action.UPDATE, manifestUrl),
  getMachineGUID: () => ipcRenderer.invoke(Action.GET_MACHINE_GUID),
  getItem: (key: string) => ipcRenderer.invoke(Action.GET_STORE_VALUE, key),
  setItem: (key: string, value: string) =>
    ipcRenderer.send(Action.SET_STORE_VALUE, key, value),
  deleteItem: (key: string) => ipcRenderer.send(Action.DELETE_STORE_VALUE, key),
  getTelemetry: () => ipcRenderer.invoke(Action.GET_TELEMETRY),
  getHardwareCapabilities: () =>
    ipcRenderer.invoke(Action.GET_HARDWARE_CAPABILITIES),
};

const fsApi = {
  init: (storagePath: string) =>
    ipcRenderer.invoke(Action.FS_INIT, storagePath),
  info: (storagePath: string) =>
    ipcRenderer.invoke(Action.FS_INFO, storagePath),
  listFiles: (storagePath: string) =>
    ipcRenderer.invoke(Action.FS_LIST_FILES, storagePath),
  storeFile: (storagePath: string, url: string, data?: string) =>
    ipcRenderer.invoke(Action.FS_STORE_FILE, storagePath, url, data),
  retrieveFile: (storagePath: string, url: string) =>
    ipcRenderer.invoke(Action.FS_RETRIEVE_FILE, storagePath, url),
  deleteFile: (storagePath: string, url: string) =>
    ipcRenderer.invoke(Action.FS_DELETE_FILE, storagePath, url),
  deleteAllFiles: (storagePath: string) =>
    ipcRenderer.invoke(Action.FS_DELETE_ALL_FILES, storagePath),
};

async function getHardwareInfo() {
  try {
    const data = await si.system();
    return data.model; // Returns the model name, e.g., "MacBookPro15,1" or a specific Windows/Linux machine model
  } catch (error) {
    console.error('Error fetching system information:', error);
    return 'Could not be determined';
  }
}

// The installed version and whether it can update itself, known before the
// player starts so the update capability is reported from the start.
const getAppInfo = (): AppInfo => {
  try {
    return ipcRenderer.sendSync(Action.GET_APP_INFO);
  } catch (error) {
    console.error('Unable to read the app info:', error);
    return { version: 'unknown', updatable: false };
  }
};
const appInfo = getAppInfo();

// Use `contextBridge` APIs to expose Electron APIs to
// renderer only if context isolation is enabled, otherwise
// just add to the DOM global.
if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('electron', electronAPI);
    contextBridge.exposeInMainWorld('api', api);
    contextBridge.exposeInMainWorld('osInfo', {
      type: os.type(),
      platform: os.platform(),
      release: os.release(),
    });
    contextBridge.exposeInMainWorld('hardwareInfo', getHardwareInfo);
    contextBridge.exposeInMainWorld('fsApi', fsApi);
    contextBridge.exposeInMainWorld('appInfo', appInfo);
  } catch (error) {
    console.error(error);
  }
} else {
  window.electron = electronAPI;
  window.api = api;
  window.appInfo = appInfo;
}

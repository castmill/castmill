// Purpose: API for the main process to interact with the renderer process.
// Any actions required to be performed by the main process should be defined here.
import { exec } from 'child_process';
import os from 'os';
import { app, screen } from 'electron';
import { is } from '@electron-toolkit/utils';
import { autoUpdater } from 'electron-updater';
import { one } from 'macaddress';
import { createHash } from 'crypto';
import si, { Systeminformation } from 'systeminformation';
import type { HardwareCapabilities, TelemetryData } from '@castmill/device';

/*
 * show a toast notification
 */
const showToast = (title: string, message: string) => {
  console.log(`Notification: ${title} - ${message}`);
  exec(
    `osascript -e 'display notification "${message}" with title "${title}" sound name "Submarine"'`
  );
};

let updateHandlersConfigured = false;
let quitAndInstallTriggered = false;

const configureSilentAutoUpdater = () => {
  if (updateHandlersConfigured) return;

  updateHandlersConfigured = true;

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('update-downloaded', () => {
    if (quitAndInstallTriggered) return;
    quitAndInstallTriggered = true;

    console.log('Update downloaded. Installing immediately...');
    autoUpdater.quitAndInstall(true, true);
  });

  autoUpdater.on('error', (error) => {
    console.error('Auto-update failed:', error);
  });
};

/*
 * relaunch the app
 */
export const relaunch = () => {
  app.relaunch();
  app.exit(0);
};

/*
 * exit the app
 */
export const exit = () => {
  app.exit(0);
};

/*
 * shutdown the computer
 */
export const shutdown = () => {
  // if dev, don't actually shutdown
  if (is.dev) {
    showToast('Action blocked in dev', 'Shutdown');
    return;
  }

  if (process.platform === 'win32') {
    // windows
    exec('shutdown /s /t 1');
  } else if (process.platform === 'darwin' || process.platform === 'linux') {
    // mac and linux
    exec('poweroff');
  } else {
    // other platforms
    throw new Error('Unsupported platform');
  }
};

/*
 * reboot the computer
 */
export const reboot = () => {
  // if dev, don't actually reboot
  if (is.dev) {
    showToast('Action blocked in dev', 'Reboot');
    return;
  }

  if (process.platform === 'win32') {
    // windows
    exec('shutdown /r /t 1');
  } else if (process.platform === 'darwin' || process.platform === 'linux') {
    // mac and linux
    exec('reboot');
  } else {
    // other platforms
    throw new Error('Unsupported platform');
  }
};

/*
 * update the app
 */
export const update = async (): Promise<void> => {
  if (is.dev) {
    console.log('Auto-update is disabled in development mode.');
    return;
  }

  configureSilentAutoUpdater();
  quitAndInstallTriggered = false;

  console.log('Checking for updates (silent mode)...');
  try {
    await Promise.resolve().then(() => autoUpdater.checkForUpdates());
  } catch (error) {
    console.error('Failed to check for updates:', error);
    throw error instanceof Error
      ? error
      : new Error('Failed to check for updates');
  }
};

/*
 * get the mac address
 */
const getMacAddress = () => {
  return one();
};

/*
 * get the device uuid by hashing the mac address
 */
export const getMachineGUID = async () => {
  const macAddress = await getMacAddress();
  const shasum = createHash('sha1');
  shasum.update(macAddress);
  return shasum.digest('hex');
};

// Electron's GPU feature status is only complete after the first
// `gpu-info-update`, which can come after `app.whenReady()`.
let gpuInfoReady = false;

/*
 * Watches for the GPU status. Call it once at start-up, before the app is
 * ready, so the first `gpu-info-update` is not missed.
 */
export const watchGpuInfo = () => {
  app.once('gpu-info-update', () => {
    gpuInfoReady = true;
  });
};

/*
 * What the hardware can do: every connected display is an output the app
 * can drive, and Chromium composites (including CSS) on the GPU when GPU
 * compositing is enabled. The GPU flags are left out (unknown) until the GPU
 * status is known, so the renderer's own detection is used meanwhile.
 */
export const getHardwareCapabilities = (): HardwareCapabilities => {
  const capabilities: HardwareCapabilities = {
    display_outputs: screen.getAllDisplays().length,
  };
  const compositing = gpuInfoReady
    ? app.getGPUFeatureStatus().gpu_compositing
    : undefined;
  if (compositing) {
    const gpu = compositing.startsWith('enabled');
    capabilities.gpu = gpu;
    capabilities.css_hardware = gpu;
  }
  return capabilities;
};

/*
 * get telemetry data from the system
 */
export const getTelemetry = async (): Promise<TelemetryData> => {
  const telemetry: TelemetryData = {};

  try {
    // Memory
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    telemetry.memory = {
      totalBytes: totalMem,
      usedBytes: totalMem - freeMem,
    };

    // CPU load averages
    const loadAvg = os.loadavg();
    telemetry.cpuLoadAvg = {
      one: Math.round(loadAvg[0] * 100) / 100,
      five: Math.round(loadAvg[1] * 100) / 100,
      fifteen: Math.round(loadAvg[2] * 100) / 100,
    };

    // Uptime
    telemetry.uptimeSeconds = os.uptime();
  } catch (error) {
    console.error('Error getting basic system info:', error);
  }

  // CPU usage via systeminformation
  try {
    const cpuLoad = await si.currentLoad();
    telemetry.cpuUsagePercent = Math.round(cpuLoad.currentLoad * 10) / 10;
  } catch (error) {
    console.error('Error getting CPU load:', error);
  }

  // Disk/Storage via systeminformation
  try {
    const disks = await si.fsSize();
    if (disks.length > 0) {
      // Use the root/main partition
      const mainDisk =
        disks.find((d) => d.mount === '/' || d.mount === 'C:\\') || disks[0];
      telemetry.storage = {
        totalBytes: mainDisk.size,
        usedBytes: mainDisk.used,
      };
    }
  } catch (error) {
    console.error('Error getting disk info:', error);
  }

  // Temperatures via systeminformation
  try {
    const temps = await si.cpuTemperature();
    if (temps.main !== null && temps.main !== undefined && temps.main > 0) {
      const tempEntries: TelemetryData['temperatures'] = [
        { label: 'CPU', celsius: temps.main },
      ];
      if (temps.cores && temps.cores.length > 0) {
        temps.cores.forEach((coreTemp, i) => {
          if (coreTemp > 0) {
            tempEntries!.push({ label: `Core ${i}`, celsius: coreTemp });
          }
        });
      }
      telemetry.temperatures = tempEntries;
    }
  } catch (error) {
    console.error('Error getting temperature:', error);
  }

  // Network info
  try {
    const networkInterfaces = os.networkInterfaces();
    let ipAddress: string | undefined;
    let type: string | undefined;

    for (const [name, addrs] of Object.entries(networkInterfaces)) {
      if (!addrs) continue;
      for (const addr of addrs) {
        if (!addr.internal && addr.family === 'IPv4') {
          ipAddress = addr.address;
          type =
            name.toLowerCase().includes('wl') ||
            name.toLowerCase().includes('wi')
              ? 'wifi'
              : 'ethernet';
          break;
        }
      }
      if (ipAddress) break;
    }

    const networkData: TelemetryData['network'] = { ipAddress, type };

    // Try to get wifi signal strength via systeminformation
    try {
      const wifiNetworks = await si.wifiNetworks();
      const connected = Array.isArray(wifiNetworks)
        ? wifiNetworks.find(
            (w: Systeminformation.WifiNetworkData) =>
              w.security && w.signalLevel
          )
        : undefined;
      if (connected) {
        networkData!.ssid = connected.ssid;
        // signalLevel is typically in dBm (-30 = excellent, -90 = poor)
        const dbm = connected.signalLevel || 0;
        const percent = Math.min(100, Math.max(0, 2 * (dbm + 100)));
        networkData!.wifiSignalStrengthPercent = percent;
      }
    } catch {
      // wifi info not available
    }

    telemetry.network = networkData;
  } catch (error) {
    console.error('Error getting network info:', error);
  }

  // Battery via systeminformation
  try {
    const battery = await si.battery();
    if (battery.hasBattery) {
      telemetry.battery = {
        levelPercent: battery.percent,
        isCharging: battery.isCharging,
      };
    }
  } catch (error) {
    console.error('Error getting battery info:', error);
  }

  return telemetry;
};

import { DeviceInfo, BrowserMachine } from '@castmill/device';
import { LegacyMachine, PING_INTERVAL } from './legacy-machine';
import {
  getEnvironment,
  reboot,
  restart,
  sendHeartbeat,
  sendPlayerReady,
  updatePlayer,
} from '../electron-legacy-api';
import { BUILD_COMMIT } from '../build-info';
import { webPlatformSupport } from './utils';

export class ElectronLegacyMachine
  extends BrowserMachine
  implements LegacyMachine
{
  initLegacy(): void {
    setInterval(() => {
      console.log('Sending heartbeat');
      sendHeartbeat();
    }, PING_INTERVAL);

    setTimeout(() => {
      sendPlayerReady();
    }, 1000);
  }

  async getMachineGUID(): Promise<string> {
    console.log('legacy-electron:getMachineGUID');
    // The device id is the hardware id: not logged.
    const environment = await getEnvironment();
    return environment.deviceId;
  }

  async getDeviceInfo(): Promise<DeviceInfo> {
    console.log('legacy-electron:getDeviceInfo');
    // get chromium version from user agent
    const chromiumVersion =
      navigator.userAgent.match(/Chrome\/([0-9.]+)/)?.[1] ?? undefined;

    const environment = await getEnvironment();

    return {
      appType: 'Electron legacy adapter',
      appVersion: environment.versionStr,
      ...(BUILD_COMMIT ? { appCommit: BUILD_COMMIT } : {}),
      os: 'Electron',
      hardware: environment.model,
      chromiumVersion,
      userAgent: navigator.userAgent,
      ...webPlatformSupport(),
    };
  }

  /**
   * Restart the device application.
   */
  async restart(): Promise<void> {
    console.log('legacy:restart');
    return restart();
  }

  async update(): Promise<void> {
    updatePlayer();
  }

  /**
   * Refresh the browser.
   */
  async refresh(): Promise<void> {
    console.log('legacy:refresh');
    return window.location.reload();
  }

  /**
   * Reboot the device. This should perform a clean hardware reboot of the device.
   *
   */
  async reboot(): Promise<void> {
    console.log('legacy:reboot');
    return reboot();
  }
}

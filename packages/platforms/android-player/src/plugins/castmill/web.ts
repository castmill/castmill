import { WebPlugin } from '@capacitor/core';
import type { HardwareCapabilities, TelemetryData } from '@castmill/device';
import type { CastmillPlugin, HardwareInfo } from './definitions';

/**
 * Web implementation of the Castmill plugin, for development in a browser.
 * It has no privileges and reports nothing it cannot know.
 */
export class CastmillWeb extends WebPlugin implements CastmillPlugin {
  constructor() {
    super();
  }

  getPrivileges(): Promise<{ privileged: boolean; pending?: boolean }> {
    return Promise.resolve({ privileged: false });
  }

  restart(): Promise<void> {
    location.reload();
    return Promise.resolve();
  }

  reboot(): Promise<void> {
    return Promise.reject(this.unimplemented('Not available in a browser'));
  }

  shutdown(): Promise<void> {
    return Promise.reject(this.unimplemented('Not available in a browser'));
  }

  quit(): Promise<void> {
    console.log('quit');
    return Promise.resolve();
  }

  installUpdate(): Promise<{ updated: boolean }> {
    return Promise.reject(this.unimplemented('Not available in a browser'));
  }

  clearCache(): Promise<void> {
    return Promise.resolve();
  }

  getTelemetry(): Promise<TelemetryData> {
    return Promise.reject(this.unimplemented('Not available in a browser'));
  }

  getHardwareInfo(): Promise<HardwareInfo> {
    return Promise.resolve({});
  }

  // A browser can't tell; the device detects what it can.
  getHardwareCapabilities(): Promise<HardwareCapabilities> {
    return Promise.resolve({});
  }
}

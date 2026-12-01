import type { HardwareCapabilities } from '@castmill/device';

export interface CastmillPlugin {
  /**
   * Restart the Castmill application.
   */
  restart(): Promise<void>;

  /**
   * Reboot the device.
   */
  reboot(): Promise<void>;

  /**
   * Quit the Castmill application.
   */
  quit(): Promise<void>;

  /**
   * What the hardware can do: the displays it drives and how many videos its
   * hardware decoders can play at once. Unknown values are left out.
   */
  getHardwareCapabilities(): Promise<HardwareCapabilities>;
}

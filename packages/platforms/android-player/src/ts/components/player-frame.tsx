import { type Component, onCleanup, onMount } from 'solid-js';
import { mountDevice, Device } from '@castmill/device';
import { enableDebugOverlayFromEnv } from '@castmill/player';
import { AndroidMachine, AndroidStorage } from '../classes';
import { getServers } from '../servers';

// Reload the app after a startup failure, e.g. when storage is not ready yet.
export const STARTUP_RETRY_MS = 30_000;

export const PlayerFrame: Component = () => {
  let ref: HTMLDivElement | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(retryTimer));

  onMount(async () => {
    if (!ref) {
      return;
    }

    enableDebugOverlayFromEnv(import.meta.env.VITE_DEBUG_OVERLAY);

    let device: Device | undefined;
    try {
      // The content cache reads the storage when the device mounts.
      const storage = new AndroidStorage('file-cache');
      await storage.init();
      const machine = await AndroidMachine.create();
      device = new Device(machine, storage, {
        reportUnexpectedExit: true,
        servers: getServers(),
      });
      await device.init();
      mountDevice(ref, device);
    } catch (error) {
      console.error('Android player initialization failed', error);
      device?.reportStartupError(error);
      retryTimer = setTimeout(() => location.reload(), STARTUP_RETRY_MS);
    }
  });

  return <div class="player-frame" ref={(el) => (ref = el)} />;
};

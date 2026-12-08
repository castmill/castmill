import { type Component, onCleanup, onMount } from 'solid-js';
import { mountDevice, Device } from '@castmill/device';
import { enableDebugOverlayFromEnv } from '@castmill/player';
import { AndroidMachine, AndroidStorage } from '../classes';

// Reload the app after a startup failure, e.g. when storage is not ready yet.
export const STARTUP_RETRY_MS = 30_000;

export const PlayerFrame: Component = () => {
  let ref: HTMLDivElement | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let device: Device | undefined;
  const scheduleRetry = () => {
    if (retryTimer === undefined) {
      retryTimer = setTimeout(() => location.reload(), STARTUP_RETRY_MS);
    }
  };
  onCleanup(() => {
    clearTimeout(retryTimer);
    device?.off('startup-error', scheduleRetry);
  });

  onMount(async () => {
    if (!ref) {
      return;
    }

    enableDebugOverlayFromEnv(import.meta.env.VITE_DEBUG_OVERLAY);

    try {
      // The content cache reads the storage when the device mounts.
      const storage = new AndroidStorage('file-cache');
      await storage.init();
      const machine = await AndroidMachine.create();
      device = new Device(machine, storage, { reportUnexpectedExit: true });
      // Failures after mounting (e.g. registration) are reported as events.
      device.on('startup-error', scheduleRetry);
      await device.init();
      mountDevice(ref, device);
    } catch (error) {
      console.error('Android player initialization failed', error);
      device?.reportStartupError(error);
      scheduleRetry();
    }
  });

  return <div class="player-frame" ref={(el) => (ref = el)} />;
};

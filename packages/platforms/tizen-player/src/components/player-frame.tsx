import { type Component, onCleanup, onMount } from 'solid-js';
import { mountDevice, Device } from '@castmill/device';
import { enableDebugOverlayFromEnv } from '@castmill/player';
import { MemoryCache } from '@castmill/cache';
import {
  createWebosVideoPlaybackFactory,
  WebosWebSocket,
} from '@castmill/webos-player/shared';
import { TizenFileStorage } from '../classes/file-storage';
import { TizenMachine } from '../classes/tizen-machine';
import {
  startStallWatchdog,
  STARTUP_TIMEOUT_MS,
} from '../classes/runtime-watchdog';
import { resetStartupRetry, scheduleStartupRetry } from '../boot/startup-retry';
import { setStartupStep, showStartupFailure } from '../boot/startup-screen';
import { disableScreenSaver } from '../native/samsung';

export const PlayerFrame: Component = () => {
  let ref: HTMLDivElement | undefined;
  let startup: HTMLDivElement | undefined;

  onMount(() => {
    enableDebugOverlayFromEnv(import.meta.env.VITE_DEBUG_OVERLAY);
    disableScreenSaver();
    let device: Device | undefined;
    let startupStep = 'device construction';
    const showStartupError = (error: unknown) =>
      showStartupFailure(startup, error);
    onCleanup(() => device?.off('startup-error', showStartupError));
    onCleanup(
      startStallWatchdog({
        onStall: (stalledMs) => {
          const error = new Error(
            `Tizen player main thread stalled for ${Math.round(stalledMs / 1000)} s; reloading`
          );
          console.error(error.message);
          device?.getPlayerGlobals?.().reportError?.({
            category: 'runtime',
            error,
          });
          window.location.reload();
        },
      })
    );
    // Samsung API calls during startup can hang without failing; treat that
    // like a startup failure so the retry back-off reloads the app.
    let startupTimer: ReturnType<typeof setTimeout> | undefined;
    const startupTimeout = new Promise<never>((_, reject) => {
      startupTimer = setTimeout(
        () =>
          reject(
            new Error(`Tizen player startup timed out during ${startupStep}`)
          ),
        STARTUP_TIMEOUT_MS
      );
    });
    onCleanup(() => clearTimeout(startupTimer));
    let abandoned = false;
    const start = (async () => {
      const storage = new TizenFileStorage();
      const cacheBackend = new MemoryCache(storage, 1000, true);
      device = new Device(new TizenMachine(), storage, {
        transport: WebosWebSocket,
        createVideoPlaybackController: createWebosVideoPlaybackFactory({
          isNativeUrl: storage.isNativeUrl,
        }),
        cacheBackend,
      });
      device.on('startup-error', showStartupError);
      startupStep = 'device configuration';
      setStartupStep(startup, 'Loading settings');
      await device.init();
      storage.setServerOrigin(await device.getBaseUrl());
      startupStep = 'cache initialization';
      setStartupStep(startup, 'Preparing media cache');
      await cacheBackend.init();
      if (abandoned) return;
      startupStep = 'device mount';
      if (!ref) throw new Error('Player mount element is unavailable');
      mountDevice(ref, device);
      if (startup) startup.style.display = 'none';
      resetStartupRetry();
    })();
    void Promise.race([start, startupTimeout])
      .then(() => clearTimeout(startupTimer))
      .catch((error: unknown) => {
        abandoned = true;
        clearTimeout(startupTimer);
        device?.reportStartupError(error);
        console.error(
          `Tizen player initialization failed during ${startupStep}`,
          error
        );
        showStartupError(error);
        scheduleStartupRetry();
      });
  });

  return (
    <>
      <div class="player-frame" ref={(el) => (ref = el)} />
      <div class="tizen-startup" ref={(el) => (startup = el)} role="status">
        <div class="tizen-startup__track">
          <div />
        </div>
        <div class="tizen-startup__label">Starting player</div>
      </div>
    </>
  );
};

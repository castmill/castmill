import {
  Show,
  createSignal,
  onCleanup,
  onMount,
  type Component,
} from 'solid-js';
import { mountDevice, Device, BrowserMachine } from '@castmill/device';
import {
  MemoryCache,
  StorageIntegration,
  StorageBrowser,
} from '@castmill/cache';
import {
  AndroidLegacyMachine,
  ElectronLegacyMachine,
  WebosLegacyMachine,
  AndroidLegacyFileStorage,
  WebosLegacyFileStorage,
  LegacyMachine,
} from '../classes';
import { getLegacyBaseUrl, getServedServerUrl } from '../utils/base-url';
import { WebosWebSocket } from '../webos-legacy-api';
import { createWebosVideoPlayback } from '@castmill/webos-player/shared';
import { enableDebugOverlayFromEnv, setDebugOverlay } from '@castmill/player';
import {
  LegacyDebugOverlay,
  LegacyDebugShell,
  formatLegacyConnectionStatus,
  type LegacyDebugDevice,
  type LegacyPlatform,
} from './legacy-debug-overlay';
import { listenForLegacyConsoleToggle } from './legacy-debug-message';

export const getLegacyParentOrigin = (
  referrer = document.referrer,
  fallbackOrigin = window.location.origin
): string => {
  try {
    return referrer ? new URL(referrer).origin : fallbackOrigin;
  } catch {
    return fallbackOrigin;
  }
};

export const getLegacyPlatform = (
  userAgent: string = navigator.userAgent
): LegacyPlatform => {
  if (/web[0o]s/i.test(userAgent)) {
    return 'webos';
  }

  if (userAgent.includes('Android')) {
    return 'android';
  }

  if (userAgent.includes('Electron')) {
    return 'electron';
  }

  return 'browser';
};

const getLegacyMachine = (platform: LegacyPlatform): LegacyMachine => {
  switch (platform) {
    case 'webos':
      return new WebosLegacyMachine();
    case 'android':
      return new AndroidLegacyMachine();
    case 'electron':
      return new ElectronLegacyMachine();
    case 'browser':
      return new BrowserMachine();
  }
};

const getLegacyStorage = (platform: LegacyPlatform): StorageIntegration => {
  switch (platform) {
    case 'webos':
      return new WebosLegacyFileStorage();
    case 'android':
      // TODO: Check if storagebrowser works on our Android hardware
      // return new StorageBrowser(); // Doesn't work when running non-https. Check if it works on prod endpoint
      return new AndroidLegacyFileStorage('');
    case 'electron':
      // Legacy electron player doesn't provide any APIs downloading files so
      // we use the browser storage implementation.
      return new StorageBrowser('file-cache', '', false);
    case 'browser':
      return new StorageBrowser('file-cache', '', false);
  }
};

const isBrokerImage = (url: string): boolean => {
  try {
    return (
      new URL(url, window.location.href).origin ===
      'https://broker.images.castmill.io'
    );
  } catch {
    return false;
  }
};

export const startLegacyPerformanceDiagnostics = (): (() => void) => {
  const started = performance.now();
  let lastFrame = started;
  let lastTick = started;
  let overlayChanged = started;
  let overlayText: string | undefined;
  let overlayHadStall = false;
  let lastTemplate: Element | undefined;
  let frameId: number;
  const report = (message: string) =>
    console.log(
      `[legacy performance +${Math.round(performance.now() - started)}ms] ${message}`
    );
  const reset = () => {
    lastFrame = lastTick = overlayChanged = performance.now();
    overlayText = undefined;
    overlayHadStall = false;
  };
  const frame = (now: number) => {
    if (!document.hidden && now - lastFrame > 500) {
      overlayHadStall = true;
      report(`animation frame gap=${Math.round(now - lastFrame)}ms`);
    }
    lastFrame = now;
    frameId = requestAnimationFrame(frame);
  };
  frameId = requestAnimationFrame(frame);
  const timer = setInterval(() => {
    if (document.hidden) {
      reset();
      return;
    }
    const now = performance.now();
    if (now - lastTick > 500) {
      overlayHadStall = true;
      report(`event loop gap=${Math.round(now - lastTick)}ms`);
    }
    lastTick = now;
    const templates = document.querySelectorAll('[data-component="template"]');
    const template = templates[templates.length - 1];
    if (lastTemplate && template !== lastTemplate) {
      report('template instance changed');
    }
    lastTemplate = template;
    const overlays = document.querySelectorAll<HTMLElement>(
      '[data-castmill-debug-overlay]'
    );
    let text = '';
    for (let i = 0; i < overlays.length; i++) {
      if (overlays[i].style.display === 'block') {
        text += overlays[i].textContent;
      }
    }
    if (text !== overlayText) {
      if (overlayText && now - overlayChanged > 1000) {
        report(
          `overlay held=${Math.round(now - overlayChanged)}ms eventLoopStalled=${overlayHadStall}`
        );
      }
      overlayText = text;
      overlayChanged = now;
      overlayHadStall = false;
    }
  }, 100);
  document.addEventListener('visibilitychange', reset);
  return () => {
    clearInterval(timer);
    cancelAnimationFrame(frameId);
    document.removeEventListener('visibilitychange', reset);
  };
};

export const PlayerFrame: Component = () => {
  let ref: HTMLDivElement | undefined;
  let startupOverlay: HTMLDivElement | undefined;
  let debugOverlay: HTMLElement | undefined;
  let webosDebugDetails: HTMLDivElement | undefined;
  let refreshWebosDebugDetails: (() => void) | undefined;
  const usesWebosDebugShell = getLegacyPlatform() === 'webos';
  const [showDebug, setShowDebug] = createSignal(false);
  const [mounted, setMounted] = createSignal(false);
  const [startupError, setStartupError] = createSignal<string>();
  const [debugContext, setDebugContext] = createSignal<{
    device: LegacyDebugDevice;
    machine: LegacyMachine;
    serverUrl: string;
    platform: LegacyPlatform;
  }>();

  const toggleDebugOverlay = () => {
    const visible = !showDebug();
    setShowDebug(visible);
    setDebugOverlay(visible);

    // Old WebOS fails to apply some reactive DOM updates after player mount.
    if (debugOverlay) {
      debugOverlay.style.display = visible ? 'block' : 'none';
    }
    if (visible) {
      refreshWebosDebugDetails?.();
    }
    console.log(
      `[legacy debug] Overlay toggled visible=${String(
        visible
      )}, elementMounted=${String(Boolean(debugOverlay))}`
    );
  };

  onMount(() => {
    if (!ref) {
      return;
    }

    enableDebugOverlayFromEnv(import.meta.env.VITE_DEBUG_OVERLAY);
    if (import.meta.env.VITE_LOGGING === 'true') {
      onCleanup(startLegacyPerformanceDiagnostics());
    }

    const platform = getLegacyPlatform();
    const legacyMachine = getLegacyMachine(platform);
    const cache = getLegacyStorage(platform);
    const memoryCache =
      platform === 'webos' ? new MemoryCache(cache) : undefined;
    // The embedding player decides the server, so the menu never offers it.
    const device = new Device(legacyMachine, cache, {
      serverSelection: false,
      ...(platform === 'webos'
        ? {
            transport: WebosWebSocket,
            createVideoPlaybackController: createWebosVideoPlayback,
            cacheBackend: memoryCache,
          }
        : platform === 'android'
          ? { reportUnexpectedExit: true, bypassMediaCache: isBrokerImage }
          : {}),
    });
    const configuredServerUrl = getLegacyBaseUrl(
      window.location,
      import.meta.env.VITE_BASE_URL,
      getServedServerUrl(document)
    );

    setDebugContext({
      device,
      machine: legacyMachine,
      serverUrl: configuredServerUrl ?? 'Stored device configuration',
      platform,
    });
    if (platform === 'webos') {
      const serverUrl = configuredServerUrl ?? 'Stored device configuration';
      const updateWebosDebugDetails = async () => {
        const detailsElement = webosDebugDetails;
        if (!detailsElement) {
          return;
        }

        const rows: Array<[string, string]> = [
          ['Player name', device.name ?? 'Not available'],
          ['Device ID', device.id ?? 'Not available'],
          ['Organization', 'Loading...'],
          ['Castmill network', 'Loading...'],
          ['Server', serverUrl],
          ['Adapter platform', 'webOS'],
          ['Browser connection', navigator.onLine ? 'Online' : 'Offline'],
          [
            'Server connection',
            formatLegacyConnectionStatus(device.getServerConnectionStatus()),
          ],
          ['Viewport', `${window.innerWidth} x ${window.innerHeight}`],
          ['Screen', `${window.screen.width} x ${window.screen.height}`],
          ['Device pixel ratio', String(window.devicePixelRatio || 1)],
        ];
        detailsElement.textContent = rows
          .map(([label, value]) => `${label}: ${value}`)
          .join('\n');

        try {
          await device.refreshIdentity();
          const [organization, network] = await Promise.all([
            device.getOrganizationName(),
            device.getCastmillNetworkName(),
          ]);
          rows[0][1] = device.name ?? 'Not available';
          rows[1][1] = device.id ?? 'Not available';
          rows[2][1] = organization ?? 'Not available';
          rows[3][1] = network ?? 'Not available';
        } catch (error) {
          rows.push([
            'Player identity',
            error instanceof Error ? error.message : String(error),
          ]);
        }

        try {
          const timezone = legacyMachine.getTimezone
            ? await legacyMachine.getTimezone()
            : Intl.DateTimeFormat().resolvedOptions().timeZone;
          rows.push(['Timezone', timezone || 'Not available']);
        } catch (error) {
          rows.push([
            'Timezone',
            error instanceof Error ? error.message : String(error),
          ]);
        }

        try {
          const info = await legacyMachine.getDeviceInfo();
          rows.push(
            ['Application type', info.appType],
            ['Application version', info.appVersion],
            ['Operating system', info.os],
            ['Hardware', info.hardware]
          );
          const optionalRows: Array<[string, string | undefined]> = [
            ['Build commit', info.appCommit],
            ['Environment version', info.environmentVersion],
            ['Chromium version', info.chromiumVersion],
            ['V8 version', info.v8Version],
            ['Node.js version', info.nodeVersion],
            ['User agent', info.userAgent],
          ];
          optionalRows.forEach(([label, value]) => {
            if (value) {
              rows.push([label, value]);
            }
          });
        } catch (error) {
          rows.push([
            'Device information',
            error instanceof Error ? error.message : String(error),
          ]);
        }

        detailsElement.textContent = rows
          .map(([label, value]) => `${label}: ${value}`)
          .join('\n');
      };

      refreshWebosDebugDetails = () => {
        void updateWebosDebugDetails();
      };
    }

    if (
      platform === 'android' ||
      platform === 'webos' ||
      platform === 'electron'
    ) {
      console.log(
        `[legacy debug] Adapter platform=${platform}, userAgent=${navigator.userAgent}`
      );
      const allowedConsoleOrigin = getLegacyParentOrigin();
      const stopListening = listenForLegacyConsoleToggle(
        toggleDebugOverlay,
        allowedConsoleOrigin,
        true,
        platform === 'webos',
        platform === 'electron'
      );
      onCleanup(stopListening);
    }

    let startupStep = 'legacy bridge';
    void (async () => {
      legacyMachine.initLegacy?.();
      startupStep = 'device configuration';
      await device.init(configuredServerUrl);
      startupStep = 'cache initialization';
      await cache.init();

      startupStep = 'device mount';
      mountDevice(ref, device);
      startupOverlay?.style.setProperty('display', 'none');
      setMounted(true);
      if (platform === 'webos') {
        startupStep = 'wrapper notification';
        (legacyMachine as WebosLegacyMachine).notifyReady();
      }
    })().catch((error: unknown) => {
      device.reportStartupError(error);
      console.error(
        `Legacy adapter initialization failed during ${startupStep}`,
        error,
        error instanceof Error ? error.stack : undefined
      );
      setStartupError(error instanceof Error ? error.message : String(error));
    });
  });

  return (
    <>
      <div class="player-frame" ref={ref!} />
      <Show when={!mounted()}>
        <div
          class="legacy-startup"
          ref={(element) => {
            startupOverlay = element;
          }}
          role={startupError() ? 'alert' : 'status'}
        >
          <Show when={!startupError()}>
            <div class="legacy-startup__track">
              <div class="legacy-startup__fill" />
            </div>
          </Show>
          <span>{startupError() ?? 'Initializing player...'}</span>
        </div>
      </Show>
      <Show
        when={usesWebosDebugShell}
        fallback={
          <Show when={debugContext()}>
            {(context) => (
              <LegacyDebugOverlay
                overlayRef={(element) => {
                  debugOverlay = element;
                }}
                visible={showDebug()}
                {...context()}
              />
            )}
          </Show>
        }
      >
        <LegacyDebugShell
          visible={false}
          overlayRef={(element) => {
            debugOverlay = element;
          }}
        >
          <div class="legacy-debug-overlay__title">Player diagnostics</div>
          <div
            ref={(element) => {
              webosDebugDetails = element;
            }}
            class="legacy-debug-overlay__status"
          >
            WebOS debug console is open.
          </div>
        </LegacyDebugShell>
      </Show>
    </>
  );
};

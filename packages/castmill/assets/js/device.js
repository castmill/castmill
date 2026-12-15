/**
 * Device bootstrapping.
 *
 * (c) 2011-2024 Castmill AB All Rights Reserved.
 *
 */
import { StorageBrowser } from '@castmill/cache';
import {
  mountDevice,
  Device,
  BrowserMachine,
  CastmillOSMachine,
  DEFAULT_SERVERS,
  getCastmillOSBridge,
  withDefaultServer,
} from '@castmill/device';
import { enableDebugOverlayFromEnv } from '@castmill/player';
// Bundled into assets/device.css by the same esbuild run as this file, so the
// CSS module class names always match the device code.
import '@castmill/device/dist/style.css';

// Inlined by esbuild from the VITE_DEBUG_OVERLAY environment variable, see
// config/config.exs. The optional chain keeps the player booting if a build
// runs without that define, since esbuild then compiles `import.meta` to `{}`.
enableDebugOverlayFromEnv(import.meta.env?.VITE_DEBUG_OVERLAY);

(async () => {
  // Inside the Castmill OS kiosk shell the device talks to the OS through
  // its native bridge; in any other browser it is a plain web player.
  const castmillOS = getCastmillOSBridge();
  const machine = castmillOS
    ? new CastmillOSMachine(castmillOS)
    : new BrowserMachine();
  // The worker lives in /assets/ but must control the player page at "/".
  // The endpoint allows this scope with a Service-Worker-Allowed header.
  const browserCache = new StorageBrowser(
    'browser-cache',
    '/assets/',
    true,
    '/'
  );
  // Served by a Castmill server: always connect to it. Other servers only
  // allow their own player origins, so the menu offers no server selection.
  // The server renders its dashboard for the registration QR code:
  // DASHBOARD_URL, otherwise the dashboard of its only network. A server with
  // several networks and no DASHBOARD_URL renders none, and the player shows
  // only the pincode. init() also drops credentials saved for another server
  // before logging in.
  const element = document.getElementById('device');
  const device = new Device(machine, browserCache, {
    servers: withDefaultServer(
      DEFAULT_SERVERS,
      window.location.origin,
      element.dataset.dashboardUrl
    ),
  });

  await device.init(window.location.origin);
  await browserCache.init();

  mountDevice(element, device);
})();

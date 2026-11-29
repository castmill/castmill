/**
 * Castmill Player Service Worker (c) 2022 OptimalBits Sweden.
 *
 * This service worker enables the player to work offline.
 *
 *
 */
/// <reference lib="webworker" />

// Version number - update this to force cache refresh. Changing it deletes
// the cached player, so a device that goes offline before it is online again
// can't start: only change it when the old cache must not be used.
const SW_VERSION = '1.0.3';
const APP_CACHE_NAME = `castmill-app-${SW_VERSION}`;

// File patterns that should use network-first strategy (app code that may be updated)
const NETWORK_FIRST_PATTERNS = [/\.js$/, /\.html$/, /\.css$/];

// How long app code waits for the network before using the cached copy. A
// network that drops packets (rather than refusing connections) would
// otherwise keep a player that starts offline on a blank screen for minutes.
const NETWORK_TIMEOUT_MS = 10000;

// Request cache modes that explicitly ask for a network response.
const BYPASS_CACHE_MODES = ['no-cache', 'reload', 'no-store'];

// Check if a URL should use network-first strategy
function shouldUseNetworkFirst(url) {
  return NETWORK_FIRST_PATTERNS.some((pattern) => pattern.test(url));
}

self.addEventListener('install', function (event) {
  console.log(`Installed worker version ${SW_VERSION}`);
  // Skip waiting to activate immediately
  self.skipWaiting();
});

self.addEventListener('activate', function (event) {
  console.log(`Activated worker version ${SW_VERSION}`);
  // Clean up old caches
  event.waitUntil(
    caches
      .keys()
      .then((cacheNames) => {
        return Promise.all(
          cacheNames.map((cacheName) => {
            if (
              cacheName.startsWith('castmill-app-') &&
              cacheName !== APP_CACHE_NAME
            ) {
              console.log(`Deleting old cache: ${cacheName}`);
              return caches.delete(cacheName);
            }
          })
        );
      })
      .then(() => {
        // Take control of all clients immediately
        return self.clients.claim();
      })
  );
});

self.addEventListener('fetch', function (event) {
  const request = event.request;
  const url = new URL(request.url);

  // Use network-first for app code: the player page itself (a navigation,
  // e.g. to "/"), JS, HTML and CSS. The page must be cached too, or a player
  // that starts offline has nothing to load.
  if (
    request.method === 'GET' &&
    (request.mode === 'navigate' || shouldUseNetworkFirst(url.pathname))
  ) {
    event.respondWith(networkFirst(request, url));
  } else if (BYPASS_CACHE_MODES.indexOf(request.cache) !== -1) {
    // StorageBrowser refreshes cached data (channels, playlists) with
    // `cache: 'no-cache'`, so prefer the network over the stale copy. Fall back
    // to Cache Storage when offline because browsers (e.g. DevTools "Disable
    // cache") may also mark regular reads this way.
    event.respondWith(
      (async () => {
        try {
          return await fetch(request.clone());
        } catch (err) {
          const cachedResponse = await caches.match(request);
          if (cachedResponse) {
            return cachedResponse;
          }
          throw err;
        }
      })()
    );
  } else {
    // Use cache-first for other assets (media, fonts, etc.)
    event.respondWith(
      (async () => {
        const response = await caches.match(request);
        if (response) {
          return response;
        } else {
          const fetchRequest = request.clone();
          try {
            const result = await fetch(fetchRequest);
            return result;
          } catch (err) {
            console.error('Error fetching', err);
          }
        }
      })()
    );
  }
});

async function networkFirst(request, url) {
  const network = fetch(request.clone());
  // Settled later when the cached copy is used: don't report it as unhandled.
  network.catch(() => {});
  try {
    const networkResponse = await withTimeout(network, NETWORK_TIMEOUT_MS);

    // Cache the new response. Not a redirected one: browsers refuse it as
    // the answer to a navigation.
    if (networkResponse.ok && !networkResponse.redirected) {
      const cache = await caches.open(APP_CACHE_NAME);
      await cache.put(request, networkResponse.clone());
    }

    return networkResponse;
  } catch (err) {
    // Network failed or is too slow, try cache
    console.log('Network failed, falling back to cache for:', url.pathname);
    const cachedResponse = await caches.match(request);
    if (cachedResponse) {
      return cachedResponse;
    }
    // Nothing cached: keep waiting for the network.
    return network;
  }
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`no response in ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

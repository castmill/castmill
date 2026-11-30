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

// The player page. It is public (no session), unlike other pages in this
// worker's scope such as /admin: only this page is cached for navigations.
const PLAYER_PAGE = '/';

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
  // The page that registered this worker, and its code, loaded before the
  // worker existed: cache them now, or the player can't start offline until
  // it has loaded once more while online.
  event.waitUntil(
    withTimeout(cachePlayer(), 3 * NETWORK_TIMEOUT_MS).catch((err) =>
      console.log('Player not cached at install:', err)
    )
  );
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

  if (request.mode === 'navigate') {
    // Use network-first for the player page: it must be cached too, or a
    // player that starts offline has nothing to load. Other pages go to the
    // network untouched.
    if (request.method === 'GET' && isPlayerPage(url)) {
      event.respondWith(networkFirst(event, url));
    }
    return;
  }

  // Use network-first for app code (JS, HTML, CSS)
  if (request.method === 'GET' && shouldUseNetworkFirst(url.pathname)) {
    event.respondWith(networkFirst(event, url));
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

function isPlayerPage(url) {
  return url.origin === self.location.origin && url.pathname === PLAYER_PAGE;
}

// Network first, with the cached copy when the network fails, answers with a
// server error, or takes longer than NETWORK_TIMEOUT_MS (including caching
// the response). Successful responses are cached, also when they arrive late.
async function networkFirst(event, url) {
  const request = event.request;
  const network = fetch(request.clone()).then((response) => ({
    response,
    stored: cacheable(response)
      ? store(request, response.clone())
      : Promise.resolve(),
  }));
  // Keeps the worker alive until a late response is cached, after the cached
  // copy was already served.
  event.waitUntil(network.then((r) => r.stored).catch(() => {}));

  let response;
  try {
    response = await withTimeout(
      network.then(async (r) => {
        await r.stored;
        return r.response;
      }),
      NETWORK_TIMEOUT_MS
    );
  } catch (err) {
    // Network failed or is too slow, try cache
    console.log('Network failed, falling back to cache for:', url.pathname);
    const cachedResponse = await caches.match(request);
    if (cachedResponse) {
      return cachedResponse;
    }
    // Nothing cached: keep waiting for the network.
    return network.then((r) => r.response);
  }
  if (response.status >= 500) {
    const cachedResponse = await caches.match(request);
    if (cachedResponse) {
      console.log(
        `Server error ${response.status}, using cache for:`,
        url.pathname
      );
      return cachedResponse;
    }
  }
  return response;
}

// Not redirected responses: browsers refuse them as the answer to a
// navigation.
function cacheable(response) {
  return response.ok && !response.redirected;
}

// A failed write (e.g. storage quota) must not keep a fresh response from the
// player.
async function store(request, response) {
  try {
    const cache = await caches.open(APP_CACHE_NAME);
    await cache.put(request, response);
  } catch (err) {
    console.log('Could not cache', request.url || request, err);
  }
}

// Caches the player page and the app code it loads (same-origin /assets/).
async function cachePlayer() {
  const page = await fetch(PLAYER_PAGE, { cache: 'no-cache' });
  if (!cacheable(page)) {
    throw new Error(`player page: HTTP ${page.status}`);
  }
  const html = await page.clone().text();
  await store(PLAYER_PAGE, page);
  await Promise.all(
    playerAssets(html).map(async (asset) => {
      const response = await fetch(asset);
      if (cacheable(response)) {
        await store(asset, response);
      }
    })
  );
}

function playerAssets(html) {
  // A RegExp loop rather than String.matchAll (Chrome 73+), for older
  // WebViews.
  const pattern = /(?:src|href)="(\/assets\/[^"]+)"/g;
  const assets = [];
  let m;
  while ((m = pattern.exec(html))) {
    const asset = m[1].replace(/&amp;/g, '&');
    if (assets.indexOf(asset) === -1) assets.push(asset);
  }
  return assets;
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`no response in ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

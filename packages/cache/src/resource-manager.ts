/**
 * (c) Copyright 2022 Castmill AB, Sweden.
 * AGPL v3.0 License applies by default - see https://www.gnu.org/licenses/agpl-3.0.en.html
 * unless a paid license provided by the copyright holder.
 *
 */
// import "whatwg-fetch";

import { ItemType, type SetItemCacheOptions } from './cache';
import type { CacheBackend } from './cache-backend';

let resourceManager: ResourceManager;

/**
 * Maximum time init() waits for cached code revalidation before letting the
 * player start with the cached code. Revalidation continues in the background.
 */
export const CODE_REVALIDATION_TIMEOUT_MS = 10000;

/**
 * Returns the origin of a (possibly relative) URL, or undefined when it has
 * no usable origin. Relative URLs resolve against the current document.
 */
export function urlOrigin(url: string): string | undefined {
  try {
    const base = typeof location !== 'undefined' ? location.href : undefined;
    const origin = new URL(url, base).origin;
    return origin && origin !== 'null' ? origin : undefined;
  } catch {
    return undefined;
  }
}

interface ResourceManagerOpts {
  authToken?: string;
  /**
   * URLs or origins of the servers that may receive the auth token, usually
   * the Castmill API base URL. Requests to any other origin, such as external
   * media hosts, are sent without credentials. Defaults to the document's
   * own origin.
   */
  authOrigins?: string[];
  /** Use the original URL directly for selected media, without persisting it. */
  bypassMediaCache?: (url: string) => boolean;
  isOnline?: () => boolean;
  needsRefresh?: () => void;
  codeRevalidationTimeoutMs?: number;
}

/**
 * The resource manager is responsible for handling all the resources needed by
 * the player. It provides a cache mechanism that minimizes the network requests
 * as well as support for said resources to work offline.
 *
 * The resource manager should be used as a singleton, instantiated once using the
 * provided factory static method.
 *
 * There are three types of resources that have different characteristics.
 *
 * 1) Data resources: These are resources that are loaded from the server and
 * are assumed to have a short freshness period, by defaul JSON data.
 * For example it could be weather data used by a weather widget.
 * Data resources are downloaded by the ResourceManager and stored in the integration.
 *
 * 2) Code resources: These are resources that implement functionality, for
 * example code used by a widget. These resources also have a short freshness
 * period but we must trigger a reload if we know that there is a new version.
 * Code resources are downloaded by the ResourceManager and stored in the integration.
 *
 * 3) Media resources: These resources are considered immutable, often large in size,
 * meaning that once they are cached we will never need to fetch them again as long as
 * they are still cached. Media resources are downloaded by the integration
 * and stored in the integration.
 *
 */
export class ResourceManager {
  private authHeader?: string;
  private authOrigins: string[];

  /**
   * Singleton factory method
   * TODO: determine if we really need this singleton behaviour, and if not, remove it.
   * @param cache The cache to use for the resource manager.
   * @returns
   */
  static createResourceManager(
    cache: CacheBackend,
    opts: ResourceManagerOpts
  ): ResourceManager {
    resourceManager = resourceManager || new ResourceManager(cache, opts);
    return resourceManager;
  }

  constructor(
    private cache: CacheBackend,
    private opts: ResourceManagerOpts = {}
  ) {
    this.authHeader = opts.authToken ? `Bearer ${opts.authToken}` : undefined;
    const origins =
      opts.authOrigins ??
      (typeof location !== 'undefined' ? [location.href] : []);
    this.authOrigins = origins
      .map((origin) => urlOrigin(origin))
      .filter((origin): origin is string => !!origin);
  }

  async init() {
    await this.cache.init();

    // Get all the code resources
    const codeResources = await this.cache.list(ItemType.Code);
    if (!codeResources.length) {
      return;
    }

    // Revalidation must not block startup: an unresponsive server would
    // otherwise prevent playback of the cached code. Cached code is kept on
    // failure, and a late change still triggers needsRefresh.
    const revalidation = this.revalidateCode(codeResources).catch((err) =>
      console.error('Code revalidation failed', err)
    );
    const timeoutMs =
      this.opts.codeRevalidationTimeoutMs ?? CODE_REVALIDATION_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        console.warn('Code revalidation timed out; using cached code');
        resolve();
      }, timeoutMs);
    });
    await Promise.race([revalidation, deadline]);
    clearTimeout(timer);
  }

  private async revalidateCode(
    codeResources: { url: string; cachedUrl: string }[]
  ) {
    // re-fetch all the code resources
    let needRefresh = false;
    for (const codeResource of codeResources) {
      const newCode = await this.fetchCode(codeResource.url);
      if (newCode) {
        const cachedItem = await this.getRetained(codeResource.url);
        if (cachedItem === null) continue;
        let oldCode: string | undefined;
        try {
          oldCode = cachedItem
            ? await this.fetchCode(cachedItem.cachedUrl)
            : undefined;
        } finally {
          this.releaseItem(cachedItem);
        }

        if (oldCode !== newCode) {
          await this.cache.set(
            codeResource.url,
            ItemType.Code,
            'text/javascript',
            {
              force: true,
              headers: this.getAuthHeader(codeResource.url),
            }
          );
          needRefresh = true;
        }
      }
    }

    // Check if any of the code resources has changed, if so call the needsRefresh callback
    // to trigger a reload of the page so that the new code can be used.
    if (needRefresh && this.opts.needsRefresh) {
      await this.opts.needsRefresh();
    }
  }

  /**
   * Imports a Javascript module from the cache.
   * @param url The url of the module to import.
   */
  // https://stackoverflow.com/questions/47978809/how-to-dynamically-execute-eval-javascript-code-that-contains-an-es6-module-re
  async import<T = any>(url: string): Promise<T | void> {
    let item = await this.getRetained(url);
    try {
      if (!item) {
        item = await this.setRetained(url, ItemType.Code, 'text/javascript', {
          headers: this.getAuthHeader(url),
          force: false,
        });
      }

      if (item) {
        const uri = await this.buildCodeDataUri(item.cachedUrl);

        if (uri) {
          // Important to have an if statement here, otherwise the code will be compiled to import(await this.buildCodeDataUri(item.cachedUrl));
          // await inside an import doen't work on older browsers.
          return import(/* @vite-ignore */ uri) as Promise<T>;
        }
      }
    } finally {
      this.releaseItem(item);
    }
  }

  private async buildCodeDataUri(url: string): Promise<string> {
    const code = await this.fetchCode(url);
    if (!code) {
      throw Error(`Failed to fetch code for ${url}`);
    }
    return `data:text/javascript,${code};`;
  }

  /**
   * getData
   *
   * Returns possibly cached data for a given URL. If the data is not cached it will
   * be cached and returned if possible.
   *
   * @param url
   * @param freshness
   * @param opts
   * @returns
   */
  async getData<T = any>(url: string, freshness: number): Promise<T | void> {
    let item = await this.getRetained(url);
    try {
      // Entries without storedAt predate download-time tracking; their
      // timestamp is the last access time, so treat them as stale.
      const age =
        item?.storedAt !== undefined ? Date.now() - item.storedAt : Infinity;

      // A negative age means the clock moved backwards since the download (for
      // example a player without a real-time clock that boots at its epoch
      // before network time sync). Treat it as stale, otherwise the entry would
      // stay "fresh" until the clock catches up with the download time.
      if (!item || age < 0 || age >= freshness) {
        try {
          const freshItem = await this.setRetained(
            url,
            ItemType.Data,
            'application/json',
            {
              headers: this.getAuthHeader(url),
              force: true,
            }
          );
          if (freshItem) {
            this.releaseItem(item);
            item = freshItem;
          }
        } catch (err) {
          // Network fetch failed — fall back to stale cached data if available.
          if (item && this.cache.release) {
            if (!(await this.cache.hasUrl(url))) {
              this.releaseItem(item);
              item = undefined;
            }
          } else {
            this.releaseItem(item);
            item = await this.getRetained(url);
          }
        }
      }
      if (item) {
        return (await this.fetchJson(item.cachedUrl)) as T;
      }
    } finally {
      this.releaseItem(item);
    }
  }

  /**
   * getFreshData
   *
   * Downloads and caches data for a given URL, ignoring any cached copy. Unlike
   * getData it never falls back to stale cached data: it returns undefined when
   * the download fails.
   *
   * @param url
   * @returns
   */
  async getFreshData<T = any>(url: string): Promise<T | void> {
    const item = await this.setRetained(
      url,
      ItemType.Data,
      'application/json',
      {
        headers: this.getAuthHeader(url),
        force: true,
      }
    ).catch(() => undefined);
    if (item) {
      try {
        return (await this.fetchJson(item.cachedUrl)) as T;
      } finally {
        this.releaseItem(item);
      }
    }
  }

  /**
   *
   * getMedia
   *
   * Returns the cached media for a given URL. If the media is not cached it will
   * be cached but no URL will be returned.
   *
   * @param url of the media to get.
   *
   * @returns
   */
  async getMedia(url: string): Promise<string | void> {
    // Guard against undefined/null urls
    if (!url) {
      console.warn('[ResourceManager] getMedia called with undefined/null url');
      return;
    }

    if (url.startsWith('data:') || this.opts.bypassMediaCache?.(url)) {
      return url;
    }

    let item = await this.cache.get(url);
    if (!item) {
      try {
        item = await this.cache.set(url, ItemType.Media, 'media/*', {
          headers: this.getAuthHeader(url),
          force: false,
        });
      } catch (error) {
        console.error('Unable to cache media', url, error);
        return;
      }
    }
    return item?.cachedUrl;
  }

  async refreshMedia(url: string): Promise<string | void> {
    if (this.opts.bypassMediaCache?.(url)) {
      return url;
    }
    await this.cache.invalidate(url);
    return this.getMedia(url);
  }

  /**
   *
   *  cacheMedia
   *
   *  Caches a media resource if it is not cached already.
   *  This is useful when we just want to cache a resource
   *  without returning it, for example when preloading media resources to be used later.
   *
   * @param url
   */
  async cacheMedia(url: string): Promise<void> {
    if (url.startsWith('data:') || this.opts.bypassMediaCache?.(url)) {
      return;
    }

    if (await this.cache.hasUrl(url)) {
      return;
    }

    try {
      await this.cache.set(url, ItemType.Media, 'media/*', {
        headers: this.getAuthHeader(url),
        force: false,
      });
    } catch (error) {
      console.error('Unable to cache media', url, error);
    }
  }

  close() {
    this.cache.close();
  }

  /**
   *
   * @param url The url of the data resource to fetch.
   */
  private async fetchJson(url: string): Promise<any> {
    try {
      const response = await fetch(url, {
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          ...this.getAuthHeader(url),
        },
      });

      if (response.ok) {
        const data = await response.json();
        return data;
      }
    } catch (err) {
      console.error(err);
    }
  }

  private async fetchCode(url: string): Promise<any> {
    try {
      const response = await fetch(url, {
        headers: {
          Accept: 'application/json',
          ...this.getAuthHeader(url),
        },
      });

      if (response.ok) {
        return response.text();
      }
    } catch (err) {
      console.error(err);
    }
  }

  private getRetained(url: string) {
    return this.cache.release
      ? this.cache.get(url, { retain: true })
      : this.cache.get(url);
  }

  private setRetained(
    url: string,
    type: ItemType,
    mimeType: string,
    opts: SetItemCacheOptions
  ) {
    return this.cache.set(
      url,
      type,
      mimeType,
      this.cache.release ? { ...opts, retain: true } : opts
    );
  }

  private releaseItem(item: { cachedUrl: string } | null | undefined): void {
    if (item?.cachedUrl) {
      this.cache.release?.(item.cachedUrl);
    }
  }

  private getAuthHeader(url: string): { Authorization: string } | {} {
    const origin = this.authHeader ? urlOrigin(url) : undefined;
    if (origin && this.authOrigins.indexOf(origin) !== -1) {
      return { Authorization: this.authHeader! };
    }
    return {};
  }
}

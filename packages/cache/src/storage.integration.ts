import type { ItemType } from './cache';
/**
 * File Integration Interface.
 *
 * This interface is used to integrate the cache with other systems.
 * Implement this interface for the target hardware and use the implementation
 * when instantiating the cache.
 *
 */

export interface StorageItem {
  url: string;
  size: number; // Size in bytes of the item.
  sourceUrl?: string; // Original URL when a stored file gets a new local URL after restart.
  headers?: Record<string, string>; // Optional headers required to get the stored item.
  type?: ItemType; // Restored item type; defaults to media when omitted.
  storedAt?: number; // Download time of a restored item (ms since epoch).
}

export interface StorageInfo {
  used: number; // Size in bytes of the used storage.
  total: number; // Size in bytes of the total storage.
}

export interface StoreOptions {
  headers?: Record<string, string>;
  data?: any;
  type?: 'code' | 'data' | 'media';
  /**
   * Keep a revocable cached URL (such as a session blob URL) alive against
   * runtime eviction until `releaseFile` is called once.
   */
  retain?: boolean;
}

export interface RetrieveOptions {
  /**
   * Keep a revocable cached URL (such as a session blob URL) alive against
   * runtime eviction until `releaseFile` is called once.
   */
  retain?: boolean;
}

export type StoreResult = 'SUCCESS' | 'FAILURE';

export type StoreError =
  | 'NONE'
  | 'UNKNOWN'
  | 'NOT_FOUND'
  | 'NOT_ALLOWED'
  | 'NOT_SUPPORTED'
  | 'TOO_LARGE'
  | 'NOT_ENOUGH_SPACE';

export interface StoreFileReturnValue {
  result: {
    code: StoreResult;
    error?: StoreError;
    errMsg?: string;
    /** Restrict capacity eviction to these source URLs; omitted means all items. */
    evictableUrls?: string[];
  };
  item?: StorageItem;
}

export interface StorageIntegration {
  /**
   * Perform any initialization required by the cache.
   */
  init(): Promise<void>;

  /**
   * Returns the information about the storage.
   */
  info(): Promise<StorageInfo>;

  /**
   * List the files of the cache, if possible support pagination.
   */
  listFiles(): Promise<StorageItem[]>;

  /**
   * Store a file on a given key. The file must be downloaded and
   * stored by the integration in the most efficient way for the
   * given platform.
   *
   * @param url
   * @param opts Options such as request headers, and/or data.
   */
  storeFile(url: string, opts?: StoreOptions): Promise<StoreFileReturnValue>;

  /**
   * Retrieves a uri like string representing a file in the storage.
   *
   * NOTE:  Maybe not needed since we are storing the uri in indexedDB.
   * @param url
   * @param opts
   */
  retrieveFile(url: string, opts?: RetrieveOptions): Promise<string | void>;

  /**
   * Increments the active reader count for a revocable cached URL so runtime
   * eviction defers revoking it until every reader calls `releaseFile`.
   */
  retainFile?(cachedUrl: string): void;

  /**
   * Releases one retained reference acquired via `retain: true` or
   * `retainFile`, revoking the URL if it was evicted while in use.
   */
  releaseFile?(cachedUrl: string): void;

  /**
   * Whether the integration can currently tell if the file of a cached URL
   * exists. When it returns false (e.g. a directory it has no permission to
   * read yet), the cache keeps the item instead of treating it as missing.
   * Defaults to true when not implemented.
   */
  canVerifyFile?(cachedUrl: string): boolean;

  /**
   * Deletes a file from the storage.
   *
   * @param url
   *
   */
  deleteFile(url: string): Promise<void>;

  /**
   * Deletes all the files from the storage
   */
  deleteAllFiles(): Promise<void>;

  /**
   * Close the storage.
   *
   * Frees any listeners and/or resources used by the storage.
   */
  close(): Promise<void>;
}

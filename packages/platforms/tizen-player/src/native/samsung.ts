/**
 * Typed, feature-detected access to the Samsung Smart Signage (SSSP) and
 * Tizen web APIs. `b2bapis` and `webapis` are injected by the scripts that
 * index.html loads from `$B2BAPIS` and `$WEBAPIS`; `tizen` is provided by the
 * web runtime. Every accessor returns undefined when an API is missing (a
 * browser, an older firmware, or a missing privilege), so callers can degrade.
 */

type Success<T> = (value: T) => void;
type Failure = (error: unknown) => void;

export interface B2BControl {
  getMACAddress?(): string;
  getSerialNumber?(): string;
  getFirmwareVersion?(): string;
  getCurrentTemperature?(): string | number;
  getSystemUpTime?(): string | number;
  getURLLauncherAddress?(): string;
  rebootDevice?(onSuccess: Success<unknown>, onError?: Failure): void;
  setPowerOff?(onSuccess: Success<unknown>, onError?: Failure): void;
  setURLLauncherAddress?(
    address: string,
    onSuccess: Success<unknown>,
    onError?: Failure
  ): void;
}

export interface ProductInfo {
  getRealModel?(): string;
  getModel?(): string;
  getFirmware?(): string;
  getDuid?(): string;
}

export interface SamsungNetwork {
  getActiveConnectionType?(): number;
  getIp?(): string;
  getMac?(): string;
  getWiFiSsid?(): string;
  getWiFiSignalStrengthLevel?(): number;
}

export interface AppCommon {
  setScreenSaver?(
    state: number,
    onSuccess?: Success<unknown>,
    onError?: Failure
  ): void;
  AppCommonScreenSaverState?: { SCREEN_SAVER_OFF?: number };
}

export interface TizenFile {
  name: string;
  fullPath: string;
  isDirectory: boolean;
  fileSize?: number;
  toURI(): string;
  listFiles(onSuccess: Success<TizenFile[]>, onError?: Failure): void;
  createDirectory(name: string): TizenFile;
  createFile(name: string): TizenFile;
  resolve(name: string): TizenFile;
  deleteFile(path: string, onSuccess?: () => void, onError?: Failure): void;
  deleteDirectory(
    path: string,
    recursive: boolean,
    onSuccess?: () => void,
    onError?: Failure
  ): void;
  moveTo(
    source: string,
    destination: string,
    overwrite: boolean,
    onSuccess?: () => void,
    onError?: Failure
  ): void;
  openStream(
    mode: 'r' | 'w',
    onSuccess: Success<TizenFileStream>,
    onError?: Failure,
    encoding?: string
  ): void;
}

export interface TizenFileStream {
  read(charCount: number): string;
  write(text: string): void;
  close(): void;
  bytesAvailable?: number;
}

export interface TizenDownloadListener {
  onprogress?(id: number, received: number, total: number): void;
  onpaused?(id: number): void;
  oncanceled?(id: number): void;
  oncompleted?(id: number, path: string): void;
  onfailed?(id: number, error: unknown): void;
}

export interface Tizen {
  filesystem?: {
    resolve(
      location: string,
      onSuccess: Success<TizenFile>,
      onError?: Failure,
      mode?: 'r' | 'rw'
    ): void;
  };
  download?: {
    start(request: unknown, listener?: TizenDownloadListener): number;
    cancel(id: number): void;
  };
  DownloadRequest?: new (
    url: string,
    destination?: string,
    fileName?: string,
    networkType?: string,
    httpHeader?: Record<string, string>
  ) => unknown;
  systeminfo?: {
    getPropertyValue(
      property: string,
      onSuccess: Success<unknown>,
      onError?: Failure
    ): void;
    getTotalMemory?(): number;
    getAvailableMemory?(): number;
  };
}

interface SamsungGlobals {
  b2bapis?: { b2bcontrol?: B2BControl };
  webapis?: {
    productinfo?: ProductInfo;
    network?: SamsungNetwork;
    appcommon?: AppCommon;
  };
  tizen?: Tizen;
}

const globals = (): SamsungGlobals => window as unknown as SamsungGlobals;

export const b2bcontrol = (): B2BControl | undefined =>
  globals().b2bapis?.b2bcontrol;
export const productinfo = (): ProductInfo | undefined =>
  globals().webapis?.productinfo;
export const network = (): SamsungNetwork | undefined =>
  globals().webapis?.network;
export const appcommon = (): AppCommon | undefined =>
  globals().webapis?.appcommon;
export const tizen = (): Tizen | undefined => globals().tizen;

/** Samsung callbacks can stay silent; never let a caller wait forever. */
export const NATIVE_TIMEOUT_MS = 10_000;

/** Samsung APIs fail with WebAPIException-like `{ name, message, code }`. */
export function describeNativeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object') {
    const { message, name, code } = error as {
      message?: unknown;
      name?: unknown;
      code?: unknown;
    };
    const text = [message, name, code].find(
      (value) =>
        (typeof value === 'string' && value !== '') ||
        (typeof value === 'number' && Number.isFinite(value))
    );
    if (text !== undefined) return String(text);
  }
  return String(error);
}

/**
 * Calls a callback-style Samsung API and resolves with its result. Rejects
 * when the API throws, calls its error callback, or does not answer within
 * `timeoutMs`.
 */
export function callNative<T>(
  name: string,
  invoke: (onSuccess: Success<T>, onError: Failure) => void,
  timeoutMs = NATIVE_TIMEOUT_MS
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
      reject(new Error(`${name} timed out`));
    }, timeoutMs);
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settle();
    };
    try {
      invoke(
        (value) => finish(() => resolve(value)),
        (error) =>
          finish(() =>
            reject(new Error(`${name} failed: ${describeNativeError(error)}`))
          )
      );
    } catch (error) {
      finish(() =>
        reject(new Error(`${name} failed: ${describeNativeError(error)}`))
      );
    }
  });
}

type Getter<T> = T extends () => infer R ? R : never;

/**
 * Calls the synchronous getter `method` of `api` (keeping `this`), returning
 * undefined when the API or method is missing or throws.
 */
export function readNative<A, K extends keyof A>(
  api: A | undefined,
  method: K
): Getter<NonNullable<A[K]>> | undefined {
  const read = api?.[method];
  if (typeof read !== 'function') return undefined;
  try {
    return read.call(api);
  } catch (error) {
    console.error(
      `Samsung API ${String(method)} failed`,
      describeNativeError(error)
    );
    return undefined;
  }
}

/** Tizen version from the user agent, e.g. "Tizen 5.0" -> "5.0". */
export function getTizenVersion(
  userAgent: string = navigator.userAgent
): string | undefined {
  return /Tizen[ /]([0-9.]+)/.exec(userAgent)?.[1];
}

/**
 * Turns the display's screen saver off: a signage app plays without user
 * input, and the TV profile would otherwise dim the panel after a while.
 */
export function disableScreenSaver(): void {
  const api = appcommon();
  const off = api?.AppCommonScreenSaverState?.SCREEN_SAVER_OFF;
  if (!api?.setScreenSaver || off === undefined) return;
  try {
    api.setScreenSaver(
      off,
      () => undefined,
      (error) =>
        console.error(
          'Unable to disable the screen saver',
          describeNativeError(error)
        )
    );
  } catch (error) {
    console.error(
      'Unable to disable the screen saver',
      describeNativeError(error)
    );
  }
}

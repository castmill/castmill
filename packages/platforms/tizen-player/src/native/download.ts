import { describeNativeError, tizen } from './samsung';

/** A download that makes no progress for this long is cancelled. */
export const DOWNLOAD_STALL_MS = 60_000;

export function canDownload(): boolean {
  const api = tizen();
  return !!api?.download && typeof api.DownloadRequest === 'function';
}

/**
 * Downloads `url` with the display's download manager into `destination`
 * (a virtual path such as `wgt-private/castmill-cache`) as `fileName`. Large
 * media are written straight to flash instead of being held in memory.
 */
export function download(
  url: string,
  destination: string,
  fileName: string,
  stallMs = DOWNLOAD_STALL_MS
): Promise<void> {
  const api = tizen();
  if (!api?.download || !api.DownloadRequest) {
    return Promise.reject(new Error('Tizen download API is unavailable'));
  }
  const { download: manager, DownloadRequest } = api;
  return new Promise<void>((resolve, reject) => {
    let id: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    const watch = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (id !== undefined) {
          try {
            manager.cancel(id);
          } catch {
            // The download may already have ended.
          }
        }
        finish(new Error('Download stalled'));
      }, stallMs);
    };
    try {
      watch();
      id = manager.start(new DownloadRequest(url, destination, fileName), {
        onprogress: watch,
        oncompleted: () => finish(),
        oncanceled: () => finish(new Error('Download was cancelled')),
        onfailed: (_id, error) =>
          finish(
            new Error(`Download failed: ${describeNativeError(error)}`)
          ),
      });
    } catch (error) {
      finish(new Error(`Download failed: ${describeNativeError(error)}`));
    }
  });
}

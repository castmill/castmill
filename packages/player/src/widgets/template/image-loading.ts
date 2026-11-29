import type { ResourceManager } from '@castmill/cache';

const IMAGE_CACHE_TIMEOUT_MS = 5000;

export function createImageObjectUrl(source: string): {
  url: string;
  release: () => void;
} {
  const match = /^data:(image\/[^;,]+(?:;[^,]*)?);base64,/i.exec(source);
  if (
    !match ||
    typeof window === 'undefined' ||
    typeof window.URL?.createObjectURL !== 'function' ||
    typeof window.URL?.revokeObjectURL !== 'function' ||
    typeof window.Blob !== 'function'
  ) {
    return { url: source, release: () => {} };
  }

  try {
    const decoded = window.atob(source.slice(match[0].length));
    const bytes = new Uint8Array(decoded.length);
    for (let index = 0; index < decoded.length; index++) {
      bytes[index] = decoded.charCodeAt(index);
    }
    const url = window.URL.createObjectURL(
      new window.Blob([bytes], { type: match[1] })
    );
    let released = false;
    return {
      url,
      release: () => {
        if (released) return;
        released = true;
        window.URL.revokeObjectURL(url);
      },
    };
  } catch (error) {
    console.warn('Could not create image object URL, using data URL', error);
    return { url: source, release: () => {} };
  }
}

export async function getImageMediaWithTimeout(
  resourceManager: Pick<ResourceManager, 'getMedia'>,
  url: string
): Promise<string | void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, IMAGE_CACHE_TIMEOUT_MS);
  });
  try {
    // Let the cache finish in the background without holding up playback.
    return await Promise.race([resourceManager.getMedia(url), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export function prepareImage(
  url: string,
  createImage: () => HTMLImageElement = () => new Image()
): { ready: Promise<void>; release: () => void } {
  const image = createImage();
  let cancel: () => void = () => {};
  const ready = new Promise<void>((resolve, reject) => {
    let settled = false;
    let decoding = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      image.onload = null;
      image.onerror = null;
      if (error) reject(error);
      else resolve();
    };
    const loaded = () => {
      if (settled || decoding) return;
      decoding = true;
      if (typeof image.decode === 'function') {
        image.decode().then(
          () => finish(),
          () => finish(new Error('Image could not be decoded'))
        );
      } else {
        finish();
      }
    };
    const timeout = setTimeout(
      () => finish(new Error('Image load timed out')),
      30000
    );
    cancel = () => finish();
    image.onload = loaded;
    image.onerror = () => finish(new Error('Image could not be loaded'));
    image.src = url;
    if (image.complete && image.naturalWidth > 0) loaded();
  });
  return {
    ready,
    release: () => {
      cancel();
      image.src = '';
    },
  };
}

export function preloadImages(
  urls: string[],
  createImage: () => HTMLImageElement = () => new Image()
): Promise<void> {
  const images = urls.map((url) => prepareImage(url, createImage));
  const release = () => images.forEach((image) => image.release());
  return Promise.all(images.map((image) => image.ready)).then(
    () => release(),
    (error) => {
      release();
      throw error;
    }
  );
}

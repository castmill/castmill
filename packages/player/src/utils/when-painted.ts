import {
  cancelAnimationFrame,
  requestAnimationFrame,
} from '../widgets/scroll/animation';

/** Longest time a cut keeps the outgoing layer while the next one paints. */
export const PAINT_HOLD_MAX_MS = 1000;

/** `requestVideoFrameCallback` is missing on old players (Chrome 38). */
type FrameVideo = Omit<
  HTMLVideoElement,
  'requestVideoFrameCallback' | 'cancelVideoFrameCallback'
> & {
  requestVideoFrameCallback?: (callback: () => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
};

const nextFrame = (callback: () => void): (() => void) => {
  const handle = requestAnimationFrame(() => callback());
  return () => cancelAnimationFrame(handle);
};

/** Calls `ready` once `video` has presented a frame since playback started. */
function whenVideoFrame(video: FrameVideo, ready: () => void): () => void {
  if (video.requestVideoFrameCallback) {
    const handle = video.requestVideoFrameCallback(ready);
    return () => video.cancelVideoFrameCallback?.(handle);
  }
  // Chrome 38: a frame is on screen once the playback position moves.
  const start = video.currentTime;
  const check = () => {
    if (video.readyState >= 2 && video.currentTime > start) {
      stop();
      ready();
    }
  };
  const stop = () => video.removeEventListener('timeupdate', check);
  video.addEventListener('timeupdate', check);
  return stop;
}

function whenImageLoaded(image: HTMLImageElement, ready: () => void) {
  if (image.complete) {
    ready();
    return () => {};
  }
  const done = () => {
    stop();
    ready();
  };
  const stop = () => {
    image.removeEventListener('load', done);
    image.removeEventListener('error', done);
  };
  image.addEventListener('load', done);
  image.addEventListener('error', done);
  return stop;
}

/**
 * Calls `done` once the content of `el` has been painted: its images have
 * loaded, its videos show moving frames, and two animation frames have
 * passed. Slow players need this before the layer covering `el` is
 * removed, or they show a black frame. `done` is always called
 * asynchronously, at the latest after `maxMs`. Returns a cancel function.
 */
export function whenPainted(
  el: HTMLElement,
  done: () => void,
  maxMs = PAINT_HOLD_MAX_MS
): () => void {
  const cancels: (() => void)[] = [];
  let finished = false;
  const cancel = () => {
    finished = true;
    clearTimeout(deadline);
    cancels.forEach((stop) => stop());
  };
  const finish = () => {
    if (finished) return;
    cancel();
    done();
  };
  const deadline = setTimeout(finish, maxMs);

  const media: HTMLElement[] = [
    ...Array.prototype.slice.call(el.querySelectorAll('video')),
    ...Array.prototype.slice.call(el.querySelectorAll('img')),
  ];
  let pending = media.length + 1;
  const onReady = () => {
    if (--pending > 0) return;
    // Two frames: the first commits the layer, the second is painted.
    cancels.push(nextFrame(() => cancels.push(nextFrame(finish))));
  };
  media.forEach((node) => {
    let called = false;
    const once = () => {
      if (called) return;
      called = true;
      onReady();
    };
    cancels.push(
      node.tagName === 'VIDEO'
        ? whenVideoFrame(node as FrameVideo, once)
        : whenImageLoaded(node as HTMLImageElement, once)
    );
  });
  onReady();
  return cancel;
}

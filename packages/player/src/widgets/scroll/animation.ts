/*
 * requestAnimationFrame and cancelAnimationFrame with vendor-prefixed and
 * setTimeout fallbacks. They are looked up on every call, so they work
 * whether or not `window` exists when this module loads.
 * Based on: https://gist.github.com/mertenvg/704cc30f419bb14bf34df9ef3083c1bf
 */

interface IndexableWindow {
  [key: string]: any;
}

const VENDORS = ['ms', 'moz', 'webkit', 'o'];

const findNative = (names: (vendor: string) => string[], standard: string) => {
  if (typeof window === 'undefined') return undefined;
  const win = window as unknown as IndexableWindow;
  if (typeof win[standard] === 'function') return win[standard].bind(win);
  for (const vendor of VENDORS) {
    for (const name of names(vendor)) {
      if (typeof win[name] === 'function') return win[name].bind(win);
    }
  }
  return undefined;
};

let lastTime = 0;

export const requestAnimationFrame = (
  callback: FrameRequestCallback
): number => {
  const native = findNative(
    (vendor) => [vendor + 'RequestAnimationFrame'],
    'requestAnimationFrame'
  );
  if (native) return native(callback);
  const currTime = new Date().getTime();
  const timeToCall = Math.max(0, 16 - (currTime - lastTime));
  lastTime = currTime + timeToCall;
  return setTimeout(
    () => callback(currTime + timeToCall),
    timeToCall
  ) as unknown as number;
};

export const cancelAnimationFrame = (id: number): void => {
  const native = findNative(
    (vendor) => [
      vendor + 'CancelAnimationFrame',
      vendor + 'CancelRequestAnimationFrame',
    ],
    'cancelAnimationFrame'
  );
  if (native) native(id);
  else clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
};

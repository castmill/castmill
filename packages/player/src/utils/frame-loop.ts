/**
 * Calls `callback` once per display frame until the returned function is
 * called. Frames keep animations in step with the screen refresh; a 16 ms
 * interval drifts against it and makes tweens skip or repeat frames. Falls
 * back to an interval where requestAnimationFrame is unavailable.
 */
export function startFrameLoop(callback: () => void): () => void {
  if (
    typeof requestAnimationFrame !== 'function' ||
    typeof cancelAnimationFrame !== 'function'
  ) {
    const interval = setInterval(callback, 16);
    return () => clearInterval(interval);
  }

  let stopped = false;
  let frame: number;
  const loop = () => {
    if (stopped) return;
    frame = requestAnimationFrame(loop);
    callback();
  };
  frame = requestAnimationFrame(loop);
  return () => {
    stopped = true;
    cancelAnimationFrame(frame);
  };
}

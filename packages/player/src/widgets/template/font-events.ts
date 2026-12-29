const FONT_METRICS_CHANGED = 'castmill:font-metrics-changed';

export function notifyFontMetricsChanged(): void {
  const event = document.createEvent('Event');
  event.initEvent(FONT_METRICS_CHANGED, false, false);
  window.dispatchEvent(event);
}

export function observeFontMetricsChanged(callback: () => void): () => void {
  window.addEventListener(FONT_METRICS_CHANGED, callback);
  return () => window.removeEventListener(FONT_METRICS_CHANGED, callback);
}

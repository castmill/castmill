import { JSX } from 'solid-js';

/**
 * Parses aspect ratio string "16:9" and returns the numeric ratio (width/height)
 */
export function parseAspectRatio(
  aspectRatio: string | undefined
): number | null {
  if (!aspectRatio) return null;

  const parts = aspectRatio.split(':');
  if (parts.length !== 2) return null;

  const width = parseFloat(parts[0]);
  const height = parseFloat(parts[1]);

  if (isNaN(width) || isNaN(height) || height === 0) return null;

  return width / height;
}

export const applyCss = (element: HTMLElement, css: JSX.CSSProperties) => {
  const styleDeclaration = (<unknown>css) as CSSStyleDeclaration;
  for (let key in styleDeclaration) {
    const styleProperty = styleDeclaration[key];
    if (styleProperty) {
      element.style[key] = styleProperty;
    }
  }
};

const ORIGIN = /^[a-z][a-z\d+.-]*:\/\/[^/?#]+/i;

/**
 * Resolves a root-relative URL (e.g. the widget font
 * `/widgets/weather/fonts/numerals.woff2` or
 * `/widget_assets/acme/fonts/demi.woff2`) against the origin of `baseUrl`, the
 * Castmill server, so it loads from that server instead of the page's own
 * origin (a device's player page or the dashboard). Absolute,
 * protocol-relative (`//`) and `data:` URLs, and a missing or invalid
 * `baseUrl`, leave `url` as it is.
 */
export function resolveServerUrl(url: string, baseUrl?: string): string {
  const origin = baseUrl ? ORIGIN.exec(baseUrl)?.[0] : undefined;
  if (!origin || typeof url !== 'string') return url;
  const trimmed = url.trim();
  return /^\/(?!\/)/.test(trimmed) ? `${origin}${trimmed}` : url;
}

import { JSX } from 'solid-js';
import type { JsonPlaylist, JsonWidget } from './interfaces';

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
 * Resolves the root-relative font URLs of a widget (e.g.
 * `/widgets/weather/fonts/numerals.woff2` or
 * `/widget_assets/acme/fonts/demi.woff2`) against the origin of `baseUrl`, so
 * they load from the Castmill server instead of the page's own origin (a
 * device's player page or the dashboard). Returns `widget` itself when nothing
 * changes, otherwise a copy.
 */
export function resolveWidgetFontUrls(
  widget: JsonWidget,
  baseUrl?: string
): JsonWidget {
  const origin = baseUrl ? ORIGIN.exec(baseUrl)?.[0] : undefined;
  if (!origin || !widget?.fonts?.length) return widget;
  let changed = false;
  const fonts = widget.fonts.map((font) => {
    const url = font?.url;
    if (typeof url !== 'string' || !/^\/(?!\/)/.test(url.trim())) return font;
    changed = true;
    return { ...font, url: `${origin}${url.trim()}` };
  });
  return changed ? { ...widget, fonts } : widget;
}

/**
 * `resolveWidgetFontUrls` for the widget of every playlist item. Returns
 * `playlist` itself when nothing changes, otherwise a copy.
 */
export function resolvePlaylistFontUrls(
  playlist: JsonPlaylist,
  baseUrl?: string
): JsonPlaylist {
  if (!playlist?.items) return playlist;
  let changed = false;
  const items = playlist.items.map((item) => {
    const widget = item.widget && resolveWidgetFontUrls(item.widget, baseUrl);
    if (widget === item.widget) return item;
    changed = true;
    return { ...item, widget };
  });
  return changed ? { ...playlist, items } : playlist;
}

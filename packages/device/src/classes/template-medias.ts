import type { JsonWidget } from '@castmill/player';

const MEDIA_COMPONENTS = ['image', 'video'];
const URL_OPTIONS = ['url', 'src', 'fallbackUrl', 'fallback'];
const CAROUSEL_COMPONENT = 'image-carousel';

const isRemoteUrl = (value: unknown): value is string =>
  typeof value === 'string' && /^https?:\/\//i.test(value.trim());

/**
 * Makes the root-relative font URLs of uploaded widgets (e.g.
 * `/widget_assets/acme/fonts/demi.woff2`) absolute, so the player loads and
 * caches them from the Castmill server instead of the player's own origin.
 * They resolve against the server's origin, not a path in `baseUrl`.
 */
export function resolveWidgetFontUrls(
  widget: JsonWidget,
  baseUrl: string
): void {
  const origin = /^[a-z][a-z\d+.-]*:\/\/[^/?#]+/i.exec(baseUrl)?.[0];
  if (!origin) return;
  (widget.fonts || []).forEach((font) => {
    const url = font?.url;
    if (typeof url === 'string' && /^\/(?!\/)/.test(url.trim())) {
      font.url = `${origin}${url.trim()}`;
    }
  });
}

/**
 * Returns the fixed media URLs of a widget: its fonts and the literal URLs of
 * the image, video and image carousel components in its template (e.g. a logo
 * bundled as a widget asset). Bound URLs depend on data and are cached when rendered.
 *
 * Template components only cache their media once they are shown, so without
 * this a player that goes offline before showing new widget content cannot
 * show it after a restart.
 */
export function getWidgetTemplateMedias(widget: JsonWidget): string[] {
  const urls: string[] = [];
  const add = (url: string) => {
    const trimmed = url.trim();
    if (urls.indexOf(trimmed) === -1) urls.push(trimmed);
  };

  (widget.fonts || []).forEach((font) => {
    if (isRemoteUrl(font?.url)) add(font.url);
  });

  const visit = (node: unknown) => {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const component = node as Record<string, unknown>;
    const opts = component.opts as Record<string, unknown> | undefined;
    if (
      typeof component.type === 'string' &&
      opts &&
      typeof opts === 'object'
    ) {
      if (MEDIA_COMPONENTS.indexOf(component.type) !== -1) {
        URL_OPTIONS.forEach((key) => {
          const value = opts[key];
          if (isRemoteUrl(value)) add(value);
        });
      } else if (
        component.type === CAROUSEL_COMPONENT &&
        Array.isArray(opts.images)
      ) {
        opts.images.forEach((image) => {
          if (isRemoteUrl(image)) add(image);
        });
      }
    }
    Object.keys(component).forEach((key) => visit(component[key]));
  };
  visit(widget.template);

  return urls;
}

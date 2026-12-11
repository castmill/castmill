import { resolveServerUrl, type JsonWidget } from '@castmill/player';

const MEDIA_COMPONENTS = ['image', 'video'];
const URL_OPTIONS = ['url', 'src', 'fallbackUrl', 'fallback'];
const CAROUSEL_COMPONENT = 'image-carousel';

const isRemoteUrl = (value: unknown): value is string =>
  typeof value === 'string' && /^https?:\/\//i.test(value.trim());

/**
 * Returns the fixed media URLs of a widget: its fonts and the literal URLs of
 * the image, video and image carousel components in its template (e.g. a logo
 * bundled as a widget asset). Bound URLs depend on data and are cached when rendered.
 * Root-relative font URLs are resolved against `baseUrl` (the Castmill
 * server), like the player does when it loads them, so they hit this cache.
 *
 * Template components only cache their media once they are shown, so without
 * this a player that goes offline before showing new widget content cannot
 * show it after a restart.
 */
export function getWidgetTemplateMedias(
  widget: JsonWidget,
  baseUrl?: string
): string[] {
  const urls: string[] = [];
  const add = (url: string) => {
    const trimmed = url.trim();
    if (urls.indexOf(trimmed) === -1) urls.push(trimmed);
  };

  (widget.fonts || []).forEach((font) => {
    const url = font && resolveServerUrl(font.url, baseUrl);
    if (isRemoteUrl(url)) add(url);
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

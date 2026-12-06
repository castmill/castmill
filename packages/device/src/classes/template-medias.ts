import type { JsonWidget } from '@castmill/player';

const MEDIA_COMPONENTS = ['image', 'video'];
const URL_OPTIONS = ['url', 'src', 'fallbackUrl', 'fallback'];

const isRemoteUrl = (value: unknown): value is string =>
  typeof value === 'string' && /^https?:\/\//i.test(value.trim());

/**
 * Returns the fixed media URLs of a widget: its fonts and the literal URLs of
 * the image and video components in its template (e.g. a logo bundled as a
 * widget asset). Bound URLs depend on data and are cached when rendered.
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
      MEDIA_COMPONENTS.indexOf(component.type) !== -1 &&
      opts &&
      typeof opts === 'object'
    ) {
      URL_OPTIONS.forEach((key) => {
        const value = opts[key];
        if (isRemoteUrl(value)) add(value);
      });
    }
    Object.keys(component).forEach((key) => visit(component[key]));
  };
  visit(widget.template);

  return urls;
}

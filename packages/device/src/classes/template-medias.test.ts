import { describe, expect, it } from 'vitest';
import {
  getWidgetTemplateMedias,
  resolveWidgetFontUrls,
} from './template-medias';

describe('getWidgetTemplateMedias', () => {
  it('returns fonts and literal image/video URLs of nested template components', () => {
    const logo = 'http://server/medias/widget-assets/acme/5764f2ea/logo.png';
    const medias = getWidgetTemplateMedias({
      name: 'listing',
      fonts: [
        { name: 'Demi', url: 'http://server/fonts/demi.otf' },
        { name: 'Inline', url: 'data:font/otf;base64,AAAA' },
      ],
      template: {
        type: 'paginated-list',
        name: 'pages',
        opts: { items: { key: 'data.listings' } },
        components: [
          {
            type: 'group',
            components: [
              { type: 'image', name: 'logo', opts: { url: ` ${logo} ` } },
              { type: 'image', name: 'again', opts: { url: logo } },
              {
                type: 'image',
                name: 'photo',
                opts: {
                  url: { key: '$.photo' },
                  fallbackUrl: 'https://cdn/fallback.jpg',
                },
              },
              {
                type: 'video',
                name: 'clip',
                opts: { url: 'https://cdn/clip.mp4' },
              },
              { type: 'web', name: 'site', opts: { url: 'https://example' } },
              { type: 'text', name: 'link', opts: { text: 'https://x/y' } },
              { type: 'image', name: 'local', opts: { url: '/relative.png' } },
            ],
          },
        ],
      } as any,
    });

    expect(medias).toEqual([
      'http://server/fonts/demi.otf',
      logo,
      'https://cdn/fallback.jpg',
      'https://cdn/clip.mp4',
    ]);
  });

  it('returns the literal URLs of image carousels', () => {
    const medias = getWidgetTemplateMedias({
      name: 'gallery',
      template: {
        type: 'group',
        components: [
          {
            type: 'image-carousel',
            name: 'photos',
            opts: {
              images: ['https://cdn/a.jpg', '/local.jpg', 'https://cdn/b.jpg'],
            },
          },
          {
            type: 'image-carousel',
            name: 'bound',
            opts: { images: { key: 'data.photos' } },
          },
        ],
      } as any,
    });

    expect(medias).toEqual(['https://cdn/a.jpg', 'https://cdn/b.jpg']);
  });
});

describe('resolveWidgetFontUrls', () => {
  it('resolves server-relative font URLs against the server', () => {
    const widget = {
      name: 'w',
      template: {},
      fonts: [
        { name: 'A', url: '/widget_assets/acme/a.woff2' },
        { name: 'B', url: 'https://cdn.test/b.woff2' },
        { name: 'C', url: '//cdn.test/c.woff2' },
        { name: 'D', url: 'data:font/otf;base64,AAAA' },
      ],
    } as any;
    resolveWidgetFontUrls(widget, 'https://server.test/');
    expect(widget.fonts.map((font: { url: string }) => font.url)).toEqual([
      'https://server.test/widget_assets/acme/a.woff2',
      'https://cdn.test/b.woff2',
      '//cdn.test/c.woff2',
      'data:font/otf;base64,AAAA',
    ]);
    expect(getWidgetTemplateMedias(widget)).toContain(
      'https://server.test/widget_assets/acme/a.woff2'
    );
  });

  it('resolves against the origin of a server URL with a path', () => {
    const widget = {
      name: 'w',
      template: {},
      fonts: [{ name: 'A', url: '/widget_assets/acme/a.woff2' }],
    } as any;
    resolveWidgetFontUrls(widget, 'https://host.test:8443/castmill');
    expect(widget.fonts[0].url).toBe(
      'https://host.test:8443/widget_assets/acme/a.woff2'
    );
  });
});

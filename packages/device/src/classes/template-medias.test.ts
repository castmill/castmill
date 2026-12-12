import { describe, expect, it } from 'vitest';
import { getWidgetTemplateMedias } from './template-medias';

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

  it('resolves root-relative fonts against the server, like the player', () => {
    const widget = {
      name: 'weather',
      template: {},
      fonts: [{ name: 'Numerals', url: '/widgets/weather/fonts/n.woff2' }],
    };
    expect(getWidgetTemplateMedias(widget, 'https://server.test/api')).toEqual([
      'https://server.test/widgets/weather/fonts/n.woff2',
    ]);
    expect(getWidgetTemplateMedias(widget)).toEqual([]);
  });
});

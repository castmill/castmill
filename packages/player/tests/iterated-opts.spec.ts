import { expect } from 'chai';
import { describe, it } from 'mocha';

import {
  ImageCarouselComponent,
  LayoutComponent,
  PaginatedListComponent,
  ScrollerComponent,
  VideoComponent,
  resolveArrayOption,
} from '../dist/index.js';

// Options the player iterates must render as empty, not throw, when a
// binding resolves to something other than an array (the template linter
// only checks literals; a binding's value is known on the player).
describe('iterated options', () => {
  const config = {
    options: {},
    data: { object: { length: 1 }, text: 'x', rows: [{ a: 1 }] },
  } as any;
  const bound = (key: string) => ({ key: `data.${key}` });

  it('resolveArrayOption keeps arrays and treats anything else as empty', () => {
    expect(resolveArrayOption(bound('rows'), config, {}, {})).to.deep.equal([
      { a: 1 },
    ]);
    for (const option of [
      bound('object'),
      bound('text'),
      bound('missing'),
      { length: 1 },
      null,
      undefined,
    ]) {
      expect(resolveArrayOption(option, config, {}, {})).to.deep.equal([]);
    }
  });

  for (const key of ['object', 'text']) {
    it(`renders a binding to a non-array (${key}) as no items`, () => {
      const opts = { items: bound(key) };
      expect(
        PaginatedListComponent.resolveOptions(opts, config, {}, {} as any).items
      ).to.deep.equal([]);
      expect(
        ScrollerComponent.resolveOptions(opts, config, {}, {} as any).items
      ).to.deep.equal([]);
      expect(
        ImageCarouselComponent.resolveOptions(
          { images: bound(key) },
          config,
          {},
          {} as any
        ).images
      ).to.deep.equal([]);
      expect(
        LayoutComponent.resolveOptions(
          { containers: bound(key) },
          config,
          {},
          {} as any
        ).containers
      ).to.deep.equal([]);
    });
  }

  it('skips layout containers that are not objects', () => {
    const entries = [null, 'x', 1, [], { style: { top: 0 } }];
    const local = { ...config, data: { ...config.data, entries } };
    for (const containers of [entries, { key: 'data.entries' }]) {
      expect(
        LayoutComponent.resolveOptions({ containers }, local, {}, {} as any)
          .containers
      ).to.deep.equal([{ playlist: undefined, style: { top: 0 } }]);
    }
  });

  it('skips carousel images that are not strings', () => {
    const images = [42, null, {}, [], 'https://example.com/a.png'];
    const local = { ...config, data: { ...config.data, images } };
    for (const option of [images, { key: 'data.images' }]) {
      expect(
        ImageCarouselComponent.resolveOptions(
          { images: option },
          local,
          {},
          {} as any
        ).images
      ).to.deep.equal(['https://example.com/a.png']);
    }
  });

  it('skips layout zones that are not objects with a rect', () => {
    const rect = { x: 0, y: 0, width: 100, height: 100 };
    const zones = [null, 'x', 1, [], { id: 'norect' }, { id: 'z1', rect }];
    const style = {
      position: 'absolute',
      width: '100%',
      height: '100%',
      top: '0%',
      left: '0%',
      'z-index': undefined,
    };
    expect(
      LayoutComponent.resolveOptions(
        { zones, aspectRatio: '16:9' },
        config,
        {},
        {} as any
      ).containers
    ).to.deep.equal([{ playlist: null, style }]);
    const layoutRef = { zones: { zones }, zonePlaylistMap: {} };
    expect(
      LayoutComponent.resolveOptions({ layoutRef }, config, {}, {} as any)
        .containers
    ).to.deep.equal([{ playlist: null, style }]);
  });

  it('renders bound layout zones like literal ones', () => {
    const rect = { x: 0, y: 0, width: 50, height: 100 };
    const zones = [null, { id: 'norect' }, { id: 'z1', rect }];
    const local = { ...config, data: { ...config.data, zones } };
    const resolve = (opts: any) =>
      LayoutComponent.resolveOptions(opts, local, {}, {} as any).containers;
    expect(resolve({ zones: { key: 'data.zones' } })).to.deep.equal(
      resolve({ zones })
    );
    expect(resolve({ zones: { key: 'data.zones' } })).to.have.length(1);
    expect(resolve({ zones: { key: 'data.object' } })).to.deep.equal([]);
  });

  it('applies only the sides a container rect sets over its style', () => {
    const containers = [
      {
        style: { width: '50%', top: '0%', color: 'red' },
        rect: { left: '50%' },
      },
      { style: { width: '50%' }, rect: 'x' },
      { style: 'display: grid', rect: { height: { key: 'data.text' } } },
    ];
    expect(
      LayoutComponent.resolveOptions({ containers }, config, {}, {} as any)
        .containers
    ).to.deep.equal([
      {
        playlist: undefined,
        style: {
          width: '50%',
          top: '0%',
          color: 'red',
          position: 'absolute',
          left: '50%',
        },
      },
      { playlist: undefined, style: { width: '50%' } },
      { playlist: undefined, style: { position: 'absolute', height: 'x' } },
    ]);
  });

  it('resolves bindings in layout container styles', () => {
    const containers = [{ style: { color: { key: 'data.text' } } }];
    expect(
      LayoutComponent.resolveOptions({ containers }, config, {}, {} as any)
        .containers
    ).to.deep.equal([{ playlist: undefined, style: { color: 'x' } }]);
  });

  it('treats a video URL that is not text as no video', () => {
    for (const url of [42, { length: 1 }, bound('object'), bound('rows')]) {
      expect(
        VideoComponent.resolveOptions({ url }, config, {}, {} as any).url
      ).to.equal('');
    }
    expect(
      VideoComponent.resolveOptions(
        { url: bound('text') },
        config,
        {},
        {} as any
      ).url
    ).to.equal('x');
  });

  it('builds a layout whose literal containers are not an array', () => {
    const layout = LayoutComponent.fromJSON(
      { name: 'layout', opts: { containers: {} } as any, style: {} },
      {} as any,
      { target: 'poster' } as any
    );
    expect((layout as any).playlists).to.deep.equal([]);
  });
});

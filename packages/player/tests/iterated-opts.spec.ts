import { expect } from 'chai';
import { describe, it } from 'mocha';

import {
  ImageCarouselComponent,
  LayoutComponent,
  PaginatedListComponent,
  ScrollerComponent,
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

  it('builds a layout whose literal containers are not an array', () => {
    const layout = LayoutComponent.fromJSON(
      { name: 'layout', opts: { containers: {} } as any, style: {} },
      {} as any,
      { target: 'poster' } as any
    );
    expect((layout as any).playlists).to.deep.equal([]);
  });
});

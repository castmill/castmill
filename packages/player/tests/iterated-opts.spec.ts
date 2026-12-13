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

  it('builds a layout whose literal containers are not an array', () => {
    const layout = LayoutComponent.fromJSON(
      { name: 'layout', opts: { containers: {} } as any, style: {} },
      {} as any,
      { target: 'poster' } as any
    );
    expect((layout as any).playlists).to.deep.equal([]);
  });
});

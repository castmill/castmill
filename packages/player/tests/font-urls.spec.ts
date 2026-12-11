import { expect } from 'chai';
import { describe, it } from 'mocha';

import { resolvePlaylistFontUrls, resolveWidgetFontUrls } from '../src/utils';

const widget = (urls: string[]) =>
  ({
    name: 'w',
    template: {},
    fonts: urls.map((url, i) => ({ name: `F${i}`, url })),
  }) as any;

describe('resolveWidgetFontUrls', () => {
  it('resolves only root-relative URLs, against the server origin', () => {
    const input = widget([
      '/widget_assets/acme/a.woff2',
      'https://cdn.test/b.woff2',
      '//cdn.test/c.woff2',
      'data:font/otf;base64,AAAA',
    ]);
    const output = resolveWidgetFontUrls(
      input,
      'https://host.test:8443/castmill'
    );
    expect(output.fonts!.map((font) => font.url)).to.deep.equal([
      'https://host.test:8443/widget_assets/acme/a.woff2',
      'https://cdn.test/b.woff2',
      '//cdn.test/c.woff2',
      'data:font/otf;base64,AAAA',
    ]);
    // The input is never changed.
    expect(input.fonts[0].url).to.equal('/widget_assets/acme/a.woff2');
  });

  it('returns the widget itself when nothing changes', () => {
    const remote = widget(['https://cdn.test/b.woff2']);
    expect(resolveWidgetFontUrls(remote, 'https://server.test')).to.equal(
      remote
    );
    const local = widget(['/a.woff2']);
    expect(resolveWidgetFontUrls(local, undefined)).to.equal(local);
    expect(resolveWidgetFontUrls(local, 'not a url')).to.equal(local);
  });
});

describe('resolvePlaylistFontUrls', () => {
  it('resolves the widget of every item without changing the input', () => {
    const playlist = {
      id: 1,
      name: 'p',
      items: [{ id: 1, widget: widget(['/a.woff2']) }, { id: 2 }],
    } as any;
    const output = resolvePlaylistFontUrls(playlist, 'http://localhost:4000');
    expect(output.items[0].widget.fonts![0].url).to.equal(
      'http://localhost:4000/a.woff2'
    );
    expect(output.items[1]).to.equal(playlist.items[1]);
    expect(playlist.items[0].widget.fonts[0].url).to.equal('/a.woff2');
  });

  it('returns the playlist itself when nothing changes, even without items', () => {
    const empty = { id: 1, name: 'Empty' } as any;
    expect(resolvePlaylistFontUrls(empty, 'http://localhost:4000')).to.equal(
      empty
    );
    const remote = {
      id: 1,
      name: 'p',
      items: [{ id: 1, widget: widget(['https://cdn.test/b.woff2']) }],
    } as any;
    expect(resolvePlaylistFontUrls(remote, 'http://localhost:4000')).to.equal(
      remote
    );
  });
});

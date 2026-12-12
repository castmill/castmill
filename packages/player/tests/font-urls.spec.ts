import { expect } from 'chai';
import { describe, it } from 'mocha';

import { resolveServerUrl } from '../src/utils';

describe('resolveServerUrl', () => {
  it('resolves root-relative URLs against the server origin', () => {
    expect(
      resolveServerUrl(
        ' /widget_assets/acme/a.woff2',
        'https://host.test:8443/castmill'
      )
    ).to.equal('https://host.test:8443/widget_assets/acme/a.woff2');
  });

  it('leaves absolute, protocol-relative and data URLs as they are', () => {
    [
      'https://cdn.test/b.woff2',
      '//cdn.test/c.woff2',
      'data:font/otf;base64,AAAA',
      'fonts/relative.woff2',
    ].forEach((url) =>
      expect(resolveServerUrl(url, 'https://server.test')).to.equal(url)
    );
  });

  it('leaves URLs as they are without a valid server URL', () => {
    expect(resolveServerUrl('/a.woff2', undefined)).to.equal('/a.woff2');
    expect(resolveServerUrl('/a.woff2', '')).to.equal('/a.woff2');
    expect(resolveServerUrl('/a.woff2', 'not a url')).to.equal('/a.woff2');
  });
});

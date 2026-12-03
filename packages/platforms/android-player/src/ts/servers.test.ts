import { describe, expect, it } from 'vitest';
import { getServers } from './servers';

describe('getServers', () => {
  it('offers production (default), development and local servers', () => {
    expect(getServers('http://10.0.0.2:4000')).toEqual([
      { name: 'Production', url: 'https://castmill.net', default: true },
      { name: 'Development', url: 'https://castmill.dev' },
      { name: 'Local', url: 'http://10.0.0.2:4000' },
    ]);
  });

  it('uses the shared local development server by default', () => {
    expect(getServers()[2].url).toBe(
      import.meta.env.VITE_LOCAL_BASE_URL || 'http://192.168.68.57:4000'
    );
  });
});

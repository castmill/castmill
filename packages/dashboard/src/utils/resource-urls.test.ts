import { describe, expect, it } from 'vitest';
import { playlistUrl } from './resource-urls';

describe('playlistUrl', () => {
  it('builds the org-scoped deep link to a playlist', () => {
    expect(playlistUrl('org-1', 42)).toBe(
      '/org/org-1/content/playlists?itemId=42'
    );
  });
});

/**
 * Dashboard path that opens a playlist's details drawer on the playlists
 * page (the addon reads `itemId` from the URL).
 */
export const playlistUrl = (orgId: string, playlistId: number | string) =>
  `/org/${orgId}/content/playlists?itemId=${encodeURIComponent(String(playlistId))}`;

/**
 * The tag picker of the playlists page: what it shows when the organization's
 * tags or tag groups can't be loaded.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@solidjs/testing-library';
import PlaylistsPage from './index';
import { PlaylistsService } from '../services/playlists.service';

vi.mock('../services/playlists.service', () => ({
  PlaylistsService: {
    fetchPlaylists: vi.fn(),
    updatePlaylist: vi.fn(),
    addPlaylist: vi.fn(),
    removePlaylist: vi.fn(),
  },
}));
vi.mock('./playlist-view', () => ({ PlaylistView: () => <div /> }));
vi.mock('./playlist-add-form', () => ({ PlaylistAddForm: () => <div /> }));

const store = {
  env: { baseUrl: 'http://test.com' },
  organizations: { selectedId: 'org-123', selectedName: 'Test Org' },
  permissions: {
    role: 'admin',
    matrix: { playlists: ['create', 'read', 'update', 'delete'] },
  },
  i18n: { t: (key: string) => key },
};

const playlist = {
  id: 1,
  name: 'Lunch menu',
  status: 'live',
  settings: {},
  items: [],
  organization_id: 'org-123',
  inserted_at: '2024-01-01T00:00:00Z',
  updated_at: '2024-01-01T00:00:00Z',
};

const ok = (data: unknown) =>
  Promise.resolve({ ok: true, status: 200, json: async () => ({ data }) });
const forbidden = () =>
  Promise.resolve({
    ok: false,
    status: 403,
    statusText: 'Forbidden',
    json: async () => ({ message: 'You do not have access to this resource.' }),
  });

/** Renders the page with the given answers and opens the first tag picker. */
async function openTagPicker(answers: { tags: any; groups: any }) {
  vi.mocked(PlaylistsService.fetchPlaylists).mockResolvedValue({
    data: [playlist],
    count: 1,
  } as any);
  vi.stubGlobal(
    'fetch',
    vi.fn((input: any) => {
      const url = String(input);
      if (url.includes('/tag-groups')) return answers.groups();
      if (/\/org-123\/tags(\?|$)/.test(url)) return answers.tags();
      return ok([]);
    })
  );
  render(() => <PlaylistsPage store={store} params={[{}, vi.fn()]} />);
  fireEvent.click(
    await screen.findByRole('button', { name: 'tags.manageTags' })
  );
}

const lobby = { id: 1, name: 'Lobby', color: '#3B82F6', position: 0 };

describe('PlaylistsPage tag picker', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.spyOn(console, 'error').mockRestore();
  });

  it('lists the tags of the organization, grouped or not', async () => {
    await openTagPicker({
      tags: () =>
        ok([
          { ...lobby, tag_group_id: 7 },
          { ...lobby, id: 2, name: 'Loose' },
        ]),
      groups: () => ok([{ id: 7, name: 'Location', position: 0 }]),
    });

    expect(await screen.findByText('Lobby')).toBeInTheDocument();
    expect(screen.getByText('Loose')).toBeInTheDocument();
    expect(screen.queryByText('tags.errors.loadFailed')).toBeNull();
  });

  it('still lists the tags when the tag groups fail to load', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await openTagPicker({
      tags: () => ok([{ ...lobby, tag_group_id: 7 }]),
      groups: forbidden,
    });

    expect(await screen.findByText('Lobby')).toBeInTheDocument();
    expect(screen.getByText('tags.errors.loadFailed')).toBeInTheDocument();
  });

  it('says so when the tags fail to load, instead of only looking empty', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await openTagPicker({ tags: forbidden, groups: forbidden });

    expect(
      await screen.findByText('tags.errors.loadFailed')
    ).toBeInTheDocument();
    expect(screen.getByText('tags.noTagsAvailable')).toBeInTheDocument();
  });
});

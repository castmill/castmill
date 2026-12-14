import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@solidjs/testing-library';
import { createSignal } from 'solid-js';
import { I18nProvider } from '../../i18n';
import type { JsonChannel } from '../../services/channels.service';

const fetchPlaylist = vi.fn(async (id: number) => ({
  data: { id, name: `Playlist ${id}` },
}));
const updateChannel = vi.fn(async () => undefined);

vi.mock('../../services/channels.service', () => ({
  ChannelsService: class {
    fetchPlaylist = fetchPlaylist;
    fetchPlaylists = vi.fn();
    updateChannel = updateChannel;
  },
}));

vi.mock('@castmill/ui-common', () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn() }),
  ComboBox: (props: {
    value?: { name: string };
    onSelect: (playlist: { id: number; name: string }) => void;
    onClear: () => void;
  }) => (
    <div>
      <span data-testid="value">{props.value?.name ?? 'none'}</span>
      <button onClick={() => props.onSelect({ id: 2, name: 'Playlist 2' })}>
        select
      </button>
      <button onClick={() => props.onClear()}>clear</button>
    </div>
  ),
}));

vi.mock('@solidjs/router', () => ({
  A: (props: Record<string, unknown>) => <a {...props} />,
}));
vi.mock('../../store', () => ({
  store: { organizations: { selectedId: 'org-1' } },
}));

import { DefaultPlaylistComboBox } from './default-playlist-combobox';

describe('DefaultPlaylistComboBox', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  const setup = async () => {
    const [channel, setChannel] = createSignal({
      id: 3,
      name: 'Main',
      default_playlist_id: 1,
    } as JsonChannel);

    render(() => (
      <I18nProvider>
        <DefaultPlaylistComboBox channel={channel()} />
      </I18nProvider>
    ));

    await waitFor(() =>
      expect(screen.getByTestId('value')).toHaveTextContent('Playlist 1')
    );

    // What the page does after a rename: a new channel object whose default
    // playlist is still the one it was opened with.
    const rename = () => setChannel({ ...channel(), name: 'Renamed' });

    return { rename, setChannel, channel };
  };

  it('keeps a playlist selected here when the channel is renamed', async () => {
    const { rename } = await setup();

    fireEvent.click(screen.getByText('select'));
    await waitFor(() =>
      expect(screen.getByTestId('value')).toHaveTextContent('Playlist 2')
    );

    rename();
    await Promise.resolve();

    expect(screen.getByTestId('value')).toHaveTextContent('Playlist 2');
    expect(fetchPlaylist).toHaveBeenCalledTimes(1);
  });

  it('keeps the picker cleared when the channel is renamed', async () => {
    const { rename } = await setup();

    fireEvent.click(screen.getByText('clear'));
    await waitFor(() =>
      expect(screen.getByTestId('value')).toHaveTextContent('none')
    );

    rename();
    await Promise.resolve();

    expect(screen.getByTestId('value')).toHaveTextContent('none');
    expect(fetchPlaylist).toHaveBeenCalledTimes(1);
  });

  it('loads the playlist of another channel, or a new default', async () => {
    const { setChannel, channel } = await setup();

    setChannel({ ...channel(), default_playlist_id: 5 });
    await waitFor(() =>
      expect(screen.getByTestId('value')).toHaveTextContent('Playlist 5')
    );

    setChannel({ ...channel(), id: 4 });
    await waitFor(() => expect(fetchPlaylist).toHaveBeenCalledTimes(3));
  });

  const openLink = () => screen.queryByRole('link', { name: /^Open playlist/ });

  it('links to the default playlist in the current organization', async () => {
    await setup();

    const link = openLink()!;
    expect(link).toHaveAccessibleName('Open playlist "Playlist 1"');
    expect(link).toHaveTextContent('Open playlist');
    expect(link).toHaveAttribute(
      'href',
      '/org/org-1/content/playlists?itemId=1'
    );
  });

  it('follows the selected default playlist and hides when cleared', async () => {
    await setup();

    fireEvent.click(screen.getByText('select'));
    await waitFor(() =>
      expect(openLink()).toHaveAttribute(
        'href',
        '/org/org-1/content/playlists?itemId=2'
      )
    );
    expect(updateChannel).toHaveBeenCalledWith({
      id: 3,
      default_playlist_id: 2,
    });

    fireEvent.click(screen.getByText('clear'));
    await waitFor(() => expect(openLink()).toBeNull());
  });
});

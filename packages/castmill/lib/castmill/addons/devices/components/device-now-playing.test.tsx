import { fireEvent, render, screen, waitFor } from '@solidjs/testing-library';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceNowPlaying } from './device-now-playing';
import { Device } from '../interfaces/device.interface';
import { DevicesService } from '../services/devices.service';

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));

vi.mock('@castmill/ui-common', async (importOriginal) => {
  const { createEffect, createSignal } = await import('solid-js');
  return {
    ...(await importOriginal<typeof import('@castmill/ui-common')>()),
    ComboBox: (props: any) => {
      const [selectedItem, setSelectedItem] = createSignal(props.value);
      createEffect(() => setSelectedItem(props.value));
      return (
        <button
          data-value={selectedItem()?.name ?? ''}
          onClick={() => {
            const item = { id: 7, name: 'Lunch menu' };
            setSelectedItem(item);
            props.onSelect(item);
          }}
        >
          {props.label}
        </button>
      );
    },
    useToast: () => toast,
  };
});

vi.mock('../services/devices.service', () => ({
  DevicesService: {
    fetchChannelByDeviceId: vi.fn(),
    fetchPlaylists: vi.fn(),
    setChannelDefaultPlaylist: vi.fn().mockResolvedValue(undefined),
  },
}));

const device = { id: 'device-1', name: 'Lobby TV' } as Device;

const channel = (attrs: Record<string, unknown> = {}) => ({
  id: 42,
  name: 'Lobby TV Default',
  timezone: 'UTC',
  default_playlist_id: 3,
  default_playlist_name: 'Morning',
  current_playlist_id: 3,
  current_playlist_name: 'Morning',
  scheduled: false,
  device_count: 1,
  entries: [],
  ...attrs,
});

const t = (key: string, params?: Record<string, any>) =>
  params ? `${key}:${Object.values(params).join(',')}` : (key as string);

const renderCard = (
  channels: unknown[],
  { canUpdate = true, navigate = vi.fn() } = {}
) => {
  vi.mocked(DevicesService.fetchChannelByDeviceId).mockResolvedValue({
    data: channels,
  } as any);
  const permissions = {
    matrix: { channels: canUpdate ? ['list', 'update'] : ['list'] },
  };
  return render(() => (
    <DeviceNowPlaying
      baseUrl="/api"
      organizationId="organization-1"
      device={device}
      store={{ router: { navigate }, permissions } as any}
      t={t}
    />
  ));
};

describe('Device now playing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shows the default playlist of its own channel and changes it', async () => {
    vi.mocked(DevicesService.fetchChannelByDeviceId)
      .mockResolvedValueOnce({ data: [channel()] } as any)
      .mockResolvedValueOnce({
        data: [
          channel({
            default_playlist_id: 7,
            default_playlist_name: 'Lunch menu',
            current_playlist_id: 7,
            current_playlist_name: 'Lunch menu',
          }),
        ],
      } as any);
    render(() => (
      <DeviceNowPlaying
        baseUrl="/api"
        organizationId="organization-1"
        device={device}
        t={t}
      />
    ));

    expect(await screen.findByText('Morning')).toBeInTheDocument();
    expect(
      screen.getByText('devices.nowPlaying.default:Lobby TV Default')
    ).toBeInTheDocument();
    expect(
      screen.getByText('Morning').closest('[data-entity-card]')
    ).toHaveAttribute('aria-current', 'true');

    const picker = screen.getByRole('button', {
      name: 'devices.nowPlaying.change',
    });
    expect(picker).toHaveAttribute('data-value', 'Morning');
    fireEvent.click(picker);

    await waitFor(() =>
      expect(DevicesService.setChannelDefaultPlaylist).toHaveBeenCalledWith(
        '/api',
        'organization-1',
        42,
        7
      )
    );
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        'devices.nowPlaying.changed:Lunch menu'
      )
    );
    expect(await screen.findByText('Lunch menu')).toBeInTheDocument();
  });

  it('says when a scheduled playlist plays instead of the default', async () => {
    renderCard([
      channel({
        current_playlist_id: 9,
        current_playlist_name: 'Happy hour',
        scheduled: true,
      }),
    ]);

    expect(await screen.findByText('Happy hour')).toBeInTheDocument();
    expect(
      screen.getByText('devices.nowPlaying.scheduled:Morning')
    ).toBeInTheDocument();
    expect(
      screen.getByText('devices.nowPlaying.scheduledNote')
    ).toBeInTheDocument();
  });

  it('refreshes playback periodically and clears the poll on unmount', async () => {
    let refresh: (() => void) | undefined;
    const realSetInterval = window.setInterval.bind(window);
    const realClearInterval = window.clearInterval.bind(window);
    // Only the 60-second poll is captured; waitFor's own timers keep working.
    const setInterval = vi.spyOn(window, 'setInterval').mockImplementation(((
      handler: TimerHandler,
      delay?: number
    ) => {
      if (delay !== 60_000) return realSetInterval(handler, delay);
      refresh = () => {
        if (typeof handler === 'function') handler();
      };
      return 123;
    }) as typeof window.setInterval);
    const clearInterval = vi
      .spyOn(window, 'clearInterval')
      .mockImplementation((id?: number) => {
        if (id !== 123) realClearInterval(id);
      });
    vi.mocked(DevicesService.fetchChannelByDeviceId)
      .mockResolvedValueOnce({ data: [channel()] } as any)
      .mockResolvedValueOnce({
        data: [
          channel({
            current_playlist_id: 9,
            current_playlist_name: 'Happy hour',
            scheduled: true,
          }),
        ],
      } as any);

    const { unmount } = render(() => (
      <DeviceNowPlaying
        baseUrl="/api"
        organizationId="organization-1"
        device={device}
        t={t}
      />
    ));

    expect(await screen.findByText('Morning')).toBeInTheDocument();
    refresh?.();
    expect(await screen.findByText('Happy hour')).toBeInTheDocument();

    // No refresh while the tab is hidden.
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    refresh?.();
    expect(DevicesService.fetchChannelByDeviceId).toHaveBeenCalledTimes(2);
    hidden.mockRestore();

    unmount();
    expect(setInterval).toHaveBeenCalledWith(expect.any(Function), 60_000);
    expect(clearInterval).toHaveBeenCalledWith(123);
  });

  it('only links to a channel that other screens share', async () => {
    const navigate = vi.fn();
    renderCard([channel({ device_count: 3 })], { navigate });

    expect(
      await screen.findByText('devices.nowPlaying.shared:2')
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'devices.nowPlaying.change' })
    ).toBeNull();
    fireEvent.click(
      screen.getByRole('button', { name: 'devices.nowPlaying.openChannel' })
    );
    expect(navigate).toHaveBeenCalledWith(
      '/org/organization-1/channels?itemId=42'
    );
  });

  it('is read-only without permission to update channels', async () => {
    renderCard([channel()], { canUpdate: false });

    expect(await screen.findByText('Morning')).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'devices.nowPlaying.change' })
    ).toBeNull();
  });

  it('lists what each channel plays when there are several', async () => {
    const navigate = vi.fn();
    renderCard(
      [
        channel(),
        channel({
          id: 43,
          name: 'Menu',
          current_playlist_name: 'Lunch menu',
          default_playlist_name: 'Lunch menu',
        }),
      ],
      { navigate }
    );

    expect(
      await screen.findByText('devices.nowPlaying.multiple:2')
    ).toBeInTheDocument();
    expect(screen.getByText('Morning')).toBeInTheDocument();
    expect(screen.getByText('Lunch menu')).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'devices.nowPlaying.change' })
    ).toBeNull();
    // Each card opens its channel.
    fireEvent.click(screen.getByRole('button', { name: 'Lunch menu' }));
    expect(navigate).toHaveBeenCalledWith(
      '/org/organization-1/channels?itemId=43'
    );
  });

  it('shows when nothing plays and when there is no channel', async () => {
    const { unmount } = renderCard([
      channel({
        default_playlist_id: null,
        default_playlist_name: null,
        current_playlist_id: null,
        current_playlist_name: null,
      }),
    ]);
    expect(
      await screen.findByText('devices.nowPlaying.nothing')
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'devices.nowPlaying.change' })
    ).toHaveAttribute('data-value', '');
    unmount();

    renderCard([]);
    expect(
      await screen.findByText('devices.nowPlaying.noChannels')
    ).toBeInTheDocument();
  });

  it('reports a failed change', async () => {
    vi.mocked(DevicesService.fetchChannelByDeviceId)
      .mockResolvedValueOnce({ data: [channel()] } as any)
      .mockResolvedValueOnce({ data: [channel()] } as any);
    vi.mocked(DevicesService.setChannelDefaultPlaylist).mockRejectedValueOnce(
      new Error('boom')
    );
    renderCard([channel()]);
    const picker = await screen.findByRole('button', {
      name: 'devices.nowPlaying.change',
    });
    fireEvent.click(picker);
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'devices.nowPlaying.changeError:Error: boom'
      )
    );
    await waitFor(() =>
      expect(picker).toHaveAttribute('data-value', 'Morning')
    );
  });
});

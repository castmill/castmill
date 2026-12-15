import {
  Component,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
} from 'solid-js';
import {
  Button,
  ComboBox,
  EntityCardIcon,
  EntityListCard,
  Notice,
  SectionCard,
  useToast,
} from '@castmill/ui-common';
import {
  BsBoxArrowUpRight,
  BsCollectionPlay,
  BsPlayCircle,
} from 'solid-icons/bs';

import { Device } from '../interfaces/device.interface';
import {
  DevicesService,
  JsonChannel,
  JsonPlaylistSummary,
} from '../services/devices.service';
import { AddonStore } from '../../common/interfaces/addon-store';
import './device-now-playing.scss';

/**
 * What a device plays now, and a quick way to change it. A device registered
 * from the dashboard gets its own channel whose default playlist it plays
 * when nothing is scheduled, so changing that default changes the screen
 * without opening the channel. That is only offered when the device has a
 * single channel used by no other device: changing a shared channel would
 * change other screens too.
 */
export const DeviceNowPlaying: Component<{
  baseUrl: string;
  organizationId: string;
  device: Device;
  store?: AddonStore;
  t?: (key: string, params?: Record<string, any>) => string;
}> = (props) => {
  const t = props.t || ((key: string) => key);
  const toast = useToast();

  const [channels, setChannels] = createSignal<JsonChannel[]>([]);
  const [loading, setLoading] = createSignal(true);

  const canUpdateChannels = () =>
    !props.store?.permissions ||
    !!props.store.permissions.matrix.channels?.includes('update');

  const load = async (silent = false) => {
    try {
      const result = await DevicesService.fetchChannelByDeviceId(
        props.baseUrl,
        props.device.id
      );
      setChannels(result.data || []);
    } catch (error) {
      if (!silent) {
        console.error('Failed to fetch device channels:', error);
        toast.error(t('devices.channelList.loadError'));
      }
    } finally {
      setLoading(false);
    }
  };

  onMount(() => {
    void load();
    // Follows schedule changes; skipped while the browser tab is hidden.
    const interval = window.setInterval(() => {
      if (!document.hidden) void load(true);
    }, 60_000);
    onCleanup(() => window.clearInterval(interval));
  });

  /** The channel when the device has exactly one. */
  const single = () => (channels().length === 1 ? channels()[0] : undefined);
  const shared = (channel: JsonChannel) => (channel.device_count ?? 1) > 1;

  const openChannel = (channel: JsonChannel) =>
    props.store?.router?.navigate(
      `/org/${props.organizationId}/channels?itemId=${channel.id}`
    );

  const change = async (
    channel: JsonChannel,
    playlist: JsonPlaylistSummary
  ) => {
    if (playlist.id === channel.default_playlist_id) return;
    try {
      await DevicesService.setChannelDefaultPlaylist(
        props.baseUrl,
        props.organizationId,
        channel.id,
        playlist.id
      );
      toast.success(t('devices.nowPlaying.changed', { name: playlist.name }));
      await load();
    } catch (error) {
      await load(true);
      toast.error(
        t('devices.nowPlaying.changeError', { error: String(error) })
      );
    }
  };

  const playing = (channel: JsonChannel) =>
    channel.current_playlist_name || t('devices.nowPlaying.nothing');

  const source = (channel: JsonChannel) =>
    channel.scheduled
      ? t('devices.nowPlaying.scheduled', {
          name: channel.default_playlist_name || t('devices.nowPlaying.none'),
        })
      : t('devices.nowPlaying.default', { channel: channel.name });

  return (
    <SectionCard
      class="device-now-playing"
      icon={BsPlayCircle}
      title={t('devices.nowPlaying.title')}
      description={t('devices.nowPlaying.description')}
    >
      <Show
        when={!loading()}
        fallback={<p class="device-empty">{t('common.loading')}</p>}
      >
        <Show
          when={channels().length > 0}
          fallback={
            <p class="device-empty">{t('devices.nowPlaying.noChannels')}</p>
          }
        >
          <Show
            when={single()}
            fallback={
              <div class="device-now-playing-body">
                <Notice tone="info">
                  {t('devices.nowPlaying.multiple', {
                    count: channels().length,
                  })}
                </Notice>
                <For each={channels()}>
                  {(channel) => (
                    <EntityListCard
                      title={playing(channel)}
                      titleText={playing(channel)}
                      subtitle={source(channel)}
                      visual={<EntityCardIcon icon={BsCollectionPlay} />}
                      onOpen={() => openChannel(channel)}
                    />
                  )}
                </For>
              </div>
            }
          >
            {(channel) => (
              <div class="device-now-playing-body">
                <EntityListCard
                  title={playing(channel())}
                  titleText={playing(channel())}
                  subtitle={source(channel())}
                  visual={<EntityCardIcon icon={BsPlayCircle} />}
                  active={!!channel().current_playlist_name}
                />

                <Show
                  when={!shared(channel())}
                  fallback={
                    <Notice tone="info">
                      <p>
                        {t('devices.nowPlaying.shared', {
                          count: (channel().device_count ?? 1) - 1,
                        })}
                      </p>
                      <div class="device-now-playing-actions">
                        <Button
                          color="secondary"
                          icon={BsBoxArrowUpRight}
                          label={t('devices.nowPlaying.openChannel')}
                          onClick={() => openChannel(channel())}
                        />
                      </div>
                    </Notice>
                  }
                >
                  <Show when={canUpdateChannels()}>
                    <Show when={channel().scheduled}>
                      <Notice tone="info">
                        {t('devices.nowPlaying.scheduledNote')}
                      </Notice>
                    </Show>
                    <ComboBox<JsonPlaylistSummary>
                      closeLabel={t('common.close')}
                      id="device-now-playing-playlist"
                      label={t('devices.nowPlaying.change')}
                      placeholder={t('devices.nowPlaying.choose')}
                      value={
                        channel().default_playlist_id
                          ? {
                              id: channel().default_playlist_id!,
                              name: channel().default_playlist_name || '',
                            }
                          : undefined
                      }
                      renderItem={(item: JsonPlaylistSummary) => (
                        <div class="device-now-playing-option">{item.name}</div>
                      )}
                      fetchItems={async (
                        page: number,
                        pageSize: number,
                        search: string
                      ) =>
                        DevicesService.fetchPlaylists(
                          props.baseUrl,
                          props.organizationId,
                          {
                            page: { num: page, size: pageSize },
                            sortOptions: {
                              key: 'name',
                              direction: 'ascending',
                            },
                            search,
                          }
                        )
                      }
                      onSelect={(playlist: JsonPlaylistSummary) =>
                        change(channel(), playlist)
                      }
                    />
                  </Show>
                </Show>
              </div>
            )}
          </Show>
        </Show>
      </Show>
    </SectionCard>
  );
};

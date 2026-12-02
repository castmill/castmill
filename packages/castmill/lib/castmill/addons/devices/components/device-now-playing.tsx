import { Component, createSignal, For, onMount, Show } from 'solid-js';
import { ComboBox, SectionCard, useToast } from '@castmill/ui-common';
import { BsBoxArrowUpRight, BsPlayCircle } from 'solid-icons/bs';

import { Device } from '../interfaces/device.interface';
import {
  DevicesService,
  JsonChannel,
  JsonPlaylistSummary,
} from '../services/devices.service';
import { AddonStore } from '../../common/interfaces/addon-store';
import { DeviceIconButton } from './device-section';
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

  const load = async () => {
    try {
      const result = await DevicesService.fetchChannelByDeviceId(
        props.baseUrl,
        props.device.id
      );
      setChannels(result.data || []);
    } catch (error) {
      console.error('Failed to fetch device channels:', error);
      toast.error(t('devices.channelList.loadError'));
    } finally {
      setLoading(false);
    }
  };

  onMount(load);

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
              <>
                <p class="device-now-playing-note">
                  {t('devices.nowPlaying.multiple', {
                    count: channels().length,
                  })}
                </p>
                <ul class="device-now-playing-list">
                  <For each={channels()}>
                    {(channel) => (
                      <li class="device-now-playing-row">
                        <div class="device-now-playing-text">
                          <span class="device-now-playing-row-name">
                            {playing(channel)}
                          </span>
                          <span class="device-now-playing-meta">
                            {source(channel)}
                          </span>
                        </div>
                        <DeviceIconButton
                          icon={BsBoxArrowUpRight}
                          label={t('devices.nowPlaying.openChannel')}
                          onClick={() => openChannel(channel)}
                        />
                      </li>
                    )}
                  </For>
                </ul>
              </>
            }
          >
            {(channel) => (
              <>
                <div
                  class="device-now-playing-current"
                  classList={{
                    'device-now-playing-current--empty':
                      !channel().current_playlist_name,
                  }}
                  data-testid="now-playing-current"
                >
                  <span class="device-now-playing-name">
                    {playing(channel())}
                  </span>
                  <span class="device-now-playing-meta">
                    {source(channel())}
                  </span>
                </div>

                <Show
                  when={!shared(channel())}
                  fallback={
                    <div class="device-now-playing-shared">
                      <p class="device-now-playing-note">
                        {t('devices.nowPlaying.shared', {
                          count: (channel().device_count ?? 1) - 1,
                        })}
                      </p>
                      <DeviceIconButton
                        icon={BsBoxArrowUpRight}
                        label={t('devices.nowPlaying.openChannel')}
                        onClick={() => openChannel(channel())}
                      />
                    </div>
                  }
                >
                  <Show when={canUpdateChannels()}>
                    <Show when={channel().scheduled}>
                      <p class="device-now-playing-note">
                        {t('devices.nowPlaying.scheduledNote')}
                      </p>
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
              </>
            )}
          </Show>
        </Show>
      </Show>
    </SectionCard>
  );
};

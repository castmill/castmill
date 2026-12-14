import { Component } from 'solid-js';
import { A } from '@solidjs/router';
import { BsCollectionPlay } from 'solid-icons/bs';

import { useI18n } from '../../i18n';
import { store } from '../../store';
import { playlistUrl } from '../../utils/resource-urls';

import styles from './open-playlist-link.module.scss';

/** Link that opens a playlist's details on the playlists page. */
export const OpenPlaylistLink: Component<{
  playlist: { id: number; name: string };
}> = (props) => {
  const { t } = useI18n();

  return (
    <A
      class={styles['open-playlist']}
      href={playlistUrl(store.organizations.selectedId!, props.playlist.id)}
      aria-label={t('channels.openPlaylistNamed', {
        name: props.playlist.name,
      })}
    >
      <BsCollectionPlay aria-hidden="true" />
      <span>{t('channels.openPlaylist')}</span>
    </A>
  );
};

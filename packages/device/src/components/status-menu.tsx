import {
  createMemo,
  createSignal,
  For,
  onCleanup,
  Show,
  type Accessor,
  type JSX,
} from 'solid-js';

import type { Device, PlaybackInfo } from '../classes/device';
import type { MenuEntry } from './basemenu.component';
import styles from './status-menu.module.css';

export type NetworkState =
  | 'connected'
  | 'connecting'
  | 'server-unreachable'
  | 'offline';

export const STATUS_COLORS = {
  connected: '#4caf50',
  connecting: '#9e9e9e',
  'server-unreachable': '#ff9800',
  offline: '#f44336',
  timerOff: '#000000',
  idle: '#9e9e9e',
} as const;

const STATUS_REFRESH_MS = 2000;

const NETWORK_TEXT: Record<NetworkState, { label: string; detail: string }> = {
  connected: {
    label: 'Connected',
    detail:
      'Connected to the Castmill server. Content and settings stay up to date.',
  },
  connecting: {
    label: 'Connecting',
    detail:
      'The player is starting or registering with the Castmill server and has not opened its server connection yet.',
  },
  'server-unreachable': {
    label: 'Server unreachable',
    detail:
      'The network is available, but the Castmill server cannot be reached. The player uses its cached content until the server is reachable again.',
  },
  offline: {
    label: 'No network',
    detail:
      'The player has no network connection. It uses its cached content until the network is restored.',
  },
};

interface TimerState {
  off: boolean;
  nextOn: string;
  nextOff: string;
}

const samePlayback = (a?: PlaybackInfo, b?: PlaybackInfo) =>
  a?.playlist === b?.playlist && a?.channel === b?.channel;

const sameTimer = (a: TimerState, b: TimerState) =>
  a.off === b.off && a.nextOn === b.nextOn && a.nextOff === b.nextOff;

export const networkState = (device: Device): NetworkState => {
  // The server connection is only noticed as lost after a heartbeat
  // timeout, so a lost network wins over a still-healthy connection.
  if (navigator.onLine === false) return 'offline';
  const status = device.getServerConnectionStatus();
  if (status === 'connected') return 'connected';
  // Before login (e.g. while registering) there is no connection to judge.
  return status === 'not-initialized' ? 'connecting' : 'server-unreachable';
};

const Section = (props: {
  title: string;
  color: string;
  label: string;
  children?: JSX.Element;
}) => (
  <div class={styles.section}>
    <span class={styles.title}>{props.title}</span>
    <span class={styles.state}>
      <span class={styles.dot} style={{ 'background-color': props.color }} />
      {props.label}
    </span>
    {props.children}
  </div>
);

const Details = (props: { rows: [string, string | undefined][] }) => {
  const rows = () => props.rows.filter(([, value]) => !!value);
  return (
    <Show when={rows().length}>
      <dl class={styles.details}>
        <For each={rows()}>
          {([label, value]) => (
            <div class={styles.row}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          )}
        </For>
      </dl>
    </Show>
  );
};

/**
 * The "Status" entry of the device menu. Its dot shows the server
 * connection (green connected, orange network without server, red no
 * network), or black while the on/off timer turns playback off. Opened, it
 * explains the connection and shows what is playing. Texts are English only.
 */
export function createStatusMenu(device: Device): {
  entry: Accessor<MenuEntry>;
  refresh: () => void;
} {
  const [network, setNetwork] = createSignal<NetworkState>(
    networkState(device)
  );
  const [playing, setPlaying] = createSignal<PlaybackInfo | undefined>(
    device.getPlaybackInfo(),
    { equals: samePlayback }
  );
  const [timer, setTimer] = createSignal<TimerState>(
    { off: false, nextOn: '', nextOff: '' },
    { equals: sameTimer }
  );
  let generation = 0;

  // Cheap, synchronous state, polled so an open menu stays current.
  const poll = () => {
    setNetwork(networkState(device));
    setPlaying(device.getPlaybackInfo());
  };

  // Timer settings may go through the platform, so they are read when the
  // menu opens.
  const refreshTimer = async () => {
    const current = ++generation;
    try {
      const off = await device.isTimerOff();
      const next = off
        ? await device.getNextOnTime()
        : await device.getNextOffTime();
      if (current !== generation) return;
      const time = next ? next.toLocaleString() : '';
      setTimer({
        off,
        nextOn: off ? time : '',
        nextOff: off ? '' : time,
      });
    } catch {
      // Keep the last known state; opening the menu again retries.
    }
  };

  const refresh = () => {
    poll();
    void refreshTimer();
  };

  const interval = setInterval(poll, STATUS_REFRESH_MS);
  window.addEventListener('online', poll);
  window.addEventListener('offline', poll);
  onCleanup(() => {
    clearInterval(interval);
    window.removeEventListener('online', poll);
    window.removeEventListener('offline', poll);
  });
  refresh();

  const badge = createMemo(() =>
    timer().off ? STATUS_COLORS.timerOff : STATUS_COLORS[network()]
  );

  const networkContent = (
    <Section
      title="Network"
      color={STATUS_COLORS[network()]}
      label={NETWORK_TEXT[network()].label}
    >
      <p class={styles.description}>{NETWORK_TEXT[network()].detail}</p>
    </Section>
  );

  const playbackContent = (
    <Show
      when={!timer().off}
      fallback={
        <Section
          title="Playback"
          color={STATUS_COLORS.timerOff}
          label="Playback turned off by timer"
        >
          <Details rows={[['Next on', timer().nextOn]]} />
        </Section>
      }
    >
      <Show
        when={playing()}
        fallback={
          <Section
            title="Playback"
            color={STATUS_COLORS.idle}
            label="Nothing to play"
          >
            <p class={styles.description}>
              No playlist is scheduled to play right now.
            </p>
            <Details rows={[['Next off', timer().nextOff]]} />
          </Section>
        }
      >
        {(info) => (
          <Section
            title="Playback"
            color={STATUS_COLORS.connected}
            label="Playing"
          >
            <Details
              rows={[
                info().channel
                  ? ['Channel', info().channel]
                  : ['Source', 'Automation'],
                ['Playlist', info().playlist],
                ['Next off', timer().nextOff],
              ]}
            />
          </Section>
        )}
      </Show>
    </Show>
  );

  const entry = (): MenuEntry => ({
    name: 'Status',
    id: 'status',
    type: 'submenu',
    badge: badge(),
    action: () => {},
    children: [
      { id: 'network-status', type: 'info', content: networkContent },
      { id: 'playback-status', type: 'info', content: playbackContent },
    ],
  });

  return { entry, refresh };
}

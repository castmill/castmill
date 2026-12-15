import {
  Component,
  createEffect,
  createSignal,
  For,
  Match,
  onCleanup,
  onMount,
  Show,
  Switch,
} from 'solid-js';
import { useParams } from '@solidjs/router';
import {
  Button,
  ConfirmDialog,
  PHONE_LANDSCAPE_QUERY,
  ToolBar,
  useMediaQuery,
  useToast,
} from '@castmill/ui-common';
import {
  BsArrowsFullscreen,
  BsClipboard,
  BsFolder2Open,
  BsFullscreenExit,
  BsKeyboard,
  BsSliders,
  BsStopCircle,
  BsXLg,
} from 'solid-icons/bs';
import { useI18n } from '../../i18n';
import { usePermissions } from '../../hooks/usePermissions';
import { baseUrl as defaultBaseUrl } from '../../env';
import {
  AndromoteService,
  unregisteredAndromoteApi,
} from '../../services/andromote.service';
import type { Role } from '../../services/permissions.service';
import {
  AndromoteApi,
  AndromoteSession,
  ConnectionState,
  StartErrorKind,
} from './andromote-session';
import { FileClient } from './file-client';
import { VideoEnvironment, VideoRenderer, VideoStats } from './video-renderer';
import { RemoteScreen, RemoteScreenHandle } from './remote-screen';
import { ClipboardPanel } from './clipboard-panel';
import { FilesPanel } from './files-panel';
import { NavBar } from './nav-bar';
import type { NavAction } from './protocol';
import { replaceFavicon } from './favicon';
import andromoteFavicon from '../../assets/andromote_favicon.png';

import './andromote-page.scss';

export type Preset = 'veryLow' | 'low' | 'medium' | 'high';
export type Quality = 'auto' | Preset;

export const QUALITY_PRESETS: Record<
  Preset,
  { max_size: number; bitrate: number; fps: number }
> = {
  // For very slow links; the device lowers the bitrate further when congested.
  veryLow: { max_size: 480, bitrate: 250_000, fps: 8 },
  low: { max_size: 720, bitrate: 1_000_000, fps: 15 },
  medium: { max_size: 1280, bitrate: 2_000_000, fps: 24 },
  high: { max_size: 1920, bitrate: 4_000_000, fps: 30 },
};

const QUALITY_STORAGE_KEY = 'castmill.andromote.quality';
const QUALITIES: readonly Quality[] = [
  'auto',
  'veryLow',
  'low',
  'medium',
  'high',
];

const isPreset = (value: unknown): value is Preset =>
  typeof value === 'string' &&
  Object.prototype.hasOwnProperty.call(QUALITY_PRESETS, value);

/**
 * CONTROL "video" for a quality. In automatic mode the device picks the
 * level from what the link carries; agents without automatic quality ignore
 * `auto` and use the medium preset sent along.
 */
export const qualityMessage = (quality: Quality) =>
  quality === 'auto'
    ? { t: 'video' as const, auto: true, ...QUALITY_PRESETS.medium }
    : { t: 'video' as const, auto: false, ...QUALITY_PRESETS[quality] };

const KNOWN_END_REASONS = new Set([
  'stopped',
  'replaced',
  'replaced_viewer',
  'device_unreachable',
  'viewer_gone',
  'max_duration',
  'revoked',
  'device_ended',
  'error',
]);

const loadQuality = (): Quality => {
  try {
    const value = localStorage.getItem(QUALITY_STORAGE_KEY);
    if (value === 'auto' || isPreset(value)) return value;
  } catch {
    // Storage unavailable.
  }
  return 'auto';
};

export interface AndromoteViewerProps {
  deviceId: string;
  api?: AndromoteApi;
  baseUrl?: string;
  WebSocketImpl?: typeof WebSocket;
  videoEnvironment?: VideoEnvironment;
  /** Shown below the header, e.g. for devices removed from Castmill. */
  notice?: string;
}

export const AndromoteViewer: Component<AndromoteViewerProps> = (props) => {
  const { t } = useI18n();
  const toast = useToast();
  const session = new AndromoteSession({
    deviceId: props.deviceId,
    baseUrl: props.baseUrl ?? defaultBaseUrl,
    api: props.api ?? AndromoteService,
    WebSocketImpl: props.WebSocketImpl,
  });
  const files = new FileClient({
    send: (message) => session.send(message),
    sendBinary: (bytes) => session.sendBinary(bytes),
  });

  const [state, setState] = createSignal<ConnectionState>('idle');
  const [startError, setStartError] = createSignal<StartErrorKind | null>(null);
  const [endReason, setEndReason] = createSignal<string | null>(null);
  const [latency, setLatency] = createSignal<number | null>(null);
  const [stats, setStats] = createSignal<VideoStats>({ fps: 0, bitrate: 0 });
  const [videoSize, setVideoSize] = createSignal<{
    width: number;
    height: number;
  } | null>(null);
  const [model, setModel] = createSignal<string | null>(null);
  const [deviceName, setDeviceName] = createSignal<string | null>(null);
  const [deviceClipboard, setDeviceClipboard] = createSignal<string | null>(
    null
  );
  const [panel, setPanel] = createSignal<'files' | 'clipboard' | null>(null);
  const [confirmEnd, setConfirmEnd] = createSignal(false);
  const [quality, setQuality] = createSignal<Quality>(loadQuality());
  const [autoLevel, setAutoLevel] = createSignal<Preset | null>(null);
  const [captured, setCaptured] = createSignal(false);
  const [fullscreen, setFullscreen] = createSignal(false);
  // Phones in landscape hide the controls so the screen gets the full height.
  const compact = useMediaQuery(PHONE_LANDSCAPE_QUERY, false);
  const [controlsOpen, setControlsOpen] = createSignal(false);
  const controlsHidden = () => compact() && !controlsOpen();
  let renderer: VideoRenderer | null = null;
  let screen: RemoteScreenHandle | undefined;
  let root!: HTMLDivElement;

  const connected = () => state() === 'connected';

  const send = (message: Parameters<AndromoteSession['send']>[0]) => {
    session.send(message);
  };

  const sendNav = (action: NavAction) => {
    if (connected()) send({ t: 'nav', action });
  };

  const applyQuality = (value: Quality) => {
    setQuality(value);
    try {
      localStorage.setItem(QUALITY_STORAGE_KEY, value);
    } catch {
      // Storage unavailable.
    }
    if (value !== 'auto') setAutoLevel(null);
    send(qualityMessage(value));
  };

  const unsubscribers = [
    session.on('state', (value) => {
      const previous = state();
      setState(value);
      if (value === 'connected' && previous !== 'connected') {
        send(qualityMessage(quality()));
      }
      if (value !== 'connected') setLatency(null);
    }),
    session.on('error', (kind) => setStartError(kind)),
    session.on('ended', (reason) => {
      setEndReason(reason);
      setPanel(null);
      setConfirmEnd(false);
    }),
    session.on('deviceName', (name) => setDeviceName(name)),
    session.on('latency', (value) => setLatency(Math.round(value))),
    session.on('videoConfig', (config) => {
      setVideoSize({ width: config.width, height: config.height });
      setAutoLevel(isPreset(config.auto_quality) ? config.auto_quality : null);
      void renderer?.configure(config);
    }),
    session.on('videoFrame', (frame) => renderer?.handleFrame(frame)),
    session.on('fileData', (file) => files.handleFileData(file)),
    session.on('disconnected', () => files.handleDisconnect()),
    session.on('event', (event) => {
      if (files.handleEvent(event)) return;
      switch (event.t) {
        case 'hello':
          setModel(typeof event.model === 'string' ? event.model : null);
          break;
        case 'clipboard':
          setDeviceClipboard(typeof event.text === 'string' ? event.text : '');
          break;
        case 'error':
          toast.error(
            t('andromote.deviceError', {
              code: String(event.code || 'unknown'),
            })
          );
          break;
      }
    }),
  ];

  const start = () => {
    setStartError(null);
    setEndReason(null);
    setVideoSize(null);
    void session.start();
  };

  const statsTimer = setInterval(() => {
    if (renderer) setStats(renderer.takeStats());
  }, 1000);

  const onPageHide = () => session.dispose();
  const onFullscreenChange = () => setFullscreen(!!document.fullscreenElement);

  const previousTitle = document.title;
  let restoreFavicon: (() => void) | undefined;

  createEffect(() => {
    const name = deviceName();
    document.title = name
      ? t('andromote.documentTitleWithName', { name })
      : t('andromote.documentTitle');
  });

  const headerTitle = () => {
    const name = deviceName();
    if (name) return t('andromote.titleWithName', { name });
    return model()
      ? t('andromote.titleWithModel', { model: model()! })
      : t('andromote.title');
  };

  onMount(() => {
    restoreFavicon = replaceFavicon(andromoteFavicon);
    window.addEventListener('pagehide', onPageHide);
    document.addEventListener('fullscreenchange', onFullscreenChange);
    start();
  });

  onCleanup(() => {
    restoreFavicon?.();
    document.title = previousTitle;
    clearInterval(statsTimer);
    unsubscribers.forEach((unsubscribe) => unsubscribe());
    window.removeEventListener('pagehide', onPageHide);
    document.removeEventListener('fullscreenchange', onFullscreenChange);
    files.handleDisconnect();
    session.dispose();
    renderer?.dispose();
  });

  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await root.requestFullscreen?.();
      }
    } catch {
      toast.error(t('andromote.fullscreenFailed'));
    }
  };

  const endSession = async () => {
    setConfirmEnd(false);
    await session.end();
  };

  const statusLabel = () => {
    switch (state()) {
      case 'connected':
        return t('andromote.status.connected');
      case 'device_offline':
        return t('andromote.status.deviceOffline');
      case 'reconnecting':
        return t('andromote.status.reconnecting');
      case 'waiting_device':
        return t('andromote.status.waitingDevice');
      case 'ended':
        return t('andromote.status.ended');
      case 'error':
        return t('andromote.status.error');
      default:
        return t('andromote.status.connecting');
    }
  };

  const statusTone = () =>
    connected()
      ? 'success'
      : state() === 'ended' || state() === 'error'
        ? 'neutral'
        : state() === 'device_offline'
          ? 'danger'
          : 'warning';

  const endReasonText = () => {
    const reason = endReason() ?? 'error';
    return t(
      `andromote.ended.${KNOWN_END_REASONS.has(reason) ? reason : 'unknown'}`
    );
  };

  const qualityLabel = (value: Quality) => {
    if (value !== 'auto') return t(`andromote.quality.${value}`);
    const level = autoLevel();
    return level
      ? t('andromote.quality.autoWithLevel', {
          level: t(`andromote.quality.short.${level}`),
        })
      : t('andromote.quality.auto');
  };

  const togglePanel = (value: 'files' | 'clipboard') =>
    setPanel(panel() === value ? null : value);

  const overlayVisible = () => !connected() || !videoSize();

  return (
    <div
      class="andromote-page"
      classList={{ 'andromote-page--compact': compact() }}
      ref={root}
    >
      <Show when={compact()}>
        <button
          type="button"
          class="andromote-controls-toggle"
          aria-controls="andromote-controls"
          aria-expanded={controlsOpen()}
          aria-label={
            controlsOpen()
              ? t('andromote.toolbar.hideControls')
              : t('andromote.toolbar.showControls')
          }
          title={
            controlsOpen()
              ? t('andromote.toolbar.hideControls')
              : t('andromote.toolbar.showControls')
          }
          onClick={() => setControlsOpen(!controlsOpen())}
        >
          {controlsOpen() ? <BsXLg /> : <BsSliders />}
        </button>
      </Show>
      <header
        id="andromote-controls"
        class="andromote-header"
        hidden={controlsHidden()}
      >
        <ToolBar
          title={headerTitle()}
          hideSearch
          filtersLabel={t('andromote.toolbar.controls')}
          titleActions={
            <div class="andromote-status" role="status" aria-live="polite">
              <span class="andromote-pill" data-tone={statusTone()}>
                <span class="andromote-dot" aria-hidden="true" />
                {statusLabel()}
              </span>
              <Show when={connected()}>
                <span class="andromote-stats">
                  <Show when={latency() !== null}>
                    <span>
                      {t('andromote.stats.latency', { ms: latency()! })}
                    </span>
                  </Show>
                  <span>{t('andromote.stats.fps', { fps: stats().fps })}</span>
                  <span>
                    {t('andromote.stats.bitrate', {
                      kbps: Math.round(stats().bitrate / 1000),
                    })}
                  </span>
                </span>
              </Show>
            </div>
          }
          actions={
            <div class="andromote-actions">
              <NavBar disabled={!connected()} onNav={sendNav} />
              <label class="andromote-quality">
                <span>{t('andromote.quality.label')}</span>
                <select
                  value={quality()}
                  disabled={!connected()}
                  onChange={(event) =>
                    applyQuality(event.currentTarget.value as Quality)
                  }
                >
                  <For each={QUALITIES}>
                    {(value) => (
                      <option value={value}>{qualityLabel(value)}</option>
                    )}
                  </For>
                </select>
              </label>
              <Button
                icon={BsKeyboard}
                title={t('andromote.toolbar.keyboard')}
                color="secondary"
                aria-pressed={captured()}
                disabled={!connected()}
                onClick={() =>
                  captured()
                    ? screen?.releaseKeyboard()
                    : screen?.focusKeyboard()
                }
              />
              <Button
                icon={BsFolder2Open}
                label={t('andromote.toolbar.files')}
                color="secondary"
                aria-pressed={panel() === 'files'}
                disabled={state() === 'ended' || state() === 'error'}
                onClick={() => togglePanel('files')}
              />
              <Button
                icon={BsClipboard}
                label={t('andromote.toolbar.clipboard')}
                color="secondary"
                aria-pressed={panel() === 'clipboard'}
                disabled={state() === 'ended' || state() === 'error'}
                onClick={() => togglePanel('clipboard')}
              />
              <Button
                icon={fullscreen() ? BsFullscreenExit : BsArrowsFullscreen}
                title={
                  fullscreen()
                    ? t('andromote.toolbar.exitFullscreen')
                    : t('andromote.toolbar.fullscreen')
                }
                color="secondary"
                onClick={() => void toggleFullscreen()}
              />
            </div>
          }
          mainAction={
            <Show when={state() !== 'ended' && state() !== 'error'}>
              <Button
                icon={BsStopCircle}
                label={t('andromote.endSession')}
                color="danger"
                onClick={() => setConfirmEnd(true)}
              />
            </Show>
          }
        />
        <Show when={captured()}>
          <p class="andromote-hint" role="note">
            {t('andromote.keyboardCaptured')}
          </p>
        </Show>
        <Show when={compact() && props.notice}>
          <p class="andromote-notice" role="note">
            {props.notice}
          </p>
        </Show>
      </header>
      <Show when={props.notice && !compact()}>
        <p class="andromote-notice" role="note">
          {props.notice}
        </p>
      </Show>

      <main class="andromote-main">
        <RemoteScreen
          videoSize={videoSize}
          enabled={connected}
          send={send}
          onNav={sendNav}
          onCanvas={(canvas) => {
            renderer = new VideoRenderer(
              canvas,
              (message) => session.send(message),
              undefined,
              props.videoEnvironment
            );
          }}
          onKeyboardCapture={setCaptured}
          ref={(handle) => (screen = handle)}
          label={t('andromote.screenLabel')}
          keyboardLabel={t('andromote.keyboardLabel')}
        >
          <Show when={overlayVisible()}>
            <div class="andromote-overlay" data-testid="andromote-overlay">
              <Switch
                fallback={
                  <p role="status">
                    {state() === 'connected'
                      ? t('andromote.waitingVideo')
                      : statusLabel()}
                  </p>
                }
              >
                <Match when={state() === 'ended'}>
                  <p role="alert">{endReasonText()}</p>
                  <Button label={t('andromote.startNew')} onClick={start} />
                </Match>
                <Match when={state() === 'error'}>
                  <p role="alert">
                    {t(`andromote.startError.${startError() ?? 'failed'}`)}
                  </p>
                  <Show when={startError() !== 'forbidden'}>
                    <Button label={t('andromote.retry')} onClick={start} />
                  </Show>
                </Match>
                <Match when={state() === 'device_offline'}>
                  <p role="status">{t('andromote.deviceOfflineHint')}</p>
                </Match>
              </Switch>
            </div>
          </Show>
        </RemoteScreen>
      </main>

      <Show when={panel() === 'files'}>
        <FilesPanel
          client={files}
          connected={connected}
          onClose={() => setPanel(null)}
        />
      </Show>
      <Show when={panel() === 'clipboard'}>
        <ClipboardPanel
          deviceText={deviceClipboard}
          connected={connected}
          onSend={(text) => send({ t: 'clipboard_set', text })}
          onRequest={() => send({ t: 'clipboard_get' })}
          onClose={() => setPanel(null)}
        />
      </Show>

      <ConfirmDialog
        show={confirmEnd()}
        title={t('andromote.endSessionTitle')}
        message={t('andromote.endSessionMessage')}
        confirmLabel={t('andromote.endSession')}
        cancelLabel={t('common.cancel')}
        closeLabel={t('common.close')}
        onConfirm={() => void endSession()}
        onClose={() => setConfirmEnd(false)}
      />
    </div>
  );
};

/** Route component for `/org/:orgId/devices/:deviceId/andromote`. */
const AndromotePage: Component = () => {
  const params = useParams();
  const { t } = useI18n();
  const permissions = usePermissions();

  return (
    <Show
      when={permissions.isLoaded()}
      fallback={
        <div class="andromote-page andromote-centered" role="status">
          {t('common.loading')}
        </div>
      }
    >
      <Show
        when={permissions.canPerformAction('devices', 'remote_access')}
        fallback={
          <div class="andromote-page andromote-centered" role="alert">
            {t('andromote.noPermission')}
          </div>
        }
      >
        <Show when={params.deviceId} keyed>
          {(deviceId) => <AndromoteViewer deviceId={deviceId} />}
        </Show>
      </Show>
    </Show>
  );
};

/** Roles that may reach devices that were removed from Castmill. */
const UNREGISTERED_ROLES: Role[] = ['admin', 'device_manager'];

/**
 * Route component for `/org/:orgId/andromote/unregistered/:installationId`:
 * a device that was removed from Castmill but still runs Andromote.
 */
export const UnregisteredAndromotePage: Component = () => {
  const params = useParams();
  const { t } = useI18n();
  const permissions = usePermissions();

  return (
    <Show
      when={permissions.isLoaded()}
      fallback={
        <div class="andromote-page andromote-centered" role="status">
          {t('common.loading')}
        </div>
      }
    >
      <Show
        when={permissions.hasAnyRole(UNREGISTERED_ROLES)}
        fallback={
          <div class="andromote-page andromote-centered" role="alert">
            {t('andromote.noPermission')}
          </div>
        }
      >
        <Show when={params.orgId && params.installationId} keyed>
          <AndromoteViewer
            deviceId={params.installationId}
            api={unregisteredAndromoteApi(params.orgId)}
            notice={t('andromote.unregisteredNotice')}
          />
        </Show>
      </Show>
    </Show>
  );
};

export default AndromotePage;

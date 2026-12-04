import {
  Component,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
} from 'solid-js';
import {
  ConfirmDialog,
  formatBytes,
  SectionCard,
  useToast,
} from '@castmill/ui-common';
import {
  BsBoxArrowUpRight,
  BsCheckCircle,
  BsChevronDown,
  BsPhone,
  BsShieldX,
  BsStopCircle,
} from 'solid-icons/bs';
import { DevicesService } from '../services/devices.service';
import type {
  AndromoteConnection,
  AndromoteEvent,
  AndromoteStatus,
} from '../interfaces/andromote.interface';

import './andromote-panel.scss';

export const ANDROMOTE_POLL_MS = 15_000;

const KNOWN_END_REASONS = new Set([
  'stopped',
  'replaced',
  'device_unreachable',
  'viewer_gone',
  'max_duration',
  'revoked',
  'device_ended',
  'error',
]);

const KNOWN_EVENTS = new Set([
  'enrollment_pending',
  'enrollment_approved',
  'enrolled',
  'revoked',
  'session_requested',
  'session_started',
  'session_ended',
  'file_download',
  'file_upload',
  'file_delete',
  'file_rename',
  'file_mkdir',
  'clipboard_to_device',
  'clipboard_from_device',
  'device_removed',
  'device_reregistered',
]);

export type AndromoteDisplayStatus =
  | 'not_installed'
  | 'pending'
  | 'online'
  | 'offline'
  | 'revoked';

export const andromoteDisplayStatus = (
  status: AndromoteStatus | null | undefined
): AndromoteDisplayStatus => {
  const installation = status?.installation;
  if (!installation) return 'not_installed';
  if (installation.status === 'pending') return 'pending';
  if (installation.status === 'revoked') return 'revoked';
  return installation.online ? 'online' : 'offline';
};

/** Minimal Phoenix channel surface used to receive status pushes. */
interface StatusChannel {
  topic: string;
  state?: string;
  on: (event: string, callback: (payload: any) => void) => number;
  off: (event: string, ref?: number) => void;
}

export interface AndromotePanelProps {
  baseUrl: string;
  organizationId: string;
  deviceId: string;
  canRemoteAccess: boolean;
  /**
   * The player reports the `remote_management` capability. Unsupported
   * devices only show the panel when Andromote is already installed.
   */
  supported?: boolean;
  /** Dashboard socket; the panel listens on an already joined device channel. */
  socket?: { channels?: StatusChannel[] } | null;
  formatDate?: (date: Date, format?: string) => string;
  /** Opens the remote session window (injectable for tests). */
  openWindow?: (url: string) => void;
  t?: (key: string, params?: Record<string, any>) => string;
}

export const AndromotePanel: Component<AndromotePanelProps> = (props) => {
  const t = props.t || ((key: string) => key);
  const toast = useToast();
  const [status, setStatus] = createSignal<AndromoteStatus | null>(null);
  const [loaded, setLoaded] = createSignal(false);
  const [loadFailed, setLoadFailed] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [confirmRevoke, setConfirmRevoke] = createSignal(false);
  const [events, setEvents] = createSignal<AndromoteEvent[] | null>(null);
  const [eventsFailed, setEventsFailed] = createSignal(false);
  const [eventsOpen, setEventsOpen] = createSignal(false);
  const [connections, setConnections] = createSignal<
    AndromoteConnection[] | null
  >(null);
  const [connectionsFailed, setConnectionsFailed] = createSignal(false);
  let disposed = false;

  const formatTime = (value: string | null | undefined) => {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    return props.formatDate
      ? props.formatDate(date, 'PPp')
      : date.toLocaleString();
  };

  const refresh = async () => {
    try {
      const next = await DevicesService.getAndromote(
        props.baseUrl,
        props.deviceId
      );
      if (disposed) return;
      setStatus(next);
      setLoadFailed(false);
      if (next?.installation) void loadConnections();
    } catch (error) {
      if (disposed) return;
      console.error('Failed to load Andromote status', error);
      setLoadFailed(true);
    } finally {
      if (!disposed) setLoaded(true);
    }
  };

  const loadConnections = async () => {
    if (!props.canRemoteAccess) return;
    try {
      const list = await DevicesService.listAndromoteConnections(
        props.baseUrl,
        props.deviceId
      );
      if (disposed) return;
      setConnections(list);
      setConnectionsFailed(false);
    } catch (error) {
      if (disposed) return;
      console.error('Failed to load Andromote connections', error);
      setConnectionsFailed(true);
    }
  };

  const loadEvents = async () => {
    try {
      const page = await DevicesService.listAndromoteEvents(
        props.baseUrl,
        props.deviceId,
        1,
        20
      );
      if (disposed) return;
      setEvents(page.data);
      setEventsFailed(false);
    } catch (error) {
      if (disposed) return;
      console.error('Failed to load Andromote events', error);
      setEventsFailed(true);
    }
  };

  onMount(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), ANDROMOTE_POLL_MS);
    onCleanup(() => clearInterval(timer));

    // Live updates when the device list already joined this device's
    // channel; joining it again would replace that subscription.
    const topic = `device_updates:${props.deviceId}`;
    const channel = props.socket?.channels?.find(
      (candidate) => candidate.topic === topic
    );
    if (channel) {
      const ref = channel.on('andromote:status', (payload: AndromoteStatus) => {
        if (disposed || !payload || !('installation' in payload)) return;
        setStatus(payload);
        setLoaded(true);
        if (payload.installation) void loadConnections();
        if (eventsOpen()) void loadEvents();
      });
      onCleanup(() => channel.off('andromote:status', ref));
    }
  });

  onCleanup(() => {
    disposed = true;
  });

  const displayStatus = () => andromoteDisplayStatus(status());
  const installation = () => status()?.installation ?? null;
  // Devices without the capability (older players, other platforms) only
  // show the panel once an Andromote installation exists.
  const visible = () => props.supported === true || !!installation();
  const session = () => {
    const current = status()?.session;
    return current && current.status !== 'ended' ? current : null;
  };

  const run = async (
    action: () => Promise<unknown>,
    success: string,
    failure: string
  ) => {
    setBusy(true);
    try {
      await action();
      toast.success(t(success));
      await refresh();
      if (eventsOpen()) void loadEvents();
    } catch (error) {
      console.error(error);
      toast.error(t(failure));
    } finally {
      setBusy(false);
    }
  };

  const approve = () =>
    run(
      () => DevicesService.approveAndromote(props.baseUrl, props.deviceId),
      'devices.andromote.approved',
      'devices.andromote.approveFailed'
    );

  // Revoking an already revoked installation removes it, so a reinstalled
  // app (with a new enrollment secret) can request approval again.
  const removing = () => displayStatus() === 'revoked';

  const revoke = () => {
    const remove = removing();
    setConfirmRevoke(false);
    return run(
      () => DevicesService.revokeAndromote(props.baseUrl, props.deviceId),
      remove ? 'devices.andromote.removed' : 'devices.andromote.revoked',
      remove
        ? 'devices.andromote.removeFailed'
        : 'devices.andromote.revokeFailed'
    );
  };

  const endSession = () => {
    const current = session();
    if (!current) return;
    return run(
      () =>
        DevicesService.endAndromoteSession(
          props.baseUrl,
          props.deviceId,
          current.id
        ),
      'devices.andromote.sessionEnded',
      'devices.andromote.endSessionFailed'
    );
  };

  const remoteUrl = () =>
    `${window.location.origin}/org/${encodeURIComponent(
      props.organizationId
    )}/devices/${encodeURIComponent(props.deviceId)}/andromote`;

  // Must run synchronously inside the click handler to avoid popup blockers;
  // the opened page creates the session itself.
  const openRemote = () => {
    const url = remoteUrl();
    if (props.openWindow) {
      props.openWindow(url);
      return;
    }
    const opened = window.open(url, '_blank');
    if (opened) {
      opened.opener = null;
    } else {
      toast.error(t('devices.andromote.popupBlocked'));
    }
  };

  const canOpen = () =>
    props.canRemoteAccess && displayStatus() === 'online' && !busy();

  const sessionUser = () => {
    const current = session();
    if (!current) return '';
    return (
      current.user_name ||
      current.user_email ||
      t('devices.andromote.unknownUser')
    );
  };

  const eventLabel = (type: string) =>
    KNOWN_EVENTS.has(type)
      ? t(`devices.andromote.events.${type}`)
      : t('devices.andromote.events.other', { type });

  const eventDetails = (event: AndromoteEvent) => {
    const meta = event.metadata || {};
    const parts: string[] = [];
    const path = meta.path || meta.from;
    if (path) parts.push(String(path));
    if (meta.to)
      parts.push(t('devices.andromote.renamedTo', { path: meta.to }));
    if (typeof meta.size === 'number') {
      parts.push(formatBytes(Math.max(0, meta.size)));
    }
    if (meta.reason) {
      parts.push(
        t('devices.andromote.reason', { reason: String(meta.reason) })
      );
    }
    if (typeof meta.duration_s === 'number') {
      parts.push(
        t('devices.andromote.duration', {
          minutes: Math.max(1, Math.round(meta.duration_s / 60)),
        })
      );
    }
    return parts.join(' · ');
  };

  const eventUser = (event: AndromoteEvent) =>
    event.user_name || event.user_email || '';

  const connectionUser = (connection: AndromoteConnection) =>
    connection.user_name ||
    connection.user_email ||
    t('devices.andromote.unknownUser');

  const connectionState = (connection: AndromoteConnection) => {
    if (connection.status !== 'ended') {
      return t('devices.andromote.connectionInProgress');
    }
    const parts: string[] = [];
    const start = Date.parse(connection.started_at);
    const end = connection.ended_at ? Date.parse(connection.ended_at) : NaN;
    if (!Number.isNaN(start) && !Number.isNaN(end)) {
      const seconds = Math.max(0, (end - start) / 1000);
      parts.push(
        seconds < 60
          ? t('devices.andromote.durationUnderMinute')
          : t('devices.andromote.duration', {
              minutes: Math.round(seconds / 60),
            })
      );
    }
    if (connection.end_reason) {
      parts.push(
        KNOWN_END_REASONS.has(connection.end_reason)
          ? t(`devices.andromote.endReasons.${connection.end_reason}`)
          : t('devices.andromote.reason', { reason: connection.end_reason })
      );
    }
    return parts.join(' · ');
  };

  const statusText = () => t(`devices.andromote.status.${displayStatus()}`);

  return (
    <Show when={visible()}>
      <SectionCard
        class="andromote-panel"
        icon={BsPhone}
        title={t('devices.andromote.title')}
        description={t('devices.andromote.description')}
        actions={
          <Show when={loaded() && !loadFailed()}>
            <span
              class="andromote-panel-status"
              data-status={displayStatus()}
              data-testid="andromote-status"
            >
              {statusText()}
            </span>
          </Show>
        }
      >
        <div class="andromote-panel-body">
          <Show when={!loaded()}>
            <p class="andromote-panel-muted" role="status">
              {t('common.loading')}
            </p>
          </Show>

          <Show when={loaded() && loadFailed() && !status()}>
            <div class="andromote-panel-row">
              <p class="andromote-panel-error" role="alert">
                {t('devices.andromote.loadFailed')}
              </p>
              <button
                type="button"
                class="device-text-button"
                onClick={() => void refresh()}
              >
                {t('devices.andromote.retry')}
              </button>
            </div>
          </Show>

          <Show when={loaded() && !loadFailed() && !installation()}>
            <p class="andromote-panel-muted">
              {t('devices.andromote.notInstalledHint')}
            </p>
          </Show>

          <Show when={installation()}>
            {(current) => (
              <>
                <Show when={current().status === 'pending'}>
                  <p class="andromote-panel-notice">
                    {t('devices.andromote.pendingHint')}
                  </p>
                </Show>
                <Show when={current().status === 'revoked'}>
                  <p class="andromote-panel-notice">
                    {t('devices.andromote.revokedHint')}
                  </p>
                </Show>
                <dl class="device-info-list">
                  <div class="device-info-item">
                    <dt>{t('devices.andromote.appVersion')}</dt>
                    <dd>{current().app_version || '—'}</dd>
                  </div>
                  <div class="device-info-item">
                    <dt>{t('devices.andromote.androidVersion')}</dt>
                    <dd>
                      {current().android_version
                        ? current().sdk_int
                          ? t('devices.andromote.androidWithSdk', {
                              version: current().android_version!,
                              sdk: current().sdk_int!,
                            })
                          : current().android_version
                        : '—'}
                    </dd>
                  </div>
                  <div class="device-info-item">
                    <dt>{t('devices.andromote.model')}</dt>
                    <dd>{current().model || '—'}</dd>
                  </div>
                  <div class="device-info-item">
                    <dt>{t('devices.andromote.rootMode')}</dt>
                    <dd>{current().root_mode || '—'}</dd>
                  </div>
                  <div class="device-info-item">
                    <dt>{t('devices.andromote.lastSeen')}</dt>
                    <dd>
                      {current().last_seen_at
                        ? formatTime(current().last_seen_at)
                        : t('devices.andromote.never')}
                    </dd>
                  </div>
                </dl>
              </>
            )}
          </Show>

          <Show when={session()}>
            {(current) => (
              <div
                class="andromote-panel-session"
                data-testid="andromote-session"
              >
                <span class="andromote-panel-live" aria-hidden="true" />
                <p>
                  {t('devices.andromote.sessionActive', {
                    user: sessionUser(),
                    time: formatTime(current().inserted_at),
                  })}
                </p>
                <Show when={props.canRemoteAccess}>
                  <button
                    type="button"
                    class="device-text-button danger"
                    disabled={busy()}
                    onClick={() => void endSession()}
                  >
                    <BsStopCircle aria-hidden="true" />
                    {t('devices.andromote.endSession')}
                  </button>
                </Show>
              </div>
            )}
          </Show>

          <Show when={installation()}>
            <div class="andromote-panel-actions">
              <button
                type="button"
                class="device-text-button andromote-panel-primary"
                disabled={!canOpen()}
                onClick={openRemote}
              >
                <BsBoxArrowUpRight aria-hidden="true" />
                {t('devices.andromote.open')}
              </button>
              <Show
                when={
                  props.canRemoteAccess &&
                  (displayStatus() === 'pending' ||
                    displayStatus() === 'revoked')
                }
              >
                <button
                  type="button"
                  class="device-text-button"
                  disabled={busy()}
                  onClick={() => void approve()}
                >
                  <BsCheckCircle aria-hidden="true" />
                  {t('devices.andromote.approve')}
                </button>
              </Show>
              <Show when={props.canRemoteAccess}>
                <button
                  type="button"
                  class="device-text-button danger"
                  disabled={busy()}
                  onClick={() => setConfirmRevoke(true)}
                >
                  <BsShieldX aria-hidden="true" />
                  {removing()
                    ? t('devices.andromote.remove')
                    : t('devices.andromote.revoke')}
                </button>
              </Show>
            </div>
            <Show when={!props.canRemoteAccess}>
              <p class="andromote-panel-muted">
                {t('devices.andromote.noPermission')}
              </p>
            </Show>
            <Show
              when={
                props.canRemoteAccess &&
                (displayStatus() === 'offline' || displayStatus() === 'pending')
              }
            >
              <p class="andromote-panel-muted">
                {displayStatus() === 'offline'
                  ? t('devices.andromote.offlineHint')
                  : t('devices.andromote.approveFirst')}
              </p>
            </Show>
          </Show>

          <Show when={installation() && props.canRemoteAccess}>
            <section
              class="andromote-panel-connections"
              aria-labelledby={`andromote-connections-${props.deviceId}`}
              data-testid="andromote-connections"
            >
              <h4 id={`andromote-connections-${props.deviceId}`}>
                {t('devices.andromote.recentConnections')}
              </h4>
              <p class="andromote-panel-muted">
                {t('devices.andromote.connectionsHint')}
              </p>
              <Show
                when={connections()}
                fallback={
                  <p class="andromote-panel-muted">
                    {connectionsFailed()
                      ? t('devices.andromote.connectionsFailed')
                      : t('common.loading')}
                  </p>
                }
              >
                {(list) => (
                  <Show
                    when={list().length > 0}
                    fallback={
                      <p class="andromote-panel-muted">
                        {t('devices.andromote.noConnections')}
                      </p>
                    }
                  >
                    <ul class="andromote-panel-event-list">
                      <For each={list()}>
                        {(connection) => (
                          <li data-status={connection.status}>
                            <div class="andromote-panel-event-head">
                              <span class="andromote-panel-event-type">
                                {connectionUser(connection)}
                              </span>
                              <time datetime={connection.started_at}>
                                {formatTime(connection.started_at)}
                              </time>
                            </div>
                            <span class="andromote-panel-muted">
                              {[
                                connectionState(connection),
                                connection.client_ip,
                              ]
                                .filter(Boolean)
                                .join(' · ')}
                            </span>
                          </li>
                        )}
                      </For>
                    </ul>
                  </Show>
                )}
              </Show>
            </section>
          </Show>

          <Show when={installation()}>
            <details
              class="andromote-panel-events"
              onToggle={(event) => {
                const open = event.currentTarget.open;
                setEventsOpen(open);
                if (open) void loadEvents();
              }}
            >
              <summary>
                <BsChevronDown
                  class="andromote-panel-chevron"
                  aria-hidden="true"
                />
                {t('devices.andromote.auditLog')}
              </summary>
              <p class="andromote-panel-muted">
                {t('devices.andromote.auditLogHint')}
              </p>
              <Show
                when={events()}
                fallback={
                  <p class="andromote-panel-muted">
                    {eventsFailed()
                      ? t('devices.andromote.eventsFailed')
                      : t('common.loading')}
                  </p>
                }
              >
                {(list) => (
                  <Show
                    when={list().length > 0}
                    fallback={
                      <p class="andromote-panel-muted">
                        {t('devices.andromote.noEvents')}
                      </p>
                    }
                  >
                    <ul class="andromote-panel-event-list">
                      <For each={list()}>
                        {(event) => (
                          <li>
                            <div class="andromote-panel-event-head">
                              <span class="andromote-panel-event-type">
                                {eventLabel(event.event_type)}
                              </span>
                              <time datetime={event.inserted_at}>
                                {formatTime(event.inserted_at)}
                              </time>
                            </div>
                            <Show when={eventUser(event) || event.ip}>
                              <span class="andromote-panel-muted">
                                {[eventUser(event), event.ip]
                                  .filter(Boolean)
                                  .join(' · ')}
                              </span>
                            </Show>
                            <Show when={eventDetails(event)}>
                              <span class="andromote-panel-event-meta">
                                {eventDetails(event)}
                              </span>
                            </Show>
                          </li>
                        )}
                      </For>
                    </ul>
                  </Show>
                )}
              </Show>
            </details>
          </Show>
        </div>

        <ConfirmDialog
          show={confirmRevoke()}
          title={
            removing()
              ? t('devices.andromote.removeTitle')
              : t('devices.andromote.revokeTitle')
          }
          message={
            removing()
              ? t('devices.andromote.removeMessage')
              : t('devices.andromote.revokeMessage')
          }
          confirmLabel={
            removing()
              ? t('devices.andromote.remove')
              : t('devices.andromote.revoke')
          }
          cancelLabel={t('common.cancel')}
          closeLabel={t('common.close')}
          onConfirm={() => void revoke()}
          onClose={() => setConfirmRevoke(false)}
        />
      </SectionCard>
    </Show>
  );
};

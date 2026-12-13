import {
  Component,
  createEffect,
  createSignal,
  For,
  on,
  onCleanup,
  Show,
  untrack,
} from 'solid-js';
import { ConfirmDialog, formatBytes, SectionCard } from '@castmill/ui-common';
import {
  BsBoxArrowUpRight,
  BsArrowUpCircle,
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
} from '../interfaces/andromote.interface';
import {
  AndromoteController,
  createAndromoteController,
  type StatusChannel,
} from './andromote-controller';

import './andromote-panel.scss';

export {
  ANDROMOTE_POLL_MS,
  andromoteDisplayStatus,
  type AndromoteDisplayStatus,
} from './andromote-controller';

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
  'update_requested',
  'update_started',
  'update_succeeded',
  'update_failed',
  'update_rolled_back',
]);

/** Results of a finished self-update stay visible for a day. */
const UPDATE_RESULT_MS = 24 * 60 * 60 * 1000;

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
  /**
   * Shared status and actions. Without one the panel creates its own (and
   * then also needs `openWindow`/`socket` for it).
   */
  controller?: AndromoteController;
  formatDate?: (date: Date, format?: string) => string;
  /** Opens the remote session window (injectable for tests). */
  openWindow?: (url: string) => void;
  t?: (key: string, params?: Record<string, any>) => string;
}

export const AndromotePanel: Component<AndromotePanelProps> = (props) => {
  const t = props.t || ((key: string) => key);
  const andromote = props.controller ?? createAndromoteController(props);
  const {
    status,
    loaded,
    loadFailed,
    busy,
    refresh,
    displayStatus,
    installation,
    session,
    removing,
    approve,
    openRemote,
    canOpen,
    canApprove,
    sessionUser,
    endSession,
    appUpdate,
    updating,
    updateInfo,
    selfUpdateSupported,
    updateBlocker,
    requestUpdate,
  } = andromote;
  const [confirmRevoke, setConfirmRevoke] = createSignal(false);
  const [confirmUpdate, setConfirmUpdate] = createSignal(false);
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

  // Every status update (poll, push or action) refreshes the lists.
  createEffect(
    on(status, (current) => {
      if (!current?.installation) return;
      void loadConnections();
      if (untrack(eventsOpen)) void loadEvents();
    })
  );

  onCleanup(() => {
    disposed = true;
  });

  // Devices without the capability (older players, other platforms) only
  // show the panel once an Andromote installation exists.
  const visible = () => props.supported === true || !!installation();

  const revoke = () => {
    setConfirmRevoke(false);
    return andromote.revoke();
  };

  const eventLabel = (type: string) =>
    KNOWN_EVENTS.has(type)
      ? t(`devices.andromote.events.${type}`)
      : t('devices.andromote.events.other', { type });

  const eventDetails = (event: AndromoteEvent) => {
    const meta = event.metadata || {};
    const parts: string[] = [];
    if (event.event_type.startsWith('update_')) {
      if (meta.to) {
        parts.push(`${meta.from || '?'} → ${meta.to}`);
      }
      if (meta.error) parts.push(String(meta.error));
      return parts.join(' · ');
    }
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

  const update = () => {
    setConfirmUpdate(false);
    return requestUpdate();
  };

  // The result of the last update, while it is recent.
  const updateResult = () => {
    const current = appUpdate();
    if (!current || updating()) return null;
    const at = Date.parse(current.updated_at || current.requested_at || '');
    if (Number.isNaN(at) || Date.now() - at > UPDATE_RESULT_MS) return null;
    return current;
  };

  const updateResultText = () => {
    const result = updateResult();
    if (!result) return '';
    const params = {
      version: result.version,
      from: result.from_version || '?',
      error: result.error || '',
    };
    if (result.state === 'succeeded') {
      return t('devices.andromote.update.succeeded', params);
    }
    if (result.state === 'rolled_back') {
      return result.error
        ? t('devices.andromote.update.rolledBackWithError', params)
        : t('devices.andromote.update.rolledBack', params);
    }
    return result.error
      ? t('devices.andromote.update.failed', params)
      : t('devices.andromote.update.failedNoReason', params);
  };

  const updateBlockerText = () => {
    const blocker = updateBlocker();
    return blocker ? t(`devices.andromote.update.blocked.${blocker}`) : '';
  };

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
                    <dd>
                      <span>{current().app_version || '—'}</span>
                      <Show when={current().status === 'active'}>
                        <div
                          class="andromote-panel-update"
                          data-testid="andromote-update"
                        >
                          <Show
                            when={!updating()}
                            fallback={
                              <span
                                class="andromote-panel-update-progress"
                                role="status"
                              >
                                {t('devices.andromote.update.inProgress', {
                                  version: appUpdate()!.version,
                                  step: t(
                                    `devices.andromote.update.states.${appUpdate()!.state}`
                                  ),
                                })}
                              </span>
                            }
                          >
                            <Show when={updateResult()}>
                              {(result) => (
                                <span
                                  class="andromote-panel-update-result"
                                  data-state={result().state}
                                >
                                  {updateResultText()}
                                </span>
                              )}
                            </Show>
                            <Show
                              when={updateInfo()?.available}
                              fallback={
                                <Show
                                  when={updateInfo()?.latest && !updateResult()}
                                >
                                  <span class="andromote-panel-muted">
                                    {t('devices.andromote.update.upToDate')}
                                  </span>
                                </Show>
                              }
                            >
                              <span class="andromote-panel-update-available">
                                {t('devices.andromote.update.available', {
                                  version: updateInfo()!.latest!,
                                })}
                              </span>
                              <Show
                                when={selfUpdateSupported()}
                                fallback={
                                  <span class="andromote-panel-muted">
                                    {t('devices.andromote.update.manual')}
                                  </span>
                                }
                              >
                                <Show when={props.canRemoteAccess}>
                                  <button
                                    type="button"
                                    class="device-text-button"
                                    disabled={!!updateBlocker()}
                                    title={updateBlockerText() || undefined}
                                    onClick={() => setConfirmUpdate(true)}
                                  >
                                    <BsArrowUpCircle aria-hidden="true" />
                                    {t('devices.andromote.update.button')}
                                  </button>
                                </Show>
                              </Show>
                            </Show>
                          </Show>
                        </div>
                      </Show>
                    </dd>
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
              <Show when={canApprove()}>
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

        <ConfirmDialog
          show={confirmUpdate()}
          title={t('devices.andromote.update.confirmTitle', {
            version: updateInfo()?.latest || '',
          })}
          message={t('devices.andromote.update.confirmMessage')}
          confirmLabel={t('devices.andromote.update.button')}
          cancelLabel={t('common.cancel')}
          closeLabel={t('common.close')}
          onConfirm={() => void update()}
          onClose={() => setConfirmUpdate(false)}
        />
      </SectionCard>
    </Show>
  );
};

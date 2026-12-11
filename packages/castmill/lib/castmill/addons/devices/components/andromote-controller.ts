import {
  Accessor,
  createEffect,
  createSignal,
  on,
  onCleanup,
  onMount,
} from 'solid-js';
import { useToast } from '@castmill/ui-common';
import { DevicesService } from '../services/devices.service';
import type {
  AndromoteAppUpdate,
  AndromoteInstallation,
  AndromoteSessionSummary,
  AndromoteStatus,
} from '../interfaces/andromote.interface';

export const ANDROMOTE_POLL_MS = 15_000;
/** Status polling while a self-update runs, to follow its progress. */
export const ANDROMOTE_UPDATE_POLL_MS = 5_000;

const UPDATE_FINAL_STATES = new Set(['succeeded', 'failed', 'rolled_back']);

/** Server error codes of the update request with their own message. */
const UPDATE_ERRORS = new Set([
  'session_open',
  'offline',
  'updating',
  'up_to_date',
  'not_supported',
]);

/** Whether a self-update is running (requested and not finished). */
export const andromoteUpdating = (
  update: AndromoteAppUpdate | null | undefined
) => !!update && !UPDATE_FINAL_STATES.has(update.state);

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
export interface StatusChannel {
  topic: string;
  state?: string;
  on: (event: string, callback: (payload: any) => void) => number;
  off: (event: string, ref?: number) => void;
}

export interface AndromoteControllerOptions {
  baseUrl: string;
  organizationId: string;
  deviceId: string;
  canRemoteAccess: boolean;
  /** Dashboard socket; listens on an already joined device channel. */
  socket?: { channels?: StatusChannel[] } | null;
  /** Opens the remote session window (injectable for tests). */
  openWindow?: (url: string) => void;
  /** Poll the status while this is true (default: always). */
  poll?: Accessor<boolean>;
  t?: (key: string, params?: Record<string, any>) => string;
}

/**
 * Andromote status and actions for one device, shared by the Maintenance
 * shortcut and the Remote tab so they show the same state and poll once.
 * Must be created inside a component (uses lifecycle hooks and toasts).
 * Options are read lazily, so getters (e.g. Solid props) stay reactive.
 */
export const createAndromoteController = (
  options: AndromoteControllerOptions
) => {
  const t = options.t || ((key: string) => key);
  const toast = useToast();
  const [status, setStatus] = createSignal<AndromoteStatus | null>(null);
  const [loaded, setLoaded] = createSignal(false);
  const [loadFailed, setLoadFailed] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  let disposed = false;

  const refresh = async () => {
    try {
      const next = await DevicesService.getAndromote(
        options.baseUrl,
        options.deviceId
      );
      if (disposed) return;
      setStatus(next);
      setLoadFailed(false);
    } catch (error) {
      if (disposed) return;
      console.error('Failed to load Andromote status', error);
      setLoadFailed(true);
    } finally {
      if (!disposed) setLoaded(true);
    }
  };

  onMount(() => {
    void refresh();
    const timer = setInterval(() => {
      if (!options.poll || options.poll()) void refresh();
    }, ANDROMOTE_POLL_MS);
    onCleanup(() => clearInterval(timer));

    // Follow a running self-update more closely.
    createEffect(() => {
      if (!updating()) return;
      const fast = setInterval(() => {
        if (!options.poll || options.poll()) void refresh();
      }, ANDROMOTE_UPDATE_POLL_MS);
      onCleanup(() => clearInterval(fast));
    });

    // Catch up when polling resumes, e.g. when the Remote tab is opened.
    if (options.poll) {
      createEffect(
        on(
          options.poll,
          (polling) => {
            if (polling) void refresh();
          },
          { defer: true }
        )
      );
    }

    // Live updates when the device list already joined this device's
    // channel; joining it again would replace that subscription.
    const topic = `device_updates:${options.deviceId}`;
    const channel = options.socket?.channels?.find(
      (candidate) => candidate.topic === topic
    );
    if (channel) {
      const ref = channel.on('andromote:status', (payload: AndromoteStatus) => {
        if (disposed || !payload || !('installation' in payload)) return;
        setStatus(payload);
        setLoaded(true);
      });
      onCleanup(() => channel.off('andromote:status', ref));
    }
  });

  onCleanup(() => {
    disposed = true;
  });

  const displayStatus = () => andromoteDisplayStatus(status());
  const installation = (): AndromoteInstallation | null =>
    status()?.installation ?? null;
  const session = (): AndromoteSessionSummary | null => {
    const current = status()?.session;
    return current && current.status !== 'ended' ? current : null;
  };

  const appUpdate = (): AndromoteAppUpdate | null =>
    installation()?.app_update ?? null;
  const updating = () => andromoteUpdating(appUpdate());
  const updateInfo = () => installation()?.update || null;
  const selfUpdateSupported = () =>
    installation()?.capabilities?.self_update === true;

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
    } catch (error) {
      console.error(error);
      toast.error(t(failure));
    } finally {
      setBusy(false);
    }
  };

  const approve = () =>
    run(
      () => DevicesService.approveAndromote(options.baseUrl, options.deviceId),
      'devices.andromote.approved',
      'devices.andromote.approveFailed'
    );

  // Revoking an already revoked installation removes it, so a reinstalled
  // app (with a new enrollment secret) can request approval again.
  const removing = () => displayStatus() === 'revoked';

  const revoke = () => {
    const remove = removing();
    return run(
      () => DevicesService.revokeAndromote(options.baseUrl, options.deviceId),
      remove ? 'devices.andromote.removed' : 'devices.andromote.revoked',
      remove
        ? 'devices.andromote.removeFailed'
        : 'devices.andromote.revokeFailed'
    );
  };

  const endSession = () => {
    const current = session();
    if (!current) return Promise.resolve();
    return run(
      () =>
        DevicesService.endAndromoteSession(
          options.baseUrl,
          options.deviceId,
          current.id
        ),
      'devices.andromote.sessionEnded',
      'devices.andromote.endSessionFailed'
    );
  };

  const requestUpdate = async () => {
    setBusy(true);
    try {
      const next = await DevicesService.updateAndromote(
        options.baseUrl,
        options.deviceId
      );
      if (!disposed && next) setStatus(next);
      toast.success(t('devices.andromote.update.requested'));
    } catch (error) {
      console.error(error);
      const code = error instanceof Error ? error.message : '';
      toast.error(
        t(
          UPDATE_ERRORS.has(code)
            ? `devices.andromote.update.errors.${code}`
            : 'devices.andromote.update.requestFailed'
        )
      );
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const remoteUrl = () =>
    `${window.location.origin}/org/${encodeURIComponent(
      options.organizationId
    )}/devices/${encodeURIComponent(options.deviceId)}/andromote`;

  // Must run synchronously inside the click handler to avoid popup blockers;
  // the opened page creates the session itself.
  const openRemote = () => {
    const url = remoteUrl();
    if (options.openWindow) {
      options.openWindow(url);
      return;
    }
    const opened = window.open(url, '_blank');
    if (opened) {
      opened.opener = null;
    } else {
      toast.error(t('devices.andromote.popupBlocked'));
    }
  };

  const canAccess = () => options.canRemoteAccess;

  const canOpen = () =>
    options.canRemoteAccess &&
    displayStatus() === 'online' &&
    !busy() &&
    !updating();

  /** Why the update button is disabled, or null when it can be used. */
  const updateBlocker = (): string | null => {
    if (!options.canRemoteAccess) return 'noPermission';
    if (updating()) return 'updating';
    if (session()) return 'sessionOpen';
    if (displayStatus() !== 'online') return 'offline';
    if (busy()) return 'busy';
    return null;
  };

  const canApprove = () =>
    options.canRemoteAccess &&
    (displayStatus() === 'pending' || displayStatus() === 'revoked');

  const sessionUser = () => {
    const current = session();
    if (!current) return '';
    return (
      current.user_name ||
      current.user_email ||
      t('devices.andromote.unknownUser')
    );
  };

  return {
    canAccess,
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
    revoke,
    endSession,
    openRemote,
    canOpen,
    canApprove,
    sessionUser,
    appUpdate,
    updating,
    updateInfo,
    selfUpdateSupported,
    updateBlocker,
    requestUpdate,
  };
};

export type AndromoteController = ReturnType<typeof createAndromoteController>;

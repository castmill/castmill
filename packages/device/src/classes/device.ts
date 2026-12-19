import { EventEmitter } from 'eventemitter3';
import {
  DEFAULT_SERVERS,
  getDefaultServer,
  normalizeServerUrl,
  remoteOrigin,
  type DeviceServer,
} from './servers';
import { Channel as PhoenixChannel, Socket } from 'phoenix';
import {
  Player,
  Playlist,
  Renderer,
  Viewport,
  Layer,
  JsonPlaylist,
  JsonPlaylistItem,
  PlayerGlobals,
  VideoPlaybackControllerFactory,
  isDebugOverlayEnabled,
  createIdleEffect,
  type IdleEffect,
} from '@castmill/player';
import {
  ResourceManager,
  Cache,
  type CacheBackend,
  StorageIntegration,
  ItemType,
} from '@castmill/cache';
import {
  Machine,
  DeviceInfo,
  Timers,
  TimerEntry,
  WeekDay,
  isOrientation,
  TelemetryData,
  DeviceTelemetryData,
  CacheUsage,
  OsUpdateTarget,
  UpdateTarget,
  DisplaysLayout,
  WifiStatus,
  HardwareCapabilities,
} from '../interfaces/machine';
import { getCastmillIntro } from './intro';
import {
  detectHardwareCapabilities,
  mergeHardwareCapabilities,
} from './hardware-capabilities';
import idleLogo from '../assets/castmill-logo-transparent.png';
import { Channel, JsonChannel } from './channel';
import { Schema } from '../interfaces';
import { JsonMedia } from '../interfaces/json-media';
import {
  DeviceErrorReporter,
  DivLogger,
  Logger,
  NullLogger,
  WebSocketLogger,
} from './logger';
import { TimerManager } from './timer-manager';
import { OrientationManager } from './orientation';
import { ControlConnection, reconnectDelay } from './control-connection';
import { showDeviceToast } from './device-toast';
import { getWidgetTemplateMedias } from './template-medias';
import {
  AutomationDebugOverlay,
  AutomationEngine,
  AutomationRegistry,
  createDefaultRegistry,
  describeAutomations,
  DevicePlaybackHost,
  type AutomationsPayload,
  type DeviceAutomation,
  type DeviceRule,
} from '../automations';

// Castmill OS: how often the OS update status is checked (sent when it changes).
const OS_UPDATE_STATUS_INTERVAL = 1000 * 30;
// While an update is being installed or activated, and for a while after
// Castmill sent a new target: the dashboard shows the progress.
const OS_UPDATE_BUSY_INTERVAL = 1000 * 3;
const OS_UPDATE_WATCH_AFTER_TARGET = 1000 * 120;
// How often a Castmill OS device checks its PC's outputs and video walls:
// a change of layout is confirmed or undone within 90 seconds.
const DISPLAYS_REPORT_INTERVAL = 1000 * 10;
// Retries of an OS target the bridge rejected: 5 s doubling up to 5 min,
// 10 attempts (about half an hour).
const OS_UPDATE_RETRY_DELAY = 1000 * 5;
const OS_UPDATE_RETRY_MAX_DELAY = 1000 * 60 * 5;
const OS_UPDATE_RETRIES = 10;
const DEFAULT_MAX_LOGS = 100;
const DEFAULT_FETCH_TIMEOUT_MS = 5000;
const PROGRAMMING_LOOP_INTERVAL_MS = 5000;
// How long queueing a playlist waits for the fixed media of its widget
// templates (e.g. carousel photos on other hosts); the rest keeps caching.
const TEMPLATE_MEDIA_WAIT_MS = 10000;
// How often the idle effect checks for content, and how many checks in a row
// must find none before it shows. The delay bridges the short gaps while one
// playlist ends and the next one is queued.
const IDLE_CHECK_INTERVAL_MS = 1000;
const IDLE_EMPTY_CHECKS = 3;
/** Automations (clock occurrences) are refreshed at least daily. */
const AUTOMATIONS_REFRESH_MS = 24 * 60 * 60 * 1000;
const AUTOMATIONS_DEBUG_INTERVAL_MS = 1000;

/** Time a maintenance toast is visible before the action may reload the page. */
export const MAINTENANCE_TOAST_DELAY_MS = 1000;

/**
 * On-screen feedback for every maintenance action, whether it is triggered
 * from the device menu or the dashboard. Device-side text is English only.
 * New maintenance actions must add an entry here and run through
 * `runMaintenanceAction`.
 */
export const MAINTENANCE_TOASTS = {
  refresh: { start: 'Refreshing', failure: 'Refresh failed' },
  clearCache: { start: 'Clearing cache', failure: 'Clearing cache failed' },
  restart: { start: 'Restarting app', failure: 'Restart failed' },
  quit: { start: 'Quitting app', failure: 'Quit failed' },
  reboot: { start: 'Rebooting', failure: 'Reboot failed' },
  shutdown: { start: 'Shutting down', failure: 'Shutdown failed' },
  update: {
    start: 'Checking for app updates',
    failure: 'App update failed',
  },
  updateFirmware: {
    start: 'Checking for firmware updates',
    failure: 'Firmware update failed',
  },
  deviceRemoved: {
    start: 'Device removed, resetting',
    failure: 'Device reset failed',
  },
} as const;

export type MaintenanceAction = keyof typeof MAINTENANCE_TOASTS;

// Socket reconnection error types
const AUTH_ERROR_INVALID_DEVICE = 'invalid_device';
const AUTH_ERROR_UNAUTHORIZED = 'unauthorized';

// Exponential backoff for socket reconnection
// Returns delay in ms: 1s, 2s, 4s, 8s, …, capped at 60s
const getReconnectDelay = reconnectDelay;

// The pending registration this player asked for (POST /registrations): its
// id and secret let the player renew its pincode and listen for the claim on
// registration:<id>. Kept across reloads (best effort) so a reloaded player
// keeps its registration instead of waiting for it to lapse.
const REGISTRATION_STORAGE_KEY = 'castmill.registration';
// How often a player whose recovery is blocked asks again, plus jitter.
const RECOVERY_WATCH_INTERVAL_MS = 20_000;
const RECOVERY_WATCH_JITTER_MS = 5_000;

interface RegistrationGrant {
  hardwareId: string;
  id: string;
  secret: string;
}

const loadRegistrationGrant = (
  hardwareId: string
): RegistrationGrant | undefined => {
  try {
    const raw = window.localStorage?.getItem(REGISTRATION_STORAGE_KEY);
    const grant = raw ? JSON.parse(raw) : undefined;
    if (
      grant &&
      grant.hardwareId === hardwareId &&
      typeof grant.id === 'string' &&
      typeof grant.secret === 'string'
    ) {
      return grant as RegistrationGrant;
    }
  } catch {
    // Storage unavailable or corrupt: the player asks for a new registration.
  }
  return undefined;
};

const saveRegistrationGrant = (grant: RegistrationGrant | undefined) => {
  try {
    if (grant) {
      const sanitizedGrant = {
        hardwareId: grant.hardwareId,
        id: grant.id,
        secret: grant.secret,
      };
      window.localStorage?.setItem(
        REGISTRATION_STORAGE_KEY,
        JSON.stringify(sanitizedGrant)
      );
    } else {
      window.localStorage?.removeItem(REGISTRATION_STORAGE_KEY);
    }
  } catch {
    // Best effort.
  }
};

// The id and secret of a 201 from POST /registrations; older servers send
// neither.
const grantFromResponse = (
  hardwareId: string,
  data: any
): RegistrationGrant | undefined =>
  typeof data?.registration_id === 'string' &&
  typeof data?.registration_secret === 'string'
    ? {
        hardwareId,
        id: data.registration_id,
        secret: data.registration_secret,
      }
    : undefined;

// Seconds the server asks to wait (409 registration_in_use, 429), if any.
const retryAfterMs = async (response: Response) => {
  const body = await response.json().catch(() => ({}));
  const seconds = Number(
    body?.retry_after ?? response.headers?.get?.('retry-after')
  );
  return Number.isFinite(seconds) && seconds > 0
    ? Math.min(seconds, 300) * 1000
    : undefined;
};

const supportedDebugModes = ['remote', 'local', 'none'];

const getMonotonicNow = () =>
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();

/** Chromium's non-standard `performance.memory`, when exposed. */
const getHeapUsage = () => {
  const memory =
    typeof performance !== 'undefined'
      ? (
          performance as Performance & {
            memory?: { usedJSHeapSize?: number; jsHeapSizeLimit?: number };
          }
        ).memory
      : undefined;
  const usedBytes = memory?.usedJSHeapSize;
  const limitBytes = memory?.jsHeapSizeLimit;
  return typeof usedBytes === 'number' &&
    typeof limitBytes === 'number' &&
    limitBytes > 0
    ? { usedBytes, limitBytes }
    : undefined;
};

export enum Status {
  Registering = 'registering',
  RecoveryBlocked = 'recovery_blocked',
  Ready = 'ready', // Player is ready to play content, but may be offline
}

export type ServerConnectionStatus =
  | 'not-initialized'
  | 'connected'
  | 'disconnected';

/** The playlist the device is playing, and the channel scheduling it. */
export interface PlaybackInfo {
  playlist: string;
  /** Missing for automation content, which no channel schedules. */
  channel?: string;
}

export interface DeviceIdentity {
  id: string;
  name: string;
}

class RecoveryBlockedError extends Error {
  constructor() {
    super('Device recovery blocked for security reasons');
    this.name = 'RecoveryBlockedError';
  }
}

/**
 * Wraps a rejection value in an Error. Platform APIs such as SCAP reject with
 * plain `{ errorCode, errorText }` objects, so their text and code form the
 * message and the original value is kept as `cause`.
 */
export function toError(error: unknown): Error {
  if (error instanceof Error) return error;
  let message = String(error);
  if (error && typeof error === 'object') {
    const { errorText, errorCode } = error as {
      errorText?: unknown;
      errorCode?: unknown;
    };
    const parts = [errorText, errorCode].filter(
      (value) =>
        (typeof value === 'string' && value !== '') || typeof value === 'number'
    );
    if (parts.length) message = parts.join(' ');
  }
  const failure = new Error(message);
  (failure as Error & { cause?: unknown }).cause = error;
  return failure;
}

export interface DeviceMessage {
  resource: 'device' | 'channel' | 'playlist' | 'widget';
  action: 'update' | 'delete';
  data: any;
}

export interface DeviceCommand {
  command:
    | 'refresh'
    | 'clear_cache'
    | 'restart_app'
    | 'restart_device'
    | 'update_app'
    | 'update_firmware'
    | 'shutdown'
    | 'device_removed';
  /**
   * For `update_app` and `update_firmware`: the version to install, or none
   * when the update host has none for the device (see `UpdateTarget`).
   */
  target?: UpdateTarget | null;
}

export interface ChannelUpdatedMessage {
  event: string;
  channel_id: number;
  default_playlist_id: number | null;
}

export interface ChannelAddedMessage {
  event: string;
  channel: {
    id: number;
    name: string;
    timezone: string;
    default_playlist_id: number | null;
    entries: [];
  };
}

export interface ChannelRemovedMessage {
  event: string;
  channel_id: number;
}

export interface AutomationRunMessage {
  automation_id: number | string;
  rule: DeviceRule;
}

export interface PlaylistUpdatedMessage {
  event: string;
  playlist_id: number;
}

interface CachePage {
  page: number;
  page_size: number;
  type: ItemType;
}

interface CacheDeleteRequest {
  type: ItemType | 'all';
  urls: string[];
  ref?: string;
}

interface DeviceRequest {
  resource: 'cache' | 'telemetry' | 'timers';
  opts: CachePage & { ref: string };
}

interface DeviceSetRequest {
  resource: 'timers';
  timers: {
    on: Array<{ hours: number; minutes: number; weekDays: string[] }>;
    off: Array<{ hours: number; minutes: number; weekDays: string[] }>;
  };
  opts: { ref: string };
}

interface DeviceDeleteRequest {
  resource: 'cache';
  opts: CacheDeleteRequest & { ref: string };
}

interface Credentials {
  device: {
    id: string;
    name: string;
    token: string;
    organizationName?: string;
    networkName?: string;
  };
}

export interface ProgressEvent {
  step: number;
  totalSteps: number;
  percent: number;
  label: string;
}

const optionalId = (value: unknown) =>
  value === undefined || value === null ? null : String(value);

/**
 * Serializes the channel fields that affect scheduling. IDs are normalized to
 * strings because websocket events store them as strings while the REST API
 * returns numbers.
 */
const getChannelsSnapshot = (channels: Channel[]) =>
  JSON.stringify(
    channels.map(({ attrs }) => ({
      id: optionalId(attrs.id),
      timezone: attrs.timezone,
      default_playlist_id: optionalId(attrs.default_playlist_id),
      entries: (attrs.entries || []).map((entry) => ({
        start: entry.start,
        end: entry.end,
        playlist_id: optionalId(entry.playlist_id),
        repeat_weekly_until: entry.repeat_weekly_until ?? null,
      })),
    }))
  );

const toChannels = (rawChannels: unknown): Channel[] | undefined => {
  const data = (rawChannels as { data?: unknown } | undefined)?.data;
  if (!Array.isArray(data)) {
    return;
  }
  return data.map((channel: JsonChannel) => new Channel(channel));
};

/**
 * Castmill Device
 *
 * A device encapsulates all the logic needed to play content on a given device
 * remotely.
 *
 */
export class Device extends EventEmitter {
  private closing = false;
  // Pincode renewals since the registration channel last accepted a pincode,
  // to space them out when the server keeps refusing new ones.
  private pincodeRenewals = 0;
  // The id and secret of the registration whose pincode is shown.
  private registrationGrant?: RegistrationGrant;
  private readonly startedAt = getMonotonicNow();
  private connectedAt?: number;
  private maintenanceToastDelayMs = MAINTENANCE_TOAST_DELAY_MS;
  private cache: CacheBackend;
  private resourceManager?: ResourceManager;
  private contentQueue?: Playlist;
  /** Fingerprint of the JSON playlist each programming layer plays. */
  private programmingPlaylists = new WeakMap<Layer, string>();
  /** What each queued layer plays, for the menu's status. */
  private playbackSources = new WeakMap<Layer, PlaybackInfo>();
  private player?: Player;
  private channels: Channel[] = [];
  private channelIndex = 0;
  private channelGeneration = 0; // Incremented when channels change, used to invalidate in-flight operations
  private initialChannelsLoad?: Promise<void>;
  private channelSync?: Promise<void>;
  private channelSyncQueued = false;
  private logger: Logger = new Logger();
  private errorReporter: DeviceErrorReporter;
  private logDiv?: HTMLDivElement;
  private socket?: Socket;
  private controlConnection?: ControlConnection;
  private cancelLogin?: () => void;
  private timerManager: TimerManager;
  private playerContainer?: HTMLElement;
  private timerOffOverlay?: HTMLDivElement;
  private recoveryWatcherRunning = false;
  private orientationManager: OrientationManager;
  private renderer?: Renderer;
  private idleEffect?: IdleEffect;
  private idleTimer?: ReturnType<typeof setInterval>;
  private idleEmptyChecks = 0;
  private automationRegistry: AutomationRegistry;
  private automationEngine?: AutomationEngine;
  private automationPlayback?: DevicePlaybackHost;
  private automationsPayload?: AutomationsPayload;
  private automationsRefresh?: ReturnType<typeof setTimeout>;
  private automationsDebug?: AutomationDebugOverlay;
  private automationsDebugTimer?: ReturnType<typeof setInterval>;
  private osUpdateTarget?: OsUpdateTarget;
  private osUpdateRetry?: ReturnType<typeof setTimeout>;
  private stopOsUpdateReports?: () => void;
  private watchOsUpdate?: () => void;
  private stopDisplaysReports?: () => void;
  private stopCapabilityUpdates?: () => void;
  // The credentials whose device info was reported after logging in.
  private reportedCredentials?: Credentials;
  private automationsLoad?: Promise<void>;
  private automationsLoadQueued = false;
  private wakeProgramming?: () => void;

  // The base url is the url of the Castmill API. By default it is assumed that the API is
  // hosted at the same domain as this device and accessible through a relative path.
  // Hence, the default value is an empty string.
  private baseUrl = '';
  private fixedServer = false;

  public id?: string;
  public name?: string;
  public debugMode: 'remote' | 'local' | 'none' = 'none';

  constructor(
    private integration: Machine,
    private storageIntegration: StorageIntegration,
    private opts?: {
      cache?: {
        maxItems?: number;
      };
      cacheBackend?: CacheBackend;
      bypassMediaCache?: (url: string) => boolean;
      viewport?: Viewport;
      transport?: new (endpoint: string) => object;
      createVideoPlaybackController?: VideoPlaybackControllerFactory;
      /** Report an interrupted player session on the next startup. */
      reportUnexpectedExit?: boolean;
      /**
       * Automation sources and actions supported by this player. Defaults to
       * the clock source and the interrupt action.
       */
      automationRegistry?: AutomationRegistry;
      /**
       * Servers offered in the device menu. Defaults to `DEFAULT_SERVERS`;
       * the server marked `default` (or the first one) is used until another
       * is selected.
       */
      servers?: readonly DeviceServer[];
      /**
       * Set to false when the player decides the server itself (legacy
       * adapter), so the device menu does not offer server selection.
       */
      serverSelection?: boolean;
    }
  ) {
    super();
    this.automationRegistry =
      opts?.automationRegistry || createDefaultRegistry();

    this.logger.setLogger(new NullLogger());
    this.errorReporter = new DeviceErrorReporter(undefined, {
      trackSession: opts?.reportUnexpectedExit,
    });
    this.errorReporter.enableRuntimeCapture();
    this.orientationManager = new OrientationManager(this.integration, () => {
      if (this.opts?.viewport) this.renderer?.setViewport(this.opts.viewport);
    });

    this.timerManager = new TimerManager(this.integration, {
      onTurnOff: async () => {
        if (this.player) {
          await this.player.stop();
        }
        this.stopIdleEffect();
        this.showTimerOffOverlay();
      },
      onTurnOn: () => {
        this.hideTimerOffOverlay();
        location.reload();
      },
    });

    this.cache =
      opts?.cacheBackend ??
      new Cache(
        this.storageIntegration,
        'castmill-device',
        opts?.cache?.maxItems || 1000
      );

    //const intro = getCastmillIntro(this.resourceManager);
    //this.contentQueue.add(intro);
  }

  /**
   * @param baseUrl - A fixed server (the legacy adapter's embedding player
   * or the server hosting the player decides it). The menu then does not
   * offer server selection. Credentials saved for another server are removed
   * so they are never sent to this one.
   */
  async init(baseUrl?: string) {
    this.fixedServer = baseUrl !== undefined;
    if (baseUrl !== undefined) await this.pinServer(baseUrl);
    this.baseUrl = baseUrl ?? (await this.getBaseUrl());
    try {
      await this.orientationManager.restore();
    } catch (error) {
      this.logger.error(`Unable to restore device orientation: ${error}`);
      this.errorReporter.report({ category: 'runtime', error });
    }
  }

  // Every content layer must receive the platform's video playback
  // controller, e.g. the WebOS decoder budget only covers videos created
  // through it.
  getPlayerGlobals(): PlayerGlobals {
    return {
      target: 'poster',
      baseUrl: this.baseUrl,
      recoverStalledPlayback: true,
      reportError: (report) => this.errorReporter.report(report),
      createVideoPlaybackController: this.opts?.createVideoPlaybackController,
    };
  }

  getServerConnectionStatus(): ServerConnectionStatus {
    if (!this.socket) {
      return 'not-initialized';
    }

    return this.controlConnection?.isHealthy() ? 'connected' : 'disconnected';
  }

  async refreshIdentity(): Promise<DeviceIdentity> {
    const credentials = await this.getCredentials();
    if (!credentials) {
      throw new Error('Cannot refresh identity without device credentials');
    }

    const response = await fetch(
      `${this.baseUrl}/devices/${credentials.device.id}`,
      {
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${credentials.device.token}`,
        },
      }
    );

    if (!response.ok) {
      throw new Error(
        `Failed to refresh device identity: HTTP ${response.status}`
      );
    }

    const body = await response.json();
    const identity = body?.data;
    if (
      typeof identity?.id !== 'string' ||
      identity.id !== credentials.device.id ||
      typeof identity?.name !== 'string'
    ) {
      throw new Error('Invalid device identity response');
    }

    this.id = identity.id;
    this.name = identity.name;

    if (credentials.device.name !== identity.name) {
      await this.integration.storeCredentials(
        JSON.stringify({
          ...credentials,
          device: {
            ...credentials.device,
            name: identity.name,
          },
        })
      );
    }

    return {
      id: identity.id,
      name: identity.name,
    };
  }

  async start(el: HTMLElement, logDiv?: HTMLDivElement) {
    const credentials = await this.getCredentials();

    if (!credentials) {
      throw new Error('Invalid credentials');
    }

    const { device } = credentials;
    await this.errorReporter.init(device.id);

    this.resourceManager = new ResourceManager(this.cache, {
      authToken: device.token,
      authOrigins: [this.baseUrl],
      bypassMediaCache: this.opts?.bypassMediaCache,
    });

    await this.resourceManager.init();

    this.contentQueue = new Playlist(
      'content-queue',
      this.resourceManager,
      this.getPlayerGlobals()
    );

    this.initialChannelsLoad = this.fetchChannels(device.id, 1000).then(
      (channels) => {
        this.channels = channels || [];
      }
    );
    await this.initialChannelsLoad;

    this.emitProgress(4, 5, 'Loading channels');

    this.id = device.id;
    this.name = device.name;
    this.logDiv = logDiv;

    // TODO: Should be able to pass the logger to the renderer and the player.
    this.playerContainer = el;
    await this.orientationManager.ready();
    const content = this.orientationManager.attach(el);
    this.startIdleEffect(content);
    const renderer = new Renderer(content);
    this.renderer = renderer;
    this.player = new Player(
      this.contentQueue,
      renderer,
      this.opts?.viewport,
      this.errorReporter
    );

    let retireScheduled = false;
    this.player.on('time', () => {
      if (retireScheduled || !this.contentQueue || this.contentQueue.length < 2)
        return;
      retireScheduled = true;
      // Restart outside of the timer callback that is emitting.
      setTimeout(() => {
        retireScheduled = false;
        this.retireFinishedProgramming();
      }, 0);
    });

    this.startAutomations(device.id, content);

    this.emitProgress(5, 5, 'Starting player');

    this.emit('ready', device);
    // Start timer checks only if using software fallback
    if (!this.integration.setTimers) {
      this.timerManager.scheduleTimerChecks();
    }

    // this.player.play({ loop: true });

    /**
     * Since a device can have a lot of channels associated to it, as well as be subject to play content based on
     * events at any time, we will use a single player instance to play all the content, and a single playlist.
     * The playlist will be handled as a queue of content to be played. When an item of the playlist has been played
     * it will be removed from the playlist and the next item will be played. When only 1 item remains in the playlist,
     * a new item will be scheduled based on the next calendar.
     *
     */

    // Main loop. This loop will run until the device is stopped.
    while (!this.closing) {
      // Add next batch of items from the next calendar.
      // Play until only one item remains in the playlist or the device is stopped.
      if (
        this.contentQueue.length < 2 &&
        !this.automationPlayback?.interrupted
      ) {
        if (this.channels.length) {
          // Capture current generation to detect if channels change during async operations
          const currentGeneration = this.channelGeneration;

          const calendar = this.channels[this.channelIndex];
          const entry = calendar.getPlaylistAt(Date.now());
          if (entry) {
            const jsonPlaylist: JsonPlaylist | void =
              await this.resourceManager.getData(
                `${this.baseUrl}/devices/${device.id}/playlists/${entry.playlist}`,
                // A notification can arrive immediately after the last fetch.
                0
              );

            // Check if channels changed while we were fetching - if so, discard this content
            if (this.channelGeneration !== currentGeneration) {
              continue;
            }

            if (jsonPlaylist && this.isOnlyQueuedContent(jsonPlaylist)) {
              // The single queued layer already loops this content, so its
              // own transitions (including last -> first) run uninterrupted.
              // Changed content (e.g. a playlist_updated missed while offline)
              // is queued below and plays after the current pass.
            } else if (jsonPlaylist) {
              await this.cachePlaylistMedias(jsonPlaylist);

              // Check again after caching
              if (this.channelGeneration !== currentGeneration) {
                continue;
              }

              const enqueued = await this.enqueueProgramming(
                jsonPlaylist,
                currentGeneration,
                calendar.attrs.name
              );
              if (!enqueued) continue;
            }
          }

          // TODO: If there is no entry we should try with the next channel instead of
          // waiting for the next loop iteration.
          this.channelIndex = (this.channelIndex + 1) % this.channels.length;
        }
      }
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(done, PROGRAMMING_LOOP_INTERVAL_MS);
        function done() {
          clearTimeout(timeout);
          resolve();
        }
        this.wakeProgramming = done;
      });
      this.wakeProgramming = undefined;
    }
  }

  /**
   * Shows Castmill's idle effect instead of a blank screen while there is no
   * content to play: before the first playlist is ready, and when nothing is
   * scheduled. It sits below the player's layers and hides as soon as content
   * is queued.
   */
  private startIdleEffect(container: HTMLElement) {
    this.stopIdleEffect();
    const effect = createIdleEffect(document, { logoUrl: idleLogo });
    container.insertBefore(effect.el, container.firstChild);
    this.idleEffect = effect;
    this.idleEmptyChecks = IDLE_EMPTY_CHECKS;
    this.idleTimer = setInterval(
      () => this.updateIdleEffect(),
      IDLE_CHECK_INTERVAL_MS
    );
  }

  private updateIdleEffect() {
    if (!this.idleEffect) return;
    if (this.contentQueue && this.contentQueue.length > 0) {
      this.idleEmptyChecks = 0;
    } else if (this.idleEmptyChecks < IDLE_EMPTY_CHECKS) {
      this.idleEmptyChecks++;
    }
    this.idleEffect.setVisible(this.idleEmptyChecks >= IDLE_EMPTY_CHECKS);
  }

  private stopIdleEffect() {
    clearInterval(this.idleTimer);
    this.idleTimer = undefined;
    this.idleEffect?.destroy();
    this.idleEffect = undefined;
  }

  /**
   * Adds a playlist of normal programming to the content queue and plays it.
   * Content is discarded when the channels changed while it was prepared, or
   * while an automation interrupts playback.
   */
  private async enqueueProgramming(
    jsonPlaylist: JsonPlaylist,
    generation = this.channelGeneration,
    channel?: string
  ): Promise<boolean> {
    if (!this.resourceManager || !this.contentQueue || !this.player)
      return false;
    const layer = await Layer.fromPlaylist(
      jsonPlaylist,
      this.resourceManager,
      this.automationPlayback
        ? this.automationPlayback.programmingGlobals(jsonPlaylist, channel)
        : this.getPlayerGlobals()
    );

    // Final check before adding to queue
    if (
      this.channelGeneration !== generation ||
      this.automationPlayback?.interrupted ||
      !this.contentQueue ||
      !this.player
    ) {
      layer.unload?.();
      return false;
    }

    this.contentQueue.add(layer);
    this.programmingPlaylists.set(layer, JSON.stringify(jsonPlaylist));
    this.playbackSources.set(layer, {
      playlist: jsonPlaylist.name,
      channel,
    });
    this.updateIdleEffect();

    this.player.play({ loop: true });
    return true;
  }

  /**
   * Removes queued programming that finished its pass: once playback enters
   * a later layer, the layers before it are dropped and playback restarts on
   * the remaining queue at the same position. Otherwise the queue never
   * shrinks, so the device would alternate between old and new content
   * forever and stop fetching programming.
   */
  private retireFinishedProgramming() {
    const queue = this.contentQueue;
    const player = this.player;
    if (
      !queue ||
      !player ||
      queue.length < 2 ||
      this.automationPlayback?.interrupted
    ) {
      return;
    }
    const time = queue.time;
    const { index, start } = this.queuePosition(queue);
    if (index === 0) return;
    const retired = queue.layers.slice(0, index);
    if (!retired.every((layer) => this.programmingPlaylists.has(layer))) {
      return;
    }
    // Player.play() is ignored while playback runs, so stop first; the old
    // timer would otherwise overwrite the rebased time.
    player.stop();
    retired.forEach((layer) => {
      queue.remove(layer);
      this.programmingPlaylists.delete(layer);
      this.renderer?.discard(layer);
    });
    queue.time = Math.max(0, time - start);
    player.play({ loop: true });
    this.wakeProgramming?.();
  }

  /** The queued layer playing at the queue's time, and where it starts. */
  private queuePosition(queue: Playlist): { index: number; start: number } {
    let start = 0;
    let index = 0;
    for (; index < queue.length - 1; index++) {
      const end = start + queue.layers[index].duration();
      if (!(queue.time >= end)) break;
      start = end;
    }
    return { index, start };
  }

  /** The playlist being played and its channel, if anything plays. */
  getPlaybackInfo(): PlaybackInfo | undefined {
    const queue = this.contentQueue;
    if (!queue || queue.length === 0) return undefined;
    const layer = queue.layers[this.queuePosition(queue).index];
    return this.playbackSources.get(layer) ?? { playlist: layer.name };
  }

  /** Whether the only queued layer plays exactly this JSON playlist. */
  private isOnlyQueuedContent(jsonPlaylist: JsonPlaylist): boolean {
    const queue = this.contentQueue;
    if (!queue || queue.length !== 1) return false;
    const queued = this.programmingPlaylists.get(queue.layers[0]);
    return queued !== undefined && queued === JSON.stringify(jsonPlaylist);
  }

  private startAutomations(deviceId: string, container: HTMLElement) {
    this.automationPlayback = new DevicePlaybackHost({
      player: () => this.player,
      queue: () => this.contentQueue,
      loadPlaylist: (playlistId) => this.loadAutomationPlaylist(playlistId),
      createLayer: async (json, globals) => {
        const layer = await Layer.fromPlaylist(
          json,
          this.resourceManager!,
          globals
        );
        this.playbackSources.set(layer, { playlist: json.name });
        return layer;
      },
      playerGlobals: () => this.getPlayerGlobals(),
      clearPlayback: () => this.clearPlayback(),
      enqueueProgramming: (json, channel) =>
        this.enqueueProgramming(json, this.channelGeneration, channel),
      onContentQueued: () => this.updateIdleEffect(),
      rewindProgramming: (pendingPlaylists) => {
        if (!this.channels.length) return;
        this.channelIndex =
          (this.channelIndex - pendingPlaylists + this.channels.length) %
          this.channels.length;
      },
      wake: () => this.wakeProgramming?.(),
    });
    this.automationEngine = new AutomationEngine({
      registry: this.automationRegistry,
      host: this.automationPlayback,
      onRecord: (record) => {
        if (record.result.status !== 'running') return;
        this.logger.info(
          `Automation ${record.automationId} rule ${record.ruleId}: ${record.result.status}`
        );
      },
      onError: (error, record) => {
        this.logger.error(
          `Automation ${record.automationId} rule ${record.ruleId} failed: ${error}`
        );
        this.errorReporter.report({ category: 'runtime', error });
      },
    });
    this.automationsDebug = new AutomationDebugOverlay(container);
    this.automationsDebugTimer = setInterval(
      () => this.updateAutomationsDebug(),
      AUTOMATIONS_DEBUG_INTERVAL_MS
    );
    void this.refreshAutomations(deviceId, false);
  }

  private stopAutomations(final = false) {
    this.automationEngine?.dispose();
    this.automationPlayback?.dispose();
    clearTimeout(this.automationsRefresh);
    if (final) {
      clearInterval(this.automationsDebugTimer);
      this.automationsDebug?.hide();
    }
  }

  private updateAutomationsDebug() {
    const engine = this.automationEngine;
    if (!engine || !this.automationsDebug) return;
    this.automationsDebug.update(
      isDebugOverlayEnabled() &&
        (this.automationsPayload?.automations || []).length
        ? describeAutomations(engine.nextFiring(), engine.lastFiring())
        : undefined
    );
  }

  private automationsUrl(deviceId: string) {
    return `${this.baseUrl}/devices/${deviceId}/automations`;
  }

  /**
   * Loads the device's effective automations (cached for offline starts)
   * and restarts the engine with them. Like channel synchronizations, loads
   * run one at a time and a request made during a load queues another one.
   */
  private refreshAutomations(deviceId: string, fresh: boolean): Promise<void> {
    if (!this.automationEngine) return Promise.resolve();
    this.automationsLoadQueued = true;
    if (!this.automationsLoad) {
      this.automationsLoad = this.runAutomationLoads(deviceId, fresh).then(
        () => {
          this.automationsLoad = undefined;
        }
      );
    }
    return this.automationsLoad;
  }

  private async runAutomationLoads(deviceId: string, fresh: boolean) {
    while (this.automationsLoadQueued && !this.closing) {
      this.automationsLoadQueued = false;
      try {
        const url = this.automationsUrl(deviceId);
        const response = (await (fresh
          ? this.resourceManager?.getFreshData(url)
          : this.resourceManager?.getData(url, 1000))) as
          | { data?: AutomationsPayload }
          | undefined;
        // After a fresh request fails, the cached payload keeps running.
        if (response && response.data && !this.closing) {
          this.automationsPayload = response.data;
          this.automationEngine?.load(response.data);
        }
      } catch (error) {
        this.logger.error(`Unable to load automations: ${error}`);
        this.errorReporter.report({ category: 'network-sync', error });
      }
      fresh = true;
    }
    clearTimeout(this.automationsRefresh);
    if (!this.closing) {
      this.automationsRefresh = setTimeout(
        () => void this.refreshAutomations(deviceId, true),
        AUTOMATIONS_REFRESH_MS
      );
    }
  }

  private async loadAutomationPlaylist(playlistId: number | string) {
    if (!this.resourceManager || !this.id) return;
    const jsonPlaylist: JsonPlaylist | void =
      await this.resourceManager.getData(
        `${this.baseUrl}/devices/${this.id}/playlists/${playlistId}`,
        1000
      );
    if (jsonPlaylist) {
      await this.cachePlaylistMedias(jsonPlaylist);
    }
    return jsonPlaylist;
  }

  private runAutomationNow(message: AutomationRunMessage) {
    if (!message || !message.rule) return;
    const known = (this.automationsPayload?.automations || []).find(
      (automation) => String(automation.id) === String(message.automation_id)
    );
    const automation: DeviceAutomation = known || {
      id: message.automation_id,
      name: String(message.automation_id),
      rules: [message.rule],
    };
    this.automationEngine?.runNow(automation, message.rule);
  }

  private async fetchChannels(
    deviceId: string,
    freshness: number
  ): Promise<Channel[] | undefined> {
    const rawChannels = await this.resourceManager?.getData(
      this.channelsUrl(deviceId),
      freshness
    );
    return toChannels(rawChannels);
  }

  private channelsUrl(deviceId: string) {
    return `${this.baseUrl}/devices/${deviceId}/channels`;
  }

  /**
   * Reloads the channels from the server after the device channel (re)joins.
   * Channel events sent while the device was offline are lost, so playback
   * would otherwise keep using the channels loaded at startup (possibly from
   * the offline cache) until the next page reload.
   *
   * Synchronizations run one at a time. A request made while one is in flight
   * queues another fresh download once it finishes, so an older response can
   * never overwrite state applied by a newer channel event.
   */
  private syncChannels(deviceId: string): Promise<void> {
    if (!this.initialChannelsLoad) {
      return Promise.resolve();
    }

    this.channelSyncQueued = true;
    if (!this.channelSync) {
      this.channelSync = this.runChannelSyncs(deviceId);
    }
    return this.channelSync;
  }

  private async runChannelSyncs(deviceId: string) {
    try {
      while (this.channelSyncQueued) {
        this.channelSyncQueued = false;
        await this.syncChannelsOnce(deviceId);
      }
    } finally {
      this.channelSync = undefined;
    }
  }

  private async syncChannelsOnce(deviceId: string) {
    try {
      await this.initialChannelsLoad;
      const generation = this.channelGeneration;
      // Only a verified fresh response may replace the current channels; a
      // cached fallback could undo a change applied by a channel event.
      const channels = toChannels(
        await this.resourceManager?.getFreshData(this.channelsUrl(deviceId))
      );

      if (!channels) {
        return;
      }

      // A channel event changed playback while we were fetching, so this
      // response may predate it. Fetch again instead of applying it.
      if (generation !== this.channelGeneration) {
        this.channelSyncQueued = true;
        return;
      }

      if (
        getChannelsSnapshot(channels) === getChannelsSnapshot(this.channels)
      ) {
        return;
      }

      this.channels = channels;
      if (this.channelIndex >= this.channels.length) {
        this.channelIndex = 0;
      }
      this.resetPlaybackQueue();
      this.logger.info('Channels changed on server, playback queue reset');
    } catch (error) {
      this.logger.error(`Unable to synchronize channels: ${error}`);
      this.errorReporter.report({ category: 'network-sync', error });
    }
  }

  /**
   * Channel events only patch the in-memory channels. Refetch the channel list
   * so the cached copy (used for offline startup) matches the server, and pick
   * up details the event does not carry, such as a new channel's entries.
   */
  private refreshCachedChannels() {
    if (this.id) {
      void this.syncChannels(this.id);
    }
  }

  reportStartupError(error: unknown): void {
    const failure = toError(error);
    this.logger.error(
      `Device player failed to start: ${failure.stack || failure.message}`
    );
    this.errorReporter.report({ category: 'runtime', error: failure });
    this.emit('startup-error', failure);
  }

  async stop() {
    this.closing = true;
    this.controlConnection?.stop();
    this.cancelLogin?.();
    clearTimeout(this.osUpdateRetry);
    this.stopOsUpdateReports?.();
    this.stopDisplaysReports?.();
    this.stopCapabilityUpdates?.();
    this.stopCapabilityUpdates = undefined;
    this.reportedCredentials = undefined;
    this.stopAutomations(true);
    if (this.orientationChannel && this.orientationListenerRef !== undefined) {
      this.orientationChannel.off(
        'orientation_updated',
        this.orientationListenerRef
      );
    }
    await this.player?.stop();
    this.stopIdleEffect();
    await this.orientationManager.ready();
    this.orientationManager.dispose();
    this.player = undefined;
    await this.errorReporter.close();
  }

  /**
   * Get the credentials from the integration and validate them.
   * If the credentials are valid, return them.
   */
  async getCredentials(): Promise<Credentials | undefined> {
    const credentials = await this.integration.getCredentials();

    if (!credentials) {
      return;
    }

    try {
      const parsed = JSON.parse(credentials);
      // Validate the credentials
      if (
        parsed?.device &&
        parsed?.device?.id &&
        parsed?.device?.token &&
        parsed?.device?.name
      ) {
        return parsed;
      }
    } catch (error) {
      this.logger.error(`Unparseable credentials ${error}`);
    }
  }

  async hasCredentials(): Promise<boolean> {
    return !!(await this.getCredentials());
  }

  // TODO: We shall get medias both from options and from the data.
  // TODO: If the widget includes a playlist, we shall get the medias from the playlist recursively.
  private getWidgetMedias(
    schema: Schema,
    data: { [index: string]: any },
    opts: { context: string } = { context: 'default' }
  ): string[] {
    const str = 'medias|type:image';
    const regex = /([^|]+)\|([^|]+)/; // A regular expression to capture two groups separated by a pipe character

    // Find all the keys in the schema that are references to media.
    const mediaKeys = Object.keys(schema).filter((key) => {
      const field = schema[key];
      if (typeof field !== 'string' && field.type === 'ref') {
        const match = field.collection.match(regex);
        if (match) {
          const [, collection, filter] = match;
          return collection === 'medias';
        }
      }
    });

    // For each media key, get the media from the data, and specifically the file url for the given context.
    return mediaKeys
      .map((key) => {
        // We can assume that the data matches the schema and that the media is a valid reference.
        const media = data[key] as JsonMedia;

        const file = media?.files[opts.context];
        return file?.uri;
      })
      .filter((uri) => typeof uri !== 'undefined') as string[];
  }

  /**
   * Caches the media of a playlist before it is queued: the media of the item
   * options, and for a bounded time the fixed media of the widget templates.
   */
  private async cachePlaylistMedias(playlist: JsonPlaylist) {
    const options: string[] = [];
    const templates: string[] = [];
    const add = (list: string[], url: string) => {
      if (options.indexOf(url) === -1 && templates.indexOf(url) === -1) {
        list.push(url);
      }
    };
    playlist.items.forEach((item: JsonPlaylistItem) => {
      const widget = item.widget;
      if (widget.options_schema) {
        this.getWidgetMedias(
          widget.options_schema,
          item.config.options
        ).forEach((url) => add(options, url));
      }
      getWidgetTemplateMedias(widget, this.baseUrl).forEach((url) =>
        add(templates, url)
      );
    });

    // Template media are also cached when shown, so a slow host must not
    // keep the playlist from starting.
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const templateMedias = Promise.race([
      this.cacheMedias(templates).catch((error) => {
        this.logger.error(`Unable to cache widget media: ${error}`);
      }),
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, TEMPLATE_MEDIA_WAIT_MS);
      }),
    ]);
    try {
      await Promise.all([this.cacheMedias(options), templateMedias]);
    } finally {
      clearTimeout(timeout);
    }
  }

  private cacheMedias(medias: string[]) {
    return Promise.all(
      medias.map((url) => this.resourceManager?.cacheMedia(url))
    );
  }

  private async requestPincode(hardwareId: string): Promise<string> {
    this.emitProgress(2, 3, 'Connecting to server');

    const location = await this.integration.getLocation!();
    const timezone = await this.integration.getTimezone!();

    // Retry loop: keep trying to reach the server with exponential backoff
    let tries = 0;
    let recovered = false;
    while (!this.closing && !recovered) {
      // The registration this player already has, if any: presenting it
      // renews its pincode. Without it, a registration that is still kept
      // alive can't be replaced (409) until it lapses.
      const grant = loadRegistrationGrant(hardwareId);
      let waitMs: number | undefined;
      try {
        const pincodeResponse = await fetch(`${this.baseUrl}/registrations`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            hardware_id: hardwareId,
            location,
            timezone,
            registration_id: grant?.id,
            registration_secret: grant?.secret,
          }),
        });

        if (pincodeResponse.status === 201) {
          const { data } = await pincodeResponse.json();
          this.registrationGrant = grantFromResponse(hardwareId, data);
          saveRegistrationGrant(this.registrationGrant);
          return data.pincode;
        } else if (pincodeResponse.status === 200) {
          // Device was already registered, and we got the token to recover it.
          const { data } = await pincodeResponse.json();

          const credentials = {
            device: {
              id: data.id,
              name: data.name,
              token: data.token,
              organizationName: data.organization_name,
              networkName: data.network_name,
            },
          };
          await this.integration.storeCredentials!(JSON.stringify(credentials));
          saveRegistrationGrant(undefined);

          // Refresh the page to initialize the player with the new credentials.
          window.location.reload();

          // Mark as recovered so the retry loop is not re-entered.
          // In production the page reload above destroys this context.
          // In environments where reload is a no-op (e.g. tests), the loop
          // below keeps waiting until the device is closed, preventing
          // another POST /registrations call that would overwrite the
          // recovered credentials with a new pincode.
          recovered = true;
        } else if (pincodeResponse.status === 403) {
          const body = await pincodeResponse.json().catch(() => ({}));

          if (body?.error_code === 'recovery_blocked') {
            throw new RecoveryBlockedError();
          }

          throw new Error(`Invalid status ${pincodeResponse.status}`);
        } else if (
          pincodeResponse.status === 409 ||
          pincodeResponse.status === 429
        ) {
          // 409: another player (or this one before a reload that lost its
          // registration) still shows a pincode for this hardware id.
          // 429: too many requests from this network.
          waitMs = await retryAfterMs(pincodeResponse);
          if (pincodeResponse.status === 409 && grant) {
            // The stored registration is not the live one.
            saveRegistrationGrant(undefined);
          }
          throw new Error(`Invalid status ${pincodeResponse.status}`);
        } else {
          throw new Error(`Invalid status ${pincodeResponse.status}`);
        }
      } catch (error) {
        if (error instanceof RecoveryBlockedError) {
          throw error;
        }

        tries++;
        const delay =
          waitMs !== undefined
            ? waitMs + Math.floor(Math.random() * 1000)
            : getReconnectDelay(tries);
        this.logger.info(
          `Failed to request pincode: ${error}. Retrying in ${delay / 1000}s...`
        );
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }

    if (recovered) {
      // Wait for the page reload to complete.  In production the reload
      // destroys this execution context before the first iteration runs.
      // In environments where reload does not terminate execution (e.g.
      // tests), we idle here until the device is closed so that we never
      // return a pincode or re-enter the registration flow.
      while (!this.closing) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }

    throw new Error('Pincode request cancelled: device is closing');
  }

  /**
   * Follows the machine's maintenance actions that become available after
   * startup (e.g. once root is granted): the on-device menu is told with a
   * "capabilities" event, and a logged-in device reports them to the server.
   */
  private watchCapabilities() {
    if (this.stopCapabilityUpdates) return;
    this.stopCapabilityUpdates = this.integration.onCapabilitiesChange?.(() => {
      this.emit('capabilities', this.getCapabilities());
      if (this.reportedCredentials) {
        void this.updateDeviceInfo(this.reportedCredentials);
      }
    });
  }

  private emitProgress(step: number, totalSteps: number, label: string) {
    const percent = Math.round((step / totalSteps) * 100);
    this.emit('progress', {
      step,
      totalSteps,
      percent,
      label,
    } as ProgressEvent);
  }

  async loginOrRegister(): Promise<{ status: Status; pincode?: string }> {
    // Castmill OS: the app has started, registered or not. This tells the
    // OS that a display layout on trial works (castmill-os ADR-0013).
    void this.integration.getDisplays?.().catch(() => undefined);
    this.watchCapabilities();

    // Get the hardware id of this device.
    const hardwareId = await this.integration.getMachineGUID();

    // Check if this device is registered by getting the credentials from the local storage (if they exist).
    let credentials = await this.getCredentials();

    this.emitProgress(1, credentials ? 5 : 3, 'Identifying device');

    if (credentials) {
      // Set device id and name early so they're available even if start() isn't called (e.g. timer-off)
      this.id = credentials.device.id;
      this.name = credentials.device.name;
      await this.errorReporter.init(credentials.device.id);

      // Start login in the background so the player can begin playing cached
      // content immediately, even when the device is offline.
      this.login(credentials, hardwareId)
        .then(() => {
          this.reportedCredentials = credentials;
          void this.updateDeviceInfo(credentials);
        })
        .catch((error) => this.handleLoginError(error));

      return { status: Status.Ready };
    } else {
      try {
        const pincode = await this.register(hardwareId);
        return { status: Status.Registering, pincode };
      } catch (error) {
        if (error instanceof RecoveryBlockedError) {
          this.startRecoveryBlockedWatcher(hardwareId);
          return { status: Status.RecoveryBlocked };
        }

        throw error;
      }
    }
  }

  private async startRecoveryBlockedWatcher(hardwareId: string) {
    if (this.recoveryWatcherRunning) {
      return;
    }

    this.recoveryWatcherRunning = true;

    try {
      while (!this.closing) {
        try {
          const location = await this.integration.getLocation!();
          const timezone = await this.integration.getTimezone!();

          const grant = loadRegistrationGrant(hardwareId);
          const response = await fetch(`${this.baseUrl}/registrations`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              hardware_id: hardwareId,
              location,
              timezone,
              registration_id: grant?.id,
              registration_secret: grant?.secret,
            }),
          });

          if (response.status === 200) {
            const { data } = await response.json();
            const credentials = {
              device: {
                id: data.id,
                name: data.name,
                token: data.token,
              },
            };

            await this.integration.storeCredentials!(
              JSON.stringify(credentials)
            );
            saveRegistrationGrant(undefined);
            window.location.reload();
            return;
          }

          if (response.status === 201) {
            // Device moved back to regular registration flow. Keep the
            // registration, so the reloaded player renews it instead of
            // waiting for it to lapse.
            const { data } = await response.json().catch(() => ({}));
            saveRegistrationGrant(grantFromResponse(hardwareId, data));
            window.location.reload();
            return;
          }

          if (response.status !== 403) {
            this.logger.info(
              `Unexpected status while waiting for recovery eligibility: ${response.status}`
            );
          }
        } catch (error) {
          this.logger.info(`Recovery eligibility check failed: ${error}`);
        }

        // Recovery takes an owner's action; spread the requests of many
        // waiting screens behind one network.
        await new Promise((resolve) =>
          setTimeout(
            resolve,
            RECOVERY_WATCH_INTERVAL_MS +
              Math.floor(Math.random() * RECOVERY_WATCH_JITTER_MS)
          )
        );
      }
    } finally {
      this.recoveryWatcherRunning = false;
    }
  }

  get socketEndpoint() {
    return `${this.baseUrl.replace('http', 'ws')}/socket`;
  }

  async register(hardwareId: string) {
    const pincode = await this.requestPincode(hardwareId);

    this.emitProgress(3, 3, 'Preparing registration');

    // No credentials in the socket URL: the channel join authenticates.
    let socket = new Socket(this.socketEndpoint, {
      transport: this.opts?.transport,
      reconnectAfterMs: getReconnectDelay,
      rejoinAfterMs: getReconnectDelay,
    });

    socket.connect();

    this.joinRegistration(socket, hardwareId, pincode);

    return pincode;
  }

  /**
   * Listens for the device to be registered with `pincode`. The server keeps
   * the pincode valid while the device listens; when it no longer accepts it
   * (too old, or replaced), the device shows a new one.
   */
  private joinRegistration(
    socket: Socket,
    hardwareId: string,
    pincode: string
  ) {
    // Join the channel to listen for the device to be registered.
    // `renews`: this player fetches a new pincode on "registration:expired",
    // so the server may retire old ones. With a registration id and secret
    // (servers since registration secrets), the claim goes to a topic only
    // this player knows; older servers only have the hardware id topic.
    const grant = this.registrationGrant;
    const channel = grant
      ? socket.channel(`registration:${grant.id}`, {
          secret: grant.secret,
          renews: true,
        })
      : socket.channel(`register:${hardwareId}`, {
          pincode,
          renews: true,
        });

    let renewing = false;
    const renew = () => {
      if (renewing || this.closing) return;
      renewing = true;
      // Stops rejoining with a pincode the server refuses.
      channel.leave();
      void this.renewPincode(socket, hardwareId);
    };

    channel
      .join()
      .receive('ok', (resp) => {
        this.pincodeRenewals = 0;
        // Do not show the pincode until this is done
        this.logger.info(`Joined successfully ${resp}`);
      })
      .receive('error', (resp) => {
        this.logger.error(`Unable to join ${JSON.stringify(resp)}`);
        // The pincode was claimed, replaced or removed while the device was
        // away: ask for a new one (or for the credentials, if claimed).
        if (resp?.reason === 'unauthorized') renew();
      })
      .receive('timeout', () => {
        this.logger.info(
          'Registration channel join timeout, waiting for connection...'
        );
      });

    // The server stopped keeping this pincode valid.
    channel.on('registration:expired', renew);

    channel.on('device:registered', async (payload) => {
      this.logger.info('Device registered');

      const normalizedCredentials: Credentials = {
        device: {
          id: payload.device.id,
          name: payload.device.name,
          token: payload.device.token,
          organizationName: payload.device.organizationName,
          networkName: payload.device.networkName,
        },
      };

      // Store token in local storage as credentials.
      await this.integration.storeCredentials!(
        JSON.stringify(normalizedCredentials)
      );
      saveRegistrationGrant(undefined);

      // Refresh the page to initialize the player with the new credentials.
      window.location.reload();
    });
  }

  private async renewPincode(socket: Socket, hardwareId: string) {
    try {
      // The first renewal is immediate; back-to-back ones (a new pincode
      // refused again, e.g. two screens sharing a hardware id) back off.
      const renewals = ++this.pincodeRenewals;
      if (renewals > 1) {
        const delay = getReconnectDelay(renewals - 1);
        this.logger.info(`Renewing the pincode in ${delay / 1000}s`);
        await new Promise((resolve) => setTimeout(resolve, delay));
        if (this.closing) return;
      }
      const pincode = await this.requestPincode(hardwareId);
      this.logger.info('Showing a new registration pincode');
      this.emit('pincode', pincode);
      this.joinRegistration(socket, hardwareId, pincode);
    } catch (error) {
      // The reload shows the recovery blocked screen.
      if (error instanceof RecoveryBlockedError) {
        window.location.reload();
        return;
      }
      if (this.closing) return;
      // Anything else (e.g. the location or timezone lookup failing): the
      // old pincode is already retired, so try again with the same backoff
      // rather than leave it on screen.
      this.logger.error(`Pincode renewal failed, retrying: ${error}`);
      void this.renewPincode(socket, hardwareId);
    }
  }

  async login(credentials: Credentials, hardwareId: string) {
    if (this.closing) throw new Error('Cannot login while device is closing');
    const { device } = credentials;
    this.controlConnection?.stop();
    this.cancelLogin?.();
    this.emitProgress(2, 5, 'Connecting to server');

    return new Promise<PhoenixChannel>((resolve, reject) => {
      let settled = false;
      this.cancelLogin = () => {
        if (!settled) {
          settled = true;
          reject(
            new Error(
              'Login cancelled because device is closing or reconnecting'
            )
          );
        }
      };
      this.controlConnection = new ControlConnection({
        deviceId: device.id,
        token: device.token,
        createSocket: () =>
          (this.socket = new Socket(this.socketEndpoint, {
            // Ignored by current servers (the channel join authenticates the
            // device); servers before that need them.
            params: { device_id: device.id, hardware_id: hardwareId },
            transport: this.opts?.transport,
            reconnectAfterMs: getReconnectDelay,
            rejoinAfterMs: getReconnectDelay,
          })),
        onJoined: (channel, response, fresh) => {
          if (this.closing) return;
          this.connectedAt = getMonotonicNow();
          if (fresh) {
            this.initListeners(channel);
            if (this.debugMode === 'remote') this.setLogMode('remote');
          }
          this.errorReporter.attach(channel);
          this.initOsUpdateReports(channel);
          this.initDisplaysReports(channel);
          if (response.orientation !== undefined) {
            void this.applyOrientation(response.orientation, channel);
          }
          void this.syncChannels(device.id);
          void this.refreshAutomations(device.id, true);
          if (!settled) {
            settled = true;
            this.emitProgress(3, 5, 'Authenticating');
            resolve(channel);
          }
        },
        onDisconnected: () => {
          this.errorReporter.detach();
          this.stopOsUpdateReports?.();
          this.stopDisplaysReports?.();
        },
        onRecovery: (durationMs, attempts, channel) => {
          this.errorReporter.attach(channel);
          // onDisconnected stopped them, and a recovery without a new join
          // doesn't start them again.
          this.initOsUpdateReports(channel);
          this.initDisplaysReports(channel);
          this.errorReporter.report({
            category: 'network-sync',
            code: 'control_connection_recovered',
            error: `Control connection recovered after ${durationMs} ms disconnected; ${attempts} watchdog reconnect attempts`,
          });
        },
        onFatal: (reason) => {
          this.stopOsUpdateReports?.();
          this.stopDisplaysReports?.();
          if (!settled) {
            settled = true;
            reject(reason);
          } else {
            void this.handleLoginError(reason).catch((error) => {
              this.errorReporter.report({ category: 'network-sync', error });
            });
          }
        },
        onError: (error) => {
          this.logger.error(`Unable to connect control channel: ${error}`);
          this.errorReporter.report({ category: 'network-sync', error });
        },
      });
      this.controlConnection.start();
    });
  }

  private async handleLoginError(error: unknown) {
    if (
      error === AUTH_ERROR_INVALID_DEVICE ||
      error === AUTH_ERROR_UNAUTHORIZED
    ) {
      this.closing = true;
      this.controlConnection?.stop();
      await this.integration.removeCredentials();
      await this.orientationManager.ready();
      await this.integration.setSetting('ORIENTATION', '0');
      window.location.reload();
    } else {
      this.logger.error(`Unable to login ${error}`);
      this.errorReporter.report({ category: 'network-sync', error });
    }
  }

  private resetPlaybackQueue() {
    if (this.automationPlayback?.interrupted) {
      // Keep the interruption; programming restarts fresh after it.
      this.channelGeneration++;
      this.automationPlayback.invalidateResume();
      return;
    }
    this.clearPlayback();
  }

  private clearPlayback() {
    this.channelGeneration++;
    const currentLayer = this.player?.getCurrentLayer?.();
    this.player?.clear();

    if (this.contentQueue) {
      while (this.contentQueue.length > 0) {
        const layer = this.contentQueue.layers[0];
        this.contentQueue.remove(layer);
        if (layer !== currentLayer) {
          layer.unload?.();
        }
      }
      this.contentQueue.time = 0;
    }
  }

  private initListeners(channel: PhoenixChannel) {
    this.deviceChannel = channel;
    this.initOrientationListener(channel);
    channel.on('command', async (payload: DeviceCommand) => {
      switch (payload.command) {
        case 'refresh':
          await this.refresh();
          break;
        case 'clear_cache':
          await this.clearCache();
          break;
        case 'restart_app':
          void this.restart();
          break;
        case 'restart_device':
          void this.reboot();
          break;
        case 'update_app':
          void this.update(payload.target ?? null);
          break;
        case 'update_firmware':
          void this.updateFirmware(payload.target ?? null);
          break;
        case 'shutdown':
          void this.shutdown();
          break;
        case 'device_removed':
          // Device has been deleted from the dashboard
          // Clear credentials and cached data, then reload to show registration page
          this.closing = true;
          this.controlConnection?.stop();
          this.cancelLogin?.();
          await this.runMaintenanceAction('deviceRemoved', async () => {
            await this.integration.removeCredentials();
            await this.orientationManager.ready();
            await this.integration.setSetting('ORIENTATION', '0');
            await this.cache.clean();
            location.reload();
          });
          break;
      }
    });

    channel.on('get', async (payload: DeviceRequest) => {
      const { resource, opts } = payload;
      switch (resource) {
        case 'cache':
          const page = await this.getCache(opts);
          channel.push('res:get', { page, ref: opts.ref });
          break;
        case 'telemetry':
          const telemetry = await this.getTelemetry();
          channel.push('res:get', { telemetry, ref: opts.ref });
          break;
        case 'timers':
          const timers = await this.getTimers();
          channel.push('res:get', { timers, ref: opts.ref });
          break;
      }
    });

    channel.on('set', async (payload: DeviceSetRequest) => {
      const { resource, timers, opts } = payload;
      switch (resource) {
        case 'timers':
          try {
            // Idempotency check: skip if timers haven't changed
            const currentTimers = await this.getTimers();
            const normalize = (t: Timers) =>
              JSON.stringify({
                on: [...t.on].sort(
                  (a, b) => a.hours - b.hours || a.minutes - b.minutes
                ),
                off: [...t.off].sort(
                  (a, b) => a.hours - b.hours || a.minutes - b.minutes
                ),
              });

            if (normalize(timers as Timers) === normalize(currentTimers)) {
              console.log('[Device] Timers unchanged, skipping update');
              channel.push('res:set', { success: true, ref: opts.ref });
            } else {
              // Send ack before reload to avoid WebSocket timeout
              channel.push('res:set', { success: true, ref: opts.ref });
              await this.setTimers(timers as Timers);
            }
          } catch (error) {
            channel.push('res:set', { success: false, ref: opts.ref });
          }
          break;
      }
    });

    channel.on('delete', async (payload: DeviceDeleteRequest) => {
      const { resource, opts } = payload;
      switch (resource) {
        case 'cache': {
          const clearAll = opts.type === 'all';
          const deleteAndRespond = async () => {
            const result = await this.deleteCache(opts);
            if (!result.success && clearAll) {
              showDeviceToast(MAINTENANCE_TOASTS.clearCache.failure);
            }
            const response = channel.push('res:delete', {
              result,
              ref: opts.ref,
            });
            if (result.success && clearAll) {
              this.reloadAfterAcknowledgement(response);
            }
          };
          if (clearAll) {
            await this.runMaintenanceAction('clearCache', deleteAndRespond);
          } else {
            await deleteAndRespond();
          }
          break;
        }
      }
    });

    channel.on('update', async (data: DeviceMessage) => {
      switch (data.resource) {
        case 'device':
          break;
        case 'channel':
          // We could just mark the channel as dirty (in the resource manager), as we do not know
          // when the channel would be used.
          break;
        case 'playlist':
          // We could mark the playlist as dirty (in the resource manager), as we do not know
          // when or even if the playlist will be used.
          break;
        case 'widget':
          break;
      }
    });

    // Handle channel updates (e.g., when default playlist changes)
    channel.on('channel_updated', async (message: ChannelUpdatedMessage) => {
      this.logger.info(
        `Channel ${message.channel_id} updated, default playlist: ${message.default_playlist_id}`
      );

      // Find the channel that was updated
      const updatedChannelIndex = this.channels.findIndex(
        (ch) => String(ch.attrs.id) === String(message.channel_id)
      );
      if (updatedChannelIndex !== -1) {
        const updatedChannel = this.channels[updatedChannelIndex];
        const defaultPlaylistId =
          message.default_playlist_id === null
            ? undefined
            : String(message.default_playlist_id);

        if (updatedChannel.attrs.default_playlist_id === defaultPlaylistId) {
          return;
        }

        updatedChannel.attrs.default_playlist_id = defaultPlaylistId;
        this.channelIndex = updatedChannelIndex;
        this.resetPlaybackQueue();
        this.logger.info(
          'Channel default playlist updated, playback queue reset'
        );
        this.refreshCachedChannels();
      }
    });

    // Handle channel added to device
    channel.on('channel_added', async (message: ChannelAddedMessage) => {
      this.logger.info(
        `Channel ${message.channel.id} (${message.channel.name}) added to device`
      );

      // Create a new Channel instance and add it to the channels list
      const newChannel = new Channel({
        id: String(message.channel.id),
        name: message.channel.name,
        description: undefined,
        timezone: message.channel.timezone,
        default_playlist_id: message.channel.default_playlist_id
          ? String(message.channel.default_playlist_id)
          : undefined,
        entries: [],
      });

      this.channels.push(newChannel);
      this.logger.info(`Device now has ${this.channels.length} channel(s)`);

      this.resetPlaybackQueue();
      this.refreshCachedChannels();
    });

    // Handle channel removed from device
    channel.on('channel_removed', async (message: ChannelRemovedMessage) => {
      this.logger.info(`Channel ${message.channel_id} removed from device`);

      // Find and remove the channel from the channels list
      // Compare as strings to handle both string and number IDs
      const channelIdToRemove = String(message.channel_id);
      const channelIndex = this.channels.findIndex(
        (ch) => String(ch.attrs.id) === channelIdToRemove
      );

      if (channelIndex !== -1) {
        this.channels.splice(channelIndex, 1);

        // Reset channel index if needed to prevent out-of-bounds access
        if (this.channelIndex >= this.channels.length) {
          this.channelIndex = 0;
        }

        this.logger.info(`Device now has ${this.channels.length} channel(s)`);
        this.resetPlaybackQueue();
        this.refreshCachedChannels();
      }
    });

    channel.on('playlist_updated', async (message: PlaylistUpdatedMessage) => {
      this.logger.info(`Playlist ${message.playlist_id} updated`);
      this.resetPlaybackQueue();
      this.wakeProgramming?.();
    });

    channel.on('automations_updated', () => {
      this.logger.info('Automations updated');
      if (this.id) void this.refreshAutomations(this.id, true);
    });

    channel.on('automation_run', (message: AutomationRunMessage) => {
      this.runAutomationNow(message);
    });

    // Castmill OS: the OS version Castmill chose for this device.
    channel.on('os_update', (target: OsUpdateTarget) => {
      this.setOsUpdate(target);
    });

    // Castmill OS: the video walls of this PC, and numbers on its screens.
    // The OS answers for a refused layout (another PC, an older revision,
    // an invalid wall); its next report tells Castmill what runs.
    channel.on('displays', (layout: DisplaysLayout) => {
      this.integration.setDisplays?.(layout)?.catch((error) => {
        this.logger.error(`Unable to set the display layout: ${error}`);
        // A revision the OS already has is no news (it is sent again after
        // a reconnect). Anything else is why the layout wasn't taken, for
        // the dashboard's Screens section.
        const reason = String(error?.message ?? error).replace(
          /^.*set_displays: /,
          ''
        );
        if (this.closing || /is not newer than/.test(reason)) return;
        channel.push('displays:error', {
          revision: layout.revision,
          error: reason,
        });
      });
    });
    channel.on('identify', (message: { outputs?: Record<string, number> }) => {
      if (!message?.outputs) return;
      this.integration.identifyDisplays?.(message.outputs)?.catch((error) => {
        this.logger.error(`Unable to identify the displays: ${error}`);
      });
    });
  }

  /**
   * Hands the OS target to the bridge. The server only sends it again after
   * a reconnect or a change, so a rejected handoff is retried with backoff
   * (the agent may be restarting); a newer target replaces a pending retry.
   */
  private setOsUpdate(target: OsUpdateTarget, attempt = 0) {
    clearTimeout(this.osUpdateRetry);
    this.osUpdateRetry = undefined;
    this.osUpdateTarget = target;
    const pending = this.integration.setOsUpdate?.(target);
    if (!pending) return;
    // What the OS makes of it (installing, failed, ...) should reach the
    // dashboard within seconds.
    void pending.then(() => this.watchOsUpdate?.()).catch(() => undefined);
    pending.catch((error) => {
      this.logger.error(`Unable to set the OS update: ${error}`);
      if (
        this.closing ||
        this.osUpdateTarget !== target ||
        attempt + 1 >= OS_UPDATE_RETRIES
      ) {
        return;
      }
      const delay = Math.min(
        OS_UPDATE_RETRY_DELAY * 2 ** attempt,
        OS_UPDATE_RETRY_MAX_DELAY
      );
      this.osUpdateRetry = setTimeout(
        () => this.setOsUpdate(target, attempt + 1),
        delay
      );
    });
  }

  /**
   * Wi-Fi of the device for the menu; undefined when the platform has no
   * Wi-Fi support or the device has no Wi-Fi.
   */
  async getWifiStatus(): Promise<WifiStatus | undefined> {
    try {
      const status = await this.integration.getWifiStatus?.();
      return status?.available ? status : undefined;
    } catch {
      return undefined;
    }
  }

  /** Joins a Wi-Fi network; rejects with the platform's reason. */
  async connectWifi(ssid: string, psk: string, hidden = false): Promise<void> {
    if (!this.integration.connectWifi) {
      throw new Error('This player cannot change the Wi-Fi.');
    }
    await this.integration.connectWifi(ssid, psk, hidden);
  }

  /**
   * Platform telemetry plus player and cache statistics, which are available
   * on every platform. A failing platform reading does not hide the rest.
   */
  async getTelemetry(): Promise<DeviceTelemetryData> {
    let platform: TelemetryData = {};
    try {
      platform = (await this.integration.getTelemetry?.()) ?? {};
    } catch (error) {
      this.logger.error(`Unable to read platform telemetry: ${error}`);
    }

    const now = getMonotonicNow();
    const player: NonNullable<DeviceTelemetryData['player']> = {
      uptimeSeconds: Math.floor((now - this.startedAt) / 1000),
    };
    if (this.connectedAt !== undefined) {
      player.connectedSeconds = Math.floor((now - this.connectedAt) / 1000);
    }
    const heap = getHeapUsage();
    if (heap) player.heap = heap;

    const telemetry: DeviceTelemetryData = { ...platform, player };
    try {
      telemetry.cache = await this.getCacheUsage();
    } catch (error) {
      this.logger.error(`Unable to read cache usage: ${error}`);
    }
    return telemetry;
  }

  private async getCacheUsage(): Promise<
    NonNullable<DeviceTelemetryData['cache']>
  > {
    // One aggregate per type from the cache backend: consistent totals even
    // when items are read or reordered while telemetry is collected.
    const usage = (type: ItemType): Promise<CacheUsage> =>
      this.cache.usage(type);
    const [code, data, media] = await Promise.all([
      usage(ItemType.Code),
      usage(ItemType.Data),
      usage(ItemType.Media),
    ]);
    return {
      items: code.items + data.items + media.items,
      bytes: code.bytes + data.bytes + media.bytes,
      types: { code, data, media },
    };
  }

  private async getCache({ page, page_size: perPage, type }: CachePage) {
    const data = await this.cache.list(type, (page - 1) * perPage, perPage);
    const count = await this.cache.count(type);

    return { data, count };
  }

  private async deleteCache({ type, urls }: CacheDeleteRequest) {
    try {
      if (type === 'all') {
        return { success: true, deleted: await this.cache.clean() };
      }

      if (!urls?.length) {
        return {
          success: false,
          error: 'At least one URL is required when clearing a cache category',
        };
      }

      for (const url of urls) {
        await this.cache.del(url);
      }

      return { success: true, deleted: urls.length };
    } catch (error) {
      console.error('Error deleting cache:', error);
      this.errorReporter.report({ category: 'cache', error });
      return { success: false, error: String(error) };
    }
  }

  private reloadAfterAcknowledgement(response: {
    receive: (
      status: 'ok' | 'error' | 'timeout',
      callback: () => void
    ) => unknown;
  }) {
    let reloaded = false;
    const reload = () => {
      if (!reloaded) {
        reloaded = true;
        location.reload();
      }
    };
    const fallback = setTimeout(reload, 1_000);

    response.receive('ok', () => {
      clearTimeout(fallback);
      reload();
    });
  }

  /**
   * Castmill OS: reports the OS update status right after login (it tells the
   * backend the device's hardware family, so it sends the target version) and
   * whenever it changes.
   */
  private initOsUpdateReports(channel: PhoenixChannel) {
    this.stopOsUpdateReports?.();
    if (!this.integration.getOsUpdateStatus) return;
    let active = true;
    // The last status the server acknowledged: a report that fails or times
    // out is sent again on the next check.
    let last = '';
    const report = async () => {
      try {
        const status = await this.integration.getOsUpdateStatus?.();
        if (!active || this.closing || !status) return;
        busy = status.state === 'installing' || status.state === 'activating';
        const json = JSON.stringify(status);
        if (json === last) return;
        channel.push('os_update:report', status).receive('ok', () => {
          last = json;
        });
      } catch (error) {
        this.logger.error(`Unable to read the OS update status: ${error}`);
      }
    };
    // The next check comes sooner while an update is under way.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let watchUntil = 0;
    let busy = false;
    // One chain of checks only: a check asked for while another is reading
    // the status runs right after it, on the same chain.
    let running = false;
    let again = false;
    const loop = async () => {
      if (running) {
        again = true;
        return;
      }
      running = true;
      do {
        again = false;
        await report();
      } while (again && active);
      running = false;
      if (!active) return;
      clearTimeout(timer);
      timer = setTimeout(
        loop,
        busy || Date.now() < watchUntil
          ? OS_UPDATE_BUSY_INTERVAL
          : OS_UPDATE_STATUS_INTERVAL
      );
    };
    void loop();
    this.watchOsUpdate = () => {
      if (!active) return;
      watchUntil = Date.now() + OS_UPDATE_WATCH_AFTER_TARGET;
      clearTimeout(timer);
      void loop();
    };
    this.stopOsUpdateReports = () => {
      active = false;
      clearTimeout(timer);
      this.watchOsUpdate = undefined;
    };
  }

  /**
   * Castmill OS: reports the outputs and video walls of this PC to Castmill
   * (`displays:report`) after joining and whenever they change.
   */
  private initDisplaysReports(channel: PhoenixChannel) {
    this.stopDisplaysReports?.();
    if (!this.integration.getDisplays) return;
    let active = true;
    // The last report the server acknowledged: one that fails or times out
    // is sent again on the next check.
    let last = '';
    const report = async () => {
      try {
        const displays = await this.integration.getDisplays?.();
        if (!active || this.closing || !displays) return;
        const json = JSON.stringify(displays);
        if (json === last) return;
        channel.push('displays:report', displays).receive('ok', () => {
          last = json;
        });
      } catch (error) {
        this.logger.error(`Unable to read the displays: ${error}`);
      }
    };
    void report();
    const timer = setInterval(report, DISPLAYS_REPORT_INTERVAL);
    this.stopDisplaysReports = () => {
      active = false;
      clearInterval(timer);
    };
  }

  /*
   * Returns the capabilities of the device. The capabilities are the set of actions
   * that the device can perform. The capabilities may vary depending on the integration
   */
  getCapabilities() {
    return {
      restart: !!this.integration.restart,
      quit: !!this.integration.quit,
      reboot: !!this.integration.reboot,
      shutdown: !!this.integration.shutdown,
      update: !!this.integration.update,
      updateFirmware: !!this.integration.updateFirmware,
      orientation: true,
      remote_management: !!this.integration.supportsRemoteManagement?.(),
      automation_sources: this.automationRegistry?.sourceTypes() ?? [],
      automation_actions: this.automationRegistry?.actionTypes() ?? [],
    };
  }

  /**
   * What the hardware can do: the platform's report, completed with what
   * the device detects. A failing platform report falls back to detection.
   */
  async getHardwareCapabilities(
    info?: Partial<DeviceInfo>
  ): Promise<HardwareCapabilities> {
    let reported: unknown;
    try {
      reported = await this.integration.getHardwareCapabilities?.();
    } catch (error) {
      this.logger.warn(`Unable to read hardware capabilities: ${error}`);
    }
    return mergeHardwareCapabilities(
      detectHardwareCapabilities(info),
      reported
    );
  }

  private orientationChannel?: PhoenixChannel;
  private orientationListenerRef?: number;

  private initOrientationListener(channel: PhoenixChannel): void {
    if (this.orientationChannel === channel) return;
    if (this.orientationChannel && this.orientationListenerRef !== undefined) {
      this.orientationChannel.off(
        'orientation_updated',
        this.orientationListenerRef
      );
    }
    this.orientationChannel = channel;
    this.orientationListenerRef = channel.on(
      'orientation_updated',
      (payload: { orientation: unknown }) => {
        if (this.closing) return;
        void this.applyOrientation(payload.orientation, channel);
      }
    );
  }

  private async applyOrientation(
    value: unknown,
    channel: PhoenixChannel
  ): Promise<void> {
    if (!isOrientation(value)) {
      const error = new Error('Invalid remote device orientation');
      this.logger.error(error.message);
      this.errorReporter.report({ category: 'network-sync', error });
      return;
    }
    try {
      const result = await this.orientationManager.apply(value);
      if (this.closing) return;
      channel.push('orientation:report', {
        orientation: value,
        status: 'applied',
        mode: result.mode,
      });
    } catch (error) {
      if (this.closing) return;
      this.logger.error(`Unable to apply device orientation: ${error}`);
      this.errorReporter.report({ category: 'runtime', error });
      channel.push('orientation:report', {
        orientation: value,
        status: 'error',
        mode: 'unknown',
      });
    }
  }

  /** Servers offered in the menu; any other URL is a custom server. */
  getAvailableBaseUrls(): DeviceServer[] {
    const servers = this.opts?.servers;
    return [...(servers?.length ? servers : DEFAULT_SERVERS)];
  }

  /**
   * False when the player disabled server selection or passed the server to
   * `init()`.
   */
  canSelectServer(): boolean {
    return this.opts?.serverSelection !== false && !this.fixedServer;
  }

  //
  // APIs for the device to interact with the machine specific integration.
  //

  /**
   * Saves the server (a listed one or a custom address) and reloads the
   * player to connect to it. Switching servers removes the device
   * credentials so they are never sent to another host; the player then
   * registers with the new server.
   * @throws when the address is not an http(s) URL.
   */
  async setBaseUrl(url: string) {
    const baseUrl = normalizeServerUrl(url);
    if (!baseUrl) {
      throw new Error(`Invalid server URL: ${url}`);
    }
    const currentBaseUrl = this.baseUrl || (await this.getBaseUrl());
    if (normalizeServerUrl(currentBaseUrl) !== baseUrl) {
      await this.integration.removeCredentials();
    }
    await this.integration.setSetting('BASE_URL', baseUrl);
    // Refresh the page to reinitialize the player with the new base url.
    location.reload();
  }

  /**
   * The dashboard that registers devices of the current server, for the
   * registration QR code. Undefined when it is unknown, e.g. for a custom
   * server: dashboards are served on their own domains.
   */
  getRegistrationDashboardUrl(): string | undefined {
    const servers = this.getAvailableBaseUrls();
    const current = normalizeServerUrl(this.baseUrl);
    const server = servers.find(({ url }) => url === current);
    if (server?.dashboardUrl) return server.dashboardUrl;
    // The player listed its fixed server itself (e.g. the origin of a hosted
    // player): the build's dashboard may belong to another server.
    if (this.fixedServer && server && this.opts?.servers) return undefined;
    // VITE_DASHBOARD_URL belongs to the server this build was made for, not to
    // a default server chosen at runtime (e.g. the origin of a hosted player).
    if (
      this.fixedServer ||
      (current === getDefaultServer(servers).url &&
        current === getDefaultServer(DEFAULT_SERVERS).url)
    ) {
      return (
        import.meta.env.VITE_DASHBOARD_URL ||
        remoteOrigin(window.location.origin)
      );
    }
    return undefined;
  }

  private async pinServer(baseUrl: string) {
    const pinned = normalizeServerUrl(baseUrl) ?? baseUrl;
    const saved = await this.integration.getSetting('BASE_URL');
    if (saved && (normalizeServerUrl(saved) ?? saved) === pinned) return;
    if (saved) await this.integration.removeCredentials();
    await this.integration.setSetting('BASE_URL', pinned);
  }

  /** The saved server, or the default one. */
  async getBaseUrl(): Promise<string> {
    const baseUrl = await this.integration.getSetting('BASE_URL');
    return baseUrl || getDefaultServer(this.getAvailableBaseUrls()).url;
  }

  getDeviceInfo() {
    return this.integration.getDeviceInfo();
  }

  private async updateDeviceInfo(credentials: Credentials) {
    try {
      const deviceInfo = await this.integration.getDeviceInfo();
      const info = {
        ...deviceInfo,
        capabilities: {
          ...this.getCapabilities(),
          ...(await this.getHardwareCapabilities(deviceInfo)),
        },
      };
      const csrfToken = document
        .querySelector("meta[name='csrf-token']")
        ?.getAttribute('content');
      const response = await fetch(
        `${this.baseUrl}/devices/${credentials.device.id}/info`,
        {
          method: 'POST',
          headers: {
            Authorization: ['Bearer', credentials.device.token].join(' '),
            'Content-Type': 'application/json',
            ...(csrfToken ? { 'x-csrf-token': csrfToken } : {}),
          },
          body: JSON.stringify({ info }),
        }
      );

      if (!response.ok) {
        throw new Error(`Invalid status ${response.status}`);
      }
    } catch (error) {
      this.logger.error(`Unable to update device info: ${error}`);
      this.errorReporter.report({ category: 'network-sync', error });
    }
  }

  private async getChannelMetadata(credentials: Credentials): Promise<{
    organizationName?: string;
    networkName?: string;
  }> {
    try {
      const response = await fetch(
        `${this.baseUrl}/devices/${credentials.device.id}/channels`,
        {
          headers: {
            Authorization: `Bearer ${credentials.device.token}`,
          },
        }
      );

      if (!response.ok) {
        return {};
      }

      const payload = await response.json();
      const channels: Array<{
        organization_name?: string;
        network_name?: string;
      }> = Array.isArray(payload?.data) ? payload.data : [];

      const first = channels.find(
        (channel) => channel.organization_name || channel.network_name
      );

      return {
        organizationName: first?.organization_name,
        networkName: first?.network_name,
      };
    } catch (error) {
      this.logger.error(`Unable to resolve channel metadata: ${error}`);
      this.errorReporter.report({ category: 'network-sync', error });
      return {};
    }
  }

  async getOrganizationName(): Promise<string | undefined> {
    const credentials = await this.getCredentials();
    if (!credentials) {
      return;
    }

    if (credentials.device.organizationName) {
      return credentials.device.organizationName;
    }

    const { organizationName } = await this.getChannelMetadata(credentials);
    if (organizationName) {
      return organizationName;
    }

    return;
  }

  async getCastmillNetworkName(): Promise<string | undefined> {
    const credentials = await this.getCredentials();
    if (!credentials) {
      return;
    }

    if (credentials.device.networkName) {
      return credentials.device.networkName;
    }

    const { networkName } = await this.getChannelMetadata(credentials);
    if (networkName) {
      return networkName;
    }

    return;
  }

  /**
   * Shows the action's toast, gives it time to render, then runs the action.
   * Failures are logged, reported, and shown on screen instead of rejecting,
   * because menu and dashboard commands do not await the result.
   */
  private async runMaintenanceAction(
    action: MaintenanceAction,
    run: () => unknown
  ): Promise<void> {
    const toast = MAINTENANCE_TOASTS[action];
    // Maintenance takes precedence over automations.
    this.stopAutomations();
    showDeviceToast(toast.start);
    await new Promise((resolve) =>
      setTimeout(resolve, this.maintenanceToastDelayMs)
    );
    try {
      this.errorReporter.expectExit();
      await run();
    } catch (error) {
      this.errorReporter.resumeSession();
      this.logger.error(`Maintenance action ${action} failed: ${error}`);
      this.errorReporter.report({ category: 'device', error });
      showDeviceToast(toast.failure);
    }
    // Actions that did not reload the player (e.g. no update available).
    if (!this.closing && this.id) {
      void this.refreshAutomations(this.id, false);
    }
  }

  refresh() {
    return this.runMaintenanceAction('refresh', () => location.reload());
  }

  /** Clears content and platform caches, then reloads with fresh state. */
  clearCache() {
    return this.runMaintenanceAction('clearCache', async () => {
      await this.cache.clean();
      try {
        await this.integration.clearCache?.();
      } catch (error) {
        this.logger.error(`Unable to clear platform cache: ${error}`);
      }
      location.reload();
    });
  }

  restart() {
    const restart = this.integration.restart?.bind(this.integration);
    return restart
      ? this.runMaintenanceAction('restart', restart)
      : Promise.resolve();
  }

  quit() {
    const quit = this.integration.quit?.bind(this.integration);
    return quit ? this.runMaintenanceAction('quit', quit) : Promise.resolve();
  }

  reboot() {
    const reboot = this.integration.reboot?.bind(this.integration);
    return reboot
      ? this.runMaintenanceAction('reboot', reboot)
      : Promise.resolve();
  }

  shutdown() {
    const shutdown = this.integration.shutdown?.bind(this.integration);
    return shutdown
      ? this.runMaintenanceAction('shutdown', shutdown)
      : Promise.resolve();
  }

  /**
   * Updates the app to `target`, the newest version on the update host (see
   * `UpdateTarget`). Dashboard commands carry it (null: no update); without
   * one, e.g. from the menu, the server is asked for it.
   */
  update(target?: UpdateTarget | null) {
    const update = this.integration.update?.bind(this.integration);
    return update
      ? this.runMaintenanceAction('update', async () =>
          update(await this.resolveUpdateTarget('update_app', target))
        )
      : Promise.resolve();
  }

  /** Updates the firmware to `target`; see `update`. */
  updateFirmware(target?: UpdateTarget | null) {
    const updateFirmware = this.integration.updateFirmware?.bind(
      this.integration
    );
    return updateFirmware
      ? this.runMaintenanceAction('updateFirmware', async () =>
          updateFirmware(
            await this.resolveUpdateTarget('update_firmware', target)
          )
        )
      : Promise.resolve();
  }

  private deviceChannel?: PhoenixChannel;

  /**
   * The given target, or the server's for `command`. Undefined when there is
   * none or the server can't be asked (e.g. offline); players that need a
   * target then fail with "No update is available".
   */
  private async resolveUpdateTarget(
    command: 'update_app' | 'update_firmware',
    target: UpdateTarget | null | undefined
  ): Promise<UpdateTarget | undefined> {
    if (target !== undefined) return target ?? undefined;
    const channel = this.deviceChannel;
    if (!channel) return undefined;
    return new Promise((resolve) => {
      channel
        .push('update:target', { command })
        .receive('ok', (reply: { target?: UpdateTarget | null }) =>
          resolve(reply?.target ?? undefined)
        )
        .receive('error', () => resolve(undefined))
        .receive('timeout', () => resolve(undefined));
    });
  }

  /**
   * Show a full-screen black overlay on top of the player when the soft timer
   * turns the device off. This prevents the last frame from remaining visible.
   */
  private showTimerOffOverlay() {
    if (this.timerOffOverlay) return; // already showing

    const overlay = document.createElement('div');
    overlay.style.position = 'fixed';
    overlay.style.top = '0';
    overlay.style.left = '0';
    overlay.style.width = '100%';
    overlay.style.height = '100%';
    overlay.style.background = 'black';
    // Must be above the player but below the menu (z-index: 1000000 in basemenu.module.css)
    overlay.style.zIndex = '999999';
    overlay.setAttribute('data-timer-off-overlay', 'true');

    document.body.appendChild(overlay);
    this.timerOffOverlay = overlay;
  }

  /**
   * Remove the black overlay (if any) before reloading on timer-on.
   */
  private hideTimerOffOverlay() {
    if (this.timerOffOverlay) {
      this.timerOffOverlay.remove();
      this.timerOffOverlay = undefined;
    }
  }

  /**
   * Get timers from the timer manager.
   */
  async getTimers(): Promise<Timers> {
    return this.timerManager.getTimers();
  }

  /**
   * Refresh locally persisted timers from the server-side device schedule.
   * Local state remains available as an offline fallback when synchronization
   * cannot be completed.
   */
  async syncSchedule(): Promise<boolean> {
    const credentials = await this.getCredentials();
    if (!credentials) {
      return false;
    }

    try {
      const response = await this.fetchWithTimeout(
        `${this.baseUrl}/devices/${credentials.device.id}/schedule`,
        {
          headers: {
            Authorization: `Bearer ${credentials.device.token}`,
          },
        }
      );

      if (!response.ok) {
        throw new Error(`Invalid status ${response.status}`);
      }

      const payload = await response.json();
      if (
        !Array.isArray(payload?.timers?.on) ||
        !Array.isArray(payload?.timers?.off)
      ) {
        throw new Error('Invalid schedule response');
      }

      await this.timerManager.setTimers(payload.timers);
      return true;
    } catch (error) {
      this.logger.error(`Unable to synchronize device schedule: ${error}`);
      return false;
    }
  }

  private fetchWithTimeout(
    input: RequestInfo | URL,
    init?: RequestInit,
    timeoutMs: number = DEFAULT_FETCH_TIMEOUT_MS
  ): Promise<Response> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timeoutId = window.setTimeout(() => {
        if (settled) {
          return;
        }

        settled = true;
        reject(new Error(`Request timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      fetch(input, init).then(
        (response) => {
          if (settled) {
            return;
          }

          settled = true;
          window.clearTimeout(timeoutId);
          resolve(response);
        },
        (error) => {
          if (settled) {
            return;
          }

          settled = true;
          window.clearTimeout(timeoutId);
          reject(error);
        }
      );
    });
  }

  /**
   * Set timers via the timer manager.
   * Computes the initial TIMER_OFF state based on the most recent timer event,
   * then reloads so the device applies the new schedule.
   */
  async setTimers(timers: Timers): Promise<void> {
    await this.timerManager.setTimers(timers);
    location.reload();
  }

  /**
   * Start monitoring timers without starting the full player.
   * Used when the device is in timer-off state to detect ON timers.
   */
  startTimerMonitoring() {
    this.timerManager.startTimerMonitoring();
  }

  /**
   * Check if player is currently off due to timer
   */
  async isTimerOff(): Promise<boolean> {
    return this.timerManager.isTimerOff();
  }

  /**
   * Get next scheduled on time
   */
  async getNextOnTime(): Promise<Date | null> {
    return this.timerManager.getNextOnTime();
  }

  /**
   * Get next scheduled off time based on configured off-timers
   */
  async getNextOffTime(): Promise<Date | null> {
    return this.timerManager.getNextOffTime();
  }

  setLogMode(logMode: 'remote' | 'local' | 'none') {
    if (supportedDebugModes.indexOf(logMode) !== -1) {
      this.debugMode = logMode;
      switch (logMode) {
        case 'remote':
          if (this.socket && this.id) {
            this.logger.setLogger(new WebSocketLogger(this.socket, this.id));
          }
          break;
        case 'local':
          // Show logs in log div
          if (this.logDiv) {
            this.logger.setLogger(
              new DivLogger(this.logDiv!, DEFAULT_MAX_LOGS)
            );
          }
          break;
        case 'none':
          this.logger.setLogger(new NullLogger());
          break;
      }
    }
  }
}

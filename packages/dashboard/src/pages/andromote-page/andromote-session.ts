import {
  ControlMessage,
  decodeFrame,
  encodeControl,
  EventMessage,
  FileData,
  FrameType,
  relayUrl,
  SystemMessage,
  VideoConfig,
  VideoFrame,
} from './protocol';
import type {
  AndromoteSessionGrant,
  AndromoteTokenGrant,
} from '../../services/andromote.service';

export type ConnectionState =
  | 'idle'
  | 'connecting'
  | 'waiting_device'
  | 'connected'
  | 'device_offline'
  | 'reconnecting'
  | 'ended'
  | 'error';

/** Why a session could not be started. */
export type StartErrorKind =
  | 'forbidden'
  | 'not_found'
  | 'unavailable'
  | 'failed';

export interface AndromoteApi {
  createSession(deviceId: string): Promise<AndromoteSessionGrant>;
  refreshToken(
    deviceId: string,
    sessionId: string
  ): Promise<AndromoteTokenGrant>;
  endSession(
    deviceId: string,
    sessionId: string,
    keepalive?: boolean
  ): Promise<void>;
}

interface SessionEvents {
  state: ConnectionState;
  error: StartErrorKind;
  ended: string;
  videoConfig: VideoConfig;
  videoFrame: VideoFrame;
  event: EventMessage;
  fileData: FileData;
  system: SystemMessage;
  latency: number;
  /** The device's name in Castmill, from the session grant. */
  deviceName: string;
  /** The socket closed; in-flight file transfers are lost. */
  disconnected: void;
}

type Listener<T> = (value: T) => void;

export const PING_INTERVAL_MS = 2000;
/**
 * With the device connected it answers pings every 2 s; if nothing arrives for
 * this long the connection is presumed dead (e.g. half-open after a network
 * change) and is replaced. Generous so very slow links still work.
 */
export const INACTIVITY_TIMEOUT_MS = 45_000;
export const RECONNECT_BASE_MS = 1000;
export const RECONNECT_MAX_MS = 15000;
export const MAX_RECONNECT_ATTEMPTS = 20;

/** HTTP statuses meaning the session can no longer be resumed. */
const SESSION_GONE_STATUSES = new Set([401, 403, 404, 409, 410, 422]);

export interface AndromoteSessionOptions {
  deviceId: string;
  baseUrl: string;
  api: AndromoteApi;
  WebSocketImpl?: typeof WebSocket;
  now?: () => number;
}

const statusOf = (error: unknown): number | undefined => {
  const status = (error as { status?: unknown })?.status;
  return typeof status === 'number' ? status : undefined;
};

/**
 * One viewer connection to an Andromote session: creates the session,
 * keeps the relay WebSocket connected (reconnecting with backoff and fresh
 * tokens), measures latency and dispatches decoded frames.
 */
export class AndromoteSession {
  private listeners: { [K in keyof SessionEvents]?: Set<Listener<any>> } = {};
  private ws: WebSocket | null = null;
  private relayPath = '';
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private attempts = 0;
  private finished = false;
  private disposed = false;
  private deviceConnected = false;
  private generation = 0;
  private lastInbound = 0;
  private readonly WS: typeof WebSocket;
  private readonly now: () => number;

  state: ConnectionState = 'idle';
  sessionId: string | null = null;
  endReason: string | null = null;

  constructor(private readonly options: AndromoteSessionOptions) {
    this.WS = options.WebSocketImpl ?? WebSocket;
    this.now =
      options.now ??
      (() =>
        typeof performance !== 'undefined' ? performance.now() : Date.now());
  }

  on<K extends keyof SessionEvents>(
    type: K,
    listener: Listener<SessionEvents[K]>
  ): () => void {
    const set = (this.listeners[type] ??= new Set());
    set.add(listener);
    return () => set.delete(listener);
  }

  private emit<K extends keyof SessionEvents>(
    type: K,
    value: SessionEvents[K]
  ) {
    this.listeners[type]?.forEach((listener) => {
      try {
        listener(value);
      } catch (error) {
        console.error('Andromote listener failed', error);
      }
    });
  }

  private setState(state: ConnectionState) {
    if (this.state === state) return;
    this.state = state;
    this.emit('state', state);
  }

  /** Creates a new session (ending earlier ones) and connects to it. */
  async start(): Promise<void> {
    this.teardown();
    const generation = ++this.generation;
    this.finished = false;
    this.disposed = false;
    this.sessionId = null;
    this.endReason = null;
    this.attempts = 0;
    this.setState('connecting');

    let grant: AndromoteSessionGrant;
    try {
      grant = await this.options.api.createSession(this.options.deviceId);
    } catch (error) {
      if (generation !== this.generation) return;
      const status = statusOf(error);
      const kind: StartErrorKind =
        status === 403 || status === 401
          ? 'forbidden'
          : status === 404
            ? 'not_found'
            : status === 409 || status === 422
              ? 'unavailable'
              : 'failed';
      this.setState('error');
      this.emit('error', kind);
      return;
    }
    if (generation !== this.generation) return;
    if (this.disposed) {
      // The page went away while the session was being created.
      void this.options.api
        .endSession(this.options.deviceId, grant.session.id, true)
        .catch(() => undefined);
      return;
    }
    this.sessionId = grant.session.id;
    this.relayPath = grant.relay_path;
    if (typeof grant.device_name === 'string' && grant.device_name.trim()) {
      this.emit('deviceName', grant.device_name.trim());
    }
    this.openSocket(grant.token);
  }

  private openSocket(token: string) {
    const url = relayUrl(this.options.baseUrl, this.relayPath, token);
    const ws = new this.WS(url);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    this.deviceConnected = false;
    this.lastInbound = this.now();

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.attempts = 0;
      if (!this.deviceConnected) this.setState('waiting_device');
      this.startPing();
    };
    ws.onmessage = (event: MessageEvent) => {
      if (this.ws !== ws) return;
      this.lastInbound = this.now();
      if (typeof event.data === 'string') return;
      this.handleFrame(event.data as ArrayBuffer);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.dropSocket();
    };
    ws.onerror = () => {
      // onclose follows and handles reconnection.
    };
  }

  private dropSocket() {
    this.ws = null;
    this.stopPing();
    this.emit('disconnected', undefined);
    if (!this.finished && !this.disposed) this.scheduleReconnect();
  }

  private markDevice() {
    if (!this.deviceConnected) {
      this.deviceConnected = true;
    }
    this.setState('connected');
  }

  private handleFrame(data: ArrayBuffer) {
    const frame = decodeFrame(data);
    if (!frame) return;
    switch (frame.type) {
      case FrameType.VideoConfig:
        this.markDevice();
        this.emit('videoConfig', frame.config);
        break;
      case FrameType.VideoFrame:
        this.markDevice();
        // The device paces video by these acknowledgements, which keeps lag
        // bounded on slow links (see FlowWindow in the agent).
        this.send({ t: 'ack', pts: frame.frame.ptsUs });
        this.emit('videoFrame', frame.frame);
        break;
      case FrameType.Event:
        this.markDevice();
        if (
          frame.message.t === 'pong' &&
          typeof frame.message.ts === 'number'
        ) {
          this.emit('latency', Math.max(0, this.now() - frame.message.ts));
        }
        this.emit('event', frame.message);
        break;
      case FrameType.FileData:
        this.markDevice();
        this.emit('fileData', frame.file);
        break;
      case FrameType.System:
        this.handleSystem(frame.message);
        break;
    }
  }

  private handleSystem(message: SystemMessage) {
    this.emit('system', message);
    if (message.t === 'peer' && message.role === 'device') {
      if (message.state === 'connected') {
        this.markDevice();
      } else {
        this.deviceConnected = false;
        this.setState('device_offline');
        this.emit('disconnected', undefined);
      }
    } else if (message.t === 'ended') {
      this.finish(String(message.reason || 'error'));
    } else if (message.t === 'replaced') {
      this.finish('replaced_viewer');
    }
  }

  private startPing() {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      const ws = this.ws;
      if (
        ws &&
        this.deviceConnected &&
        this.now() - this.lastInbound > INACTIVITY_TIMEOUT_MS
      ) {
        // Detach first: the close handshake of a dead socket can take minutes.
        try {
          ws.close(4000);
        } catch {
          // already closing
        }
        this.dropSocket();
        return;
      }
      this.send({ t: 'ping', ts: Math.round(this.now()) });
    }, PING_INTERVAL_MS);
  }

  private stopPing() {
    if (this.pingTimer !== undefined) clearInterval(this.pingTimer);
    this.pingTimer = undefined;
  }

  private scheduleReconnect() {
    if (this.attempts >= MAX_RECONNECT_ATTEMPTS) {
      this.finish('error');
      return;
    }
    this.setState('reconnecting');
    const delay = Math.min(
      RECONNECT_BASE_MS * 2 ** this.attempts,
      RECONNECT_MAX_MS
    );
    this.attempts += 1;
    const generation = this.generation;
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = undefined;
      if (generation !== this.generation || this.finished || this.disposed) {
        return;
      }
      try {
        const grant = await this.options.api.refreshToken(
          this.options.deviceId,
          this.sessionId!
        );
        if (generation !== this.generation || this.finished || this.disposed) {
          return;
        }
        if (grant.relay_path) this.relayPath = grant.relay_path;
        this.openSocket(grant.token);
      } catch (error) {
        if (generation !== this.generation || this.finished || this.disposed) {
          return;
        }
        const status = statusOf(error);
        if (status !== undefined && SESSION_GONE_STATUSES.has(status)) {
          this.finish('unknown');
        } else {
          this.scheduleReconnect();
        }
      }
    }, delay);
  }

  /** Sends a CONTROL message; returns false when not connected. */
  send(message: ControlMessage): boolean {
    return this.sendBinary(encodeControl(message));
  }

  sendBinary(bytes: Uint8Array): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1 /* OPEN */) return false;
    ws.send(bytes);
    return true;
  }

  get bufferedAmount() {
    return this.ws?.bufferedAmount ?? 0;
  }

  get connected() {
    return this.state === 'connected';
  }

  private finish(reason: string) {
    if (this.finished) return;
    this.finished = true;
    this.endReason = reason;
    this.teardown();
    this.setState('ended');
    this.emit('ended', reason);
  }

  private teardown() {
    this.stopPing();
    if (this.reconnectTimer !== undefined) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.close(1000);
      } catch {
        // Already closed.
      }
    }
  }

  /** Ends the session on the server (user action). */
  async end(): Promise<void> {
    const sessionId = this.sessionId;
    if (sessionId && !this.finished) {
      try {
        await this.options.api.endSession(this.options.deviceId, sessionId);
      } catch (error) {
        console.warn('Failed to end Andromote session', error);
      }
    }
    this.finish('stopped');
  }

  /**
   * Ends the session from a closing tab or unmount. The request uses
   * keepalive so it completes after the page is gone.
   */
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    const sessionId = this.sessionId;
    if (sessionId && !this.finished) {
      void this.options.api
        .endSession(this.options.deviceId, sessionId, true)
        .catch(() => undefined);
    }
    this.finished = true;
    this.teardown();
  }
}

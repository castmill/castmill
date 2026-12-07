import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import {
  AndromoteSession,
  INACTIVITY_TIMEOUT_MS,
  MAX_RECONNECT_ATTEMPTS,
  PING_INTERVAL_MS,
  RECONNECT_BASE_MS,
  type AndromoteApi,
} from './andromote-session';
import {
  encodeFileData,
  encodeJsonFrame,
  encodeVideoFrame,
  FrameType,
} from './protocol';
import { asWebSocket, MockWebSocket } from './test-helpers';

const httpError = (status: number) =>
  Object.assign(new Error(`HTTP ${status}`), { status });

const grant = {
  session: { id: 's1', status: 'requested' },
  token: 'tok-1',
  relay_path: '/andromote/relay/websocket',
};

const makeApi = (
  overrides: Partial<Record<keyof AndromoteApi, Mock<any[], any>>> = {}
): Record<keyof AndromoteApi, Mock<any[], any>> => ({
  createSession: vi.fn().mockResolvedValue(grant),
  refreshToken: vi.fn().mockResolvedValue({ token: 'tok-2' }),
  endSession: vi.fn().mockResolvedValue(undefined),
  ...overrides,
});

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe('AndromoteSession', () => {
  let api: ReturnType<typeof makeApi>;
  let clock = 1000;

  const create = () =>
    new AndromoteSession({
      deviceId: 'd1',
      baseUrl: 'https://api.test',
      api,
      WebSocketImpl: asWebSocket,
      now: () => clock,
    });

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.reset();
    api = makeApi();
    clock = 1000;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('creates a session and connects to the relay', async () => {
    const session = create();
    const states: string[] = [];
    session.on('state', (s) => states.push(s));

    await session.start();

    expect(api.createSession).toHaveBeenCalledWith('d1');
    const ws = MockWebSocket.last;
    expect(ws.url).toBe('wss://api.test/andromote/relay/websocket?token=tok-1');
    expect(ws.binaryType).toBe('arraybuffer');
    expect(session.sessionId).toBe('s1');

    ws.open();
    expect(states).toEqual(['connecting', 'waiting_device']);
    expect(session.send({ t: 'home' })).toBe(true);

    ws.system({ t: 'peer', role: 'device', state: 'connected' });
    expect(session.state).toBe('connected');
    expect(session.connected).toBe(true);
  });

  it('dispatches decoded frames and ignores text and bad frames', async () => {
    const session = create();
    const configs: any[] = [];
    const frames: any[] = [];
    const events: any[] = [];
    const files: any[] = [];
    const systems: any[] = [];
    session.on('videoConfig', (c) => configs.push(c));
    session.on('videoFrame', (f) => frames.push(f));
    session.on('event', (e) => events.push(e));
    session.on('fileData', (f) => files.push(f));
    session.on('system', (s) => systems.push(s));
    await session.start();
    const ws = MockWebSocket.last;
    ws.open();

    ws.receiveJson(FrameType.VideoConfig, {
      codec: 'h264',
      width: 10,
      height: 20,
    });
    expect(session.state).toBe('connected');
    ws.receive(
      encodeVideoFrame({
        key: true,
        config: false,
        ptsUs: 5,
        data: new Uint8Array([1]),
      })
    );
    ws.event({ t: 'clipboard', text: 'hi' });
    ws.receive(encodeFileData(3, 0, new Uint8Array([7])));
    ws.system({ t: 'hello' });
    ws.onmessage?.({ data: 'text' } as MessageEvent);
    ws.receive(new Uint8Array([0x99]));

    expect(configs).toEqual([{ codec: 'h264', width: 10, height: 20 }]);
    expect(frames).toHaveLength(1);
    // Every video frame is acknowledged: the device paces video by it.
    expect(ws.controls()).toEqual([{ t: 'ack', pts: 5 }]);
    expect(events).toEqual([{ t: 'clipboard', text: 'hi' }]);
    expect(files[0].transferId).toBe(3);
    expect(systems).toEqual([{ t: 'hello' }]);
  });

  it('pings every interval and reports pong latency', async () => {
    const session = create();
    const latencies: number[] = [];
    session.on('latency', (l) => latencies.push(l));
    await session.start();
    const ws = MockWebSocket.last;
    ws.open();

    vi.advanceTimersByTime(PING_INTERVAL_MS);
    expect(ws.controls()).toEqual([{ t: 'ping', ts: 1000 }]);
    clock = 1042;
    ws.event({ t: 'pong', ts: 1000 });
    expect(latencies).toEqual([42]);
  });

  it('replaces a silent connection once the device is connected', async () => {
    const session = create();
    await session.start();
    const ws = MockWebSocket.last;
    ws.open();

    // No watchdog while waiting for the device.
    clock += INACTIVITY_TIMEOUT_MS * 2;
    vi.advanceTimersByTime(PING_INTERVAL_MS);
    expect(ws.closeCode).toBeUndefined();

    ws.system({ t: 'peer', role: 'device', state: 'connected' });
    clock += INACTIVITY_TIMEOUT_MS;
    vi.advanceTimersByTime(PING_INTERVAL_MS);
    expect(ws.closeCode).toBeUndefined();

    clock += PING_INTERVAL_MS;
    vi.advanceTimersByTime(PING_INTERVAL_MS);
    expect(ws.closeCode).toBe(4000);
    expect(session.state).toBe('reconnecting');

    await vi.advanceTimersByTimeAsync(RECONNECT_BASE_MS);
    expect(api.refreshToken).toHaveBeenCalledWith('d1', 's1');
    expect(MockWebSocket.instances).toHaveLength(2);
  });

  it('isolates listener failures and supports unsubscribe', async () => {
    const session = create();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const seen: string[] = [];
    session.on('state', () => {
      throw new Error('boom');
    });
    const off = session.on('state', (s) => seen.push(s));
    await session.start();
    off();
    MockWebSocket.last.open();
    expect(seen).toEqual(['connecting']);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it('marks the device offline and back online from SYSTEM peer', async () => {
    const session = create();
    const disconnected = vi.fn();
    session.on('disconnected', disconnected);
    await session.start();
    const ws = MockWebSocket.last;
    ws.open();
    ws.system({ t: 'peer', role: 'device', state: 'connected' });
    ws.system({ t: 'peer', role: 'device', state: 'disconnected' });
    expect(session.state).toBe('device_offline');
    expect(disconnected).toHaveBeenCalledTimes(1);
    ws.system({ t: 'peer', role: 'viewer', state: 'connected' });
    expect(session.state).toBe('device_offline');
    ws.system({ t: 'peer', role: 'device', state: 'connected' });
    expect(session.state).toBe('connected');
  });

  it('reconnects with backoff and a refreshed token', async () => {
    api.refreshToken
      .mockRejectedValueOnce(httpError(503))
      .mockResolvedValueOnce({ token: 'tok-3', relay_path: '/new/path' });
    const session = create();
    const disconnected = vi.fn();
    session.on('disconnected', disconnected);
    await session.start();
    MockWebSocket.last.open();
    MockWebSocket.last.drop();

    expect(session.state).toBe('reconnecting');
    expect(disconnected).toHaveBeenCalled();
    expect(session.send({ t: 'home' })).toBe(false);

    await vi.advanceTimersByTimeAsync(RECONNECT_BASE_MS);
    expect(api.refreshToken).toHaveBeenCalledWith('d1', 's1');
    expect(MockWebSocket.instances).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(RECONNECT_BASE_MS * 2);
    expect(MockWebSocket.instances).toHaveLength(2);
    expect(MockWebSocket.last.url).toBe('wss://api.test/new/path?token=tok-3');
    MockWebSocket.last.open();
    expect(session.state).toBe('waiting_device');
  });

  it('ends when the token refresh says the session is gone', async () => {
    api.refreshToken.mockRejectedValue(httpError(410));
    const session = create();
    const ended = vi.fn();
    session.on('ended', ended);
    await session.start();
    MockWebSocket.last.open();
    MockWebSocket.last.drop();
    await vi.advanceTimersByTimeAsync(RECONNECT_BASE_MS);
    expect(ended).toHaveBeenCalledWith('unknown');
    expect(session.state).toBe('ended');
  });

  it('gives up after the maximum number of reconnect attempts', async () => {
    api.refreshToken.mockRejectedValue(new Error('network'));
    const session = create();
    const ended = vi.fn();
    session.on('ended', ended);
    await session.start();
    MockWebSocket.last.drop();
    for (let i = 0; i <= MAX_RECONNECT_ATTEMPTS; i++) {
      await vi.advanceTimersByTimeAsync(20000);
    }
    expect(api.refreshToken).toHaveBeenCalledTimes(MAX_RECONNECT_ATTEMPTS);
    expect(ended).toHaveBeenCalledWith('error');
  });

  it.each([
    [{ t: 'ended', reason: 'max_duration' }, 'max_duration'],
    [{ t: 'ended' }, 'error'],
    [{ t: 'replaced' }, 'replaced_viewer'],
  ])('finishes on SYSTEM %j', async (message, reason) => {
    const session = create();
    const ended = vi.fn();
    session.on('ended', ended);
    await session.start();
    const ws = MockWebSocket.last;
    ws.open();
    ws.system(message);
    expect(ended).toHaveBeenCalledWith(reason);
    expect(session.endReason).toBe(reason);
    expect(ws.closeCode).toBe(1000);
    // No reconnect after the socket closes.
    ws.drop();
    await vi.advanceTimersByTimeAsync(60000);
    expect(api.refreshToken).not.toHaveBeenCalled();
    // Ending twice is ignored.
    ws.system(message);
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it.each([
    [403, 'forbidden'],
    [401, 'forbidden'],
    [404, 'not_found'],
    [409, 'unavailable'],
    [422, 'unavailable'],
    [500, 'failed'],
  ])('maps create failure %i to %s', async (status, kind) => {
    api.createSession.mockRejectedValue(httpError(status));
    const session = create();
    const errors: string[] = [];
    session.on('error', (e) => errors.push(e));
    await session.start();
    expect(errors).toEqual([kind]);
    expect(session.state).toBe('error');
  });

  it('maps errors without a status to failed', async () => {
    api.createSession.mockRejectedValue('nope');
    const session = create();
    const errors: string[] = [];
    session.on('error', (e) => errors.push(e));
    await session.start();
    expect(errors).toEqual(['failed']);
  });

  it('ends the session on the server when the user stops it', async () => {
    const session = create();
    await session.start();
    MockWebSocket.last.open();
    await session.end();
    expect(api.endSession).toHaveBeenCalledWith('d1', 's1');
    expect(session.state).toBe('ended');
    expect(session.endReason).toBe('stopped');
  });

  it('still finishes when ending on the server fails', async () => {
    api.endSession.mockRejectedValue(new Error('down'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const session = create();
    await session.start();
    await session.end();
    expect(session.state).toBe('ended');
    warn.mockRestore();
  });

  it('disposes with a keepalive end request', async () => {
    const session = create();
    await session.start();
    const ws = MockWebSocket.last;
    ws.open();
    session.dispose();
    session.dispose();
    expect(api.endSession).toHaveBeenCalledTimes(1);
    expect(api.endSession).toHaveBeenCalledWith('d1', 's1', true);
    expect(ws.closeCode).toBe(1000);
    ws.drop();
    await vi.advanceTimersByTimeAsync(60000);
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it('ends a session created after the page was disposed', async () => {
    let resolve!: (value: typeof grant) => void;
    api.createSession.mockReturnValue(
      new Promise((r) => {
        resolve = r;
      })
    );
    const session = create();
    const pending = session.start();
    session.dispose();
    resolve(grant);
    await pending;
    await flush();
    expect(api.endSession).toHaveBeenCalledWith('d1', 's1', true);
    expect(MockWebSocket.instances).toHaveLength(0);
  });

  it('starts a fresh session and ignores the stale one', async () => {
    let resolveFirst!: (value: typeof grant) => void;
    api.createSession
      .mockReturnValueOnce(
        new Promise((r) => {
          resolveFirst = r;
        })
      )
      .mockResolvedValueOnce({ ...grant, session: { id: 's2', status: 'x' } });
    const session = create();
    const first = session.start();
    await session.start();
    resolveFirst(grant);
    await first;
    expect(session.sessionId).toBe('s2');
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it('exposes the socket buffered amount', async () => {
    const session = create();
    expect(session.bufferedAmount).toBe(0);
    await session.start();
    MockWebSocket.last.bufferedAmount = 99;
    expect(session.bufferedAmount).toBe(99);
    MockWebSocket.last.open();
    expect(session.sendBinary(encodeJsonFrame(FrameType.Control, {}))).toBe(
      true
    );
  });
});

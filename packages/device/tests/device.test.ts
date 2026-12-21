import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'eventemitter3';
import { render, screen } from '@solidjs/testing-library';
import { createComponent } from 'solid-js';
import { DeviceComponent } from '../src/components/device.component';
import {
  Device,
  MAINTENANCE_TOAST_DELAY_MS,
  Status,
} from '../src/classes/device';
import { DEVICE_TOAST_ID } from '../src/classes/device-toast';
import { DEFAULT_SERVERS } from '../src/classes/servers';
import { Cache, ResourceManager } from '@castmill/cache';
import { Socket } from 'phoenix';
import { Layer, Player, Playlist } from '@castmill/player';
import { Channel } from '../src/classes/channel';
import type { Channel as PhoenixChannel } from 'phoenix';
import type { Machine } from '../src/interfaces/machine';
import { getBrowserLocation } from '../src/integrations/browser';

vi.mock('@castmill/cache', () => ({
  Cache: vi.fn().mockImplementation(() => ({
    list: vi.fn().mockResolvedValue([]),
    count: vi.fn().mockResolvedValue(0),
    clean: vi.fn(),
  })),
  ResourceManager: vi.fn().mockImplementation(() => ({
    init: vi.fn(),
    getData: vi.fn().mockResolvedValue({ data: [] }),
    cacheMedia: vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock('phoenix', () => ({
  Socket: vi.fn(),
}));

// Helper to create a chainable mock channel.join() return value
function createMockPush() {
  const callbacks: Record<string, Function> = {};
  const push: any = {
    receive: (event: string, cb: Function) => {
      callbacks[event] = cb;
      return push;
    },
    // Allow tests to trigger callbacks
    _trigger: (event: string, payload?: any) => {
      callbacks[event]?.(payload);
    },
    _callbacks: callbacks,
  };
  return push;
}

function createMockPhoenixChannel(joinPush = createMockPush()) {
  return {
    join: vi.fn().mockReturnValue(joinPush),
    on: vi.fn(),
    push: vi.fn().mockImplementation(() => createMockPush()),
    off: vi.fn(),
    leave: vi.fn(),
    onError: vi.fn(),
    onClose: vi.fn(),
    state: 'closed' as string,
    _joinPush: joinPush,
  };
}

function createMockSocket(
  mockChannel: ReturnType<typeof createMockPhoenixChannel>
) {
  return {
    connect: vi.fn(),
    channel: vi.fn().mockReturnValue(mockChannel),
    channels: [mockChannel],
    disconnect: vi.fn((callback?: () => void) => callback?.()),
    clearHeartbeats: vi.fn(),
    off: vi.fn(),
    onClose: vi.fn(),
    onError: vi.fn(),
    onMessage: vi.fn(),
    makeRef: vi.fn().mockReturnValue('heartbeat-ref'),
    push: vi.fn(),
    isConnected: vi.fn().mockReturnValue(true),
  };
}

/**
 * Install fresh phoenix mocks for tests that call login() directly.
 * Configures the mocked Socket constructor to return the new mock socket.
 * Returns { mockPhoenixChannel, mockSocket } for test assertions.
 */
function installPhoenixMocks() {
  const ch = createMockPhoenixChannel();
  const sock = createMockSocket(ch);
  vi.mocked(Socket).mockImplementation(() => sock as any);
  return { mockPhoenixChannel: ch, mockSocket: sock };
}

describe('Device socket transport', () => {
  it('uses the configured transport for registration and device login', async () => {
    class TestTransport {}

    const integration = {
      getLocation: vi.fn().mockResolvedValue(undefined),
      getTimezone: vi.fn().mockResolvedValue('UTC'),
    };
    const device = new Device(integration as any, {} as any, {
      transport: TestTransport,
    });

    device['baseUrl'] = 'http://localhost:4000';
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        status: 201,
        json: async () => ({ data: { pincode: '123456' } }),
      })
    );
    const { mockPhoenixChannel } = installPhoenixMocks();
    vi.mocked(Socket).mockClear();

    await device.register('hardware-id');
    expect(Socket).toHaveBeenLastCalledWith(
      'ws://localhost:4000/socket',
      expect.objectContaining({ transport: TestTransport })
    );

    const login = device.login(
      { device: { id: 'device-id', token: 'token', name: 'Device' } },
      'hardware-id'
    );
    mockPhoenixChannel._joinPush._trigger('ok', {});
    await login;
    expect(Socket).toHaveBeenLastCalledWith(
      'ws://localhost:4000/socket',
      expect.objectContaining({ transport: TestTransport })
    );
    vi.unstubAllGlobals();
  });
});

describe('Device orientation synchronization', () => {
  const create = () => {
    const machine = {
      getSetting: vi.fn().mockResolvedValue(null),
      setSetting: vi.fn().mockResolvedValue(undefined),
    };
    const device = new Device(machine as Machine, {} as never);
    const channel = createMockPhoenixChannel();
    device['initListeners'](channel as unknown as PhoenixChannel);
    const handler = channel.on.mock.calls.find(
      ([name]) => name === 'orientation_updated'
    )![1];
    return { device, machine, channel, handler };
  };

  it('applies live changes and acknowledges successful persistence', async () => {
    const { machine, channel, handler } = create();
    handler({ orientation: 270 });
    await vi.waitFor(() =>
      expect(channel.push).toHaveBeenCalledWith('orientation:report', {
        orientation: 270,
        status: 'applied',
        mode: 'css',
      })
    );
    expect(machine.setSetting).toHaveBeenCalledWith('ORIENTATION', '270');
  });

  it('replays confirmation without reapplying an already-applied orientation', async () => {
    const { device, machine, channel, handler } = create();
    const setOrientation = vi.fn().mockResolvedValue({ mode: 'native' });
    device['integration'].setOrientation = setOrientation;

    handler({ orientation: 90 });
    await vi.waitFor(() => expect(channel.push).toHaveBeenCalledTimes(1));
    channel.push.mockClear();
    handler({ orientation: 90 });
    await vi.waitFor(() =>
      expect(channel.push).toHaveBeenCalledWith('orientation:report', {
        orientation: 90,
        status: 'applied',
        mode: 'native',
      })
    );
    expect(setOrientation).toHaveBeenCalledTimes(1);
    expect(machine.setSetting).toHaveBeenCalledTimes(1);
    await device.stop();
  });

  it('does not apply invalid remote orientation', async () => {
    const { machine, channel, handler } = create();
    handler({ orientation: '90' });
    await Promise.resolve();
    expect(machine.setSetting).not.toHaveBeenCalled();
    expect(channel.push).not.toHaveBeenCalled();
  });

  it('reports storage failure rather than acknowledging success', async () => {
    const { machine, channel, handler } = create();
    machine.setSetting.mockRejectedValue(new Error('write failed'));
    handler({ orientation: 90 });
    await vi.waitFor(() =>
      expect(channel.push).toHaveBeenCalledWith('orientation:report', {
        orientation: 90,
        status: 'error',
        mode: 'unknown',
      })
    );
  });

  it('ignores new orientation events after stopping', async () => {
    const { device, machine, handler } = create();
    await device.stop();
    handler({ orientation: 90 });
    expect(machine.setSetting).not.toHaveBeenCalled();
  });

  it('waits for in-flight persistence on stop without sending a late acknowledgement', async () => {
    const { device, machine, channel, handler } = create();
    let complete!: () => void;
    machine.setSetting.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          complete = resolve;
        })
    );
    handler({ orientation: 90 });
    await vi.waitFor(() => expect(machine.setSetting).toHaveBeenCalled());
    let stopped = false;
    const stop = device.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    complete();
    await stop;
    expect(channel.push).not.toHaveBeenCalled();
  });

  it('reconciles the server preference again on every successful rejoin', async () => {
    const machine = {
      getSetting: vi.fn().mockResolvedValue(null),
      setSetting: vi.fn().mockResolvedValue(undefined),
    };
    const device = new Device(machine as Machine, {} as never);
    vi.spyOn(device, 'syncChannels').mockResolvedValue(undefined);
    const { mockPhoenixChannel } = installPhoenixMocks();
    const login = device.login(
      { device: { id: 'device-id', name: 'Device', token: 'test-token' } },
      'hardware-id'
    );
    mockPhoenixChannel._joinPush._trigger('ok', { orientation: 90 });
    await login;
    await vi.waitFor(() =>
      expect(machine.setSetting).toHaveBeenCalledWith('ORIENTATION', '90')
    );
    mockPhoenixChannel._joinPush._trigger('ok', { orientation: 180 });
    await vi.waitFor(() =>
      expect(machine.setSetting).toHaveBeenCalledWith('ORIENTATION', '180')
    );
    expect(
      mockPhoenixChannel.on.mock.calls.filter(
        ([name]) => name === 'orientation_updated'
      )
    ).toHaveLength(1);
    await device.stop();
  });
});

describe('Device', () => {
  let device: Device;
  let mockIntegration: any;
  let mockStorageIntegration: any;

  beforeEach(() => {
    mockIntegration = {
      getCredentials: vi.fn(),
      getSetting: vi.fn(),
      setSetting: vi.fn().mockResolvedValue(undefined),
      getMachineGUID: vi.fn(),
      removeCredentials: vi.fn(),
      storeCredentials: vi.fn(),
    };

    mockStorageIntegration = {
      getItem: vi.fn(),
      setItem: vi.fn(),
      removeItem: vi.fn(),
    };

    // mock vite env
    device = new Device(mockIntegration, mockStorageIntegration, {
      cache: { maxItems: 100 },
    });
  });

  it('should instantiate correctly and set defaults', () => {
    expect(device).toBeInstanceOf(EventEmitter);
    expect(device['logger']).toBeDefined();
    expect(device['cache']).toBeDefined();
    expect(device['closing']).toBe(false);
    expect(device['channels']).toEqual([]);
    expect(device.getServerConnectionStatus()).toBe('not-initialized');
  });

  it('uses an injected cache backend instead of creating IndexedDB metadata', () => {
    const backend = device['cache'];
    vi.mocked(Cache).mockClear();
    const webosDevice = new Device(mockIntegration, mockStorageIntegration, {
      cacheBackend: backend,
    });
    expect(webosDevice['cache']).toBe(backend);
    expect(Cache).not.toHaveBeenCalled();
  });

  it('reports startup failures with their original stack and notifies the UI', () => {
    const failure = new Error('Decoder startup failed');
    const log = vi
      .spyOn(device['logger'], 'error')
      .mockImplementation(() => {});
    const report = vi
      .spyOn(device['errorReporter'], 'report')
      .mockImplementation(() => {});
    const listener = vi.fn();
    device.on('startup-error', listener);

    device.reportStartupError(failure);

    expect(log).toHaveBeenCalledWith(expect.stringContaining(failure.stack!));
    expect(report).toHaveBeenCalledWith({
      category: 'runtime',
      error: failure,
    });
    expect(listener).toHaveBeenCalledWith(failure);
  });

  it('keeps the text and code of plain platform rejections', () => {
    vi.spyOn(device['logger'], 'error').mockImplementation(() => {});
    vi.spyOn(device['errorReporter'], 'report').mockImplementation(() => {});
    const listener = vi.fn();
    device.on('startup-error', listener);
    const rejection = { errorCode: 'FILE_ERROR', errorText: 'Disk full' };

    device.reportStartupError(rejection);

    const failure = listener.mock.calls[0][0];
    expect(failure.message).toBe('Disk full FILE_ERROR');
    expect(failure.cause).toBe(rejection);
  });

  it('forwards the video controller factory into scheduled playlist globals', async () => {
    vi.useFakeTimers();
    const factory = vi.fn(() => ({
      seek: vi.fn(),
      play: vi.fn(),
      pause: vi.fn(),
      dispose: vi.fn(),
    }));
    device = new Device(mockIntegration, mockStorageIntegration, {
      createVideoPlaybackController: factory,
    });
    mockIntegration.getCredentials.mockResolvedValue(
      JSON.stringify({
        device: { id: 'device-1', name: 'Test', token: 'test' },
      })
    );
    mockIntegration.setTimers = vi.fn();
    const init = vi
      .spyOn(device['errorReporter'], 'init')
      .mockResolvedValue(undefined);
    const play = vi
      .spyOn(Player.prototype, 'play')
      .mockImplementation(() => {});
    const fromPlaylist = vi.spyOn(Layer, 'fromPlaylist');
    device.on('ready', () => {
      device['channels'] = [
        new Channel({
          name: 'test',
          description: undefined,
          timezone: 'UTC',
          default_playlist_id: '1',
        }),
      ];
      vi.spyOn(device['resourceManager']!, 'getData').mockResolvedValue({
        id: 1,
        name: 'test',
        status: 'live',
        items: [],
      });
    });
    play.mockImplementation(() => {
      device['closing'] = true;
    });
    device['baseUrl'] = 'https://api.castmill.example/';
    try {
      const started = device.start(document.createElement('div'));
      await vi.advanceTimersByTimeAsync(5000);
      await started;
      expect(ResourceManager).toHaveBeenCalledWith(expect.anything(), {
        authToken: 'test',
        authOrigins: ['https://api.castmill.example/'],
      });
      expect(fromPlaylist).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({
          createVideoPlaybackController: factory,
          target: 'poster',
        })
      );
    } finally {
      init.mockRestore();
      play.mockRestore();
      fromPlaylist.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each([
    [true, 'connected'],
    [false, 'disconnected'],
  ] as const)(
    'should report acknowledged control health rather than just socket state',
    (isConnected, expectedStatus) => {
      device['socket'] = {
        isConnected: vi.fn().mockReturnValue(true),
      } as any;
      device['controlConnection'] = {
        isHealthy: vi.fn().mockReturnValue(isConnected),
      } as any;

      expect(device.getServerConnectionStatus()).toBe(expectedStatus);
    }
  );

  it('should initialize and get base URL', async () => {
    mockIntegration.getSetting.mockResolvedValue('http://localhost:3000');
    await device.init();
    expect(device['baseUrl']).toBe('http://localhost:3000');
    expect(mockIntegration.getSetting).toHaveBeenCalled();
  });

  it('should initialize with an explicit base URL', async () => {
    mockIntegration.getSetting.mockResolvedValue(null);
    await device.init('http://localhost:4000');

    expect(device['baseUrl']).toBe('http://localhost:4000');
    // Saved, so the credentials registered next belong to this server.
    expect(mockIntegration.setSetting).toHaveBeenCalledWith(
      'BASE_URL',
      'http://localhost:4000'
    );
    expect(mockIntegration.removeCredentials).not.toHaveBeenCalled();
  });

  it('removes credentials of another saved server for a fixed server', async () => {
    mockIntegration.getSetting.mockImplementation(async (key: string) =>
      key === 'BASE_URL' ? 'https://castmill.net' : null
    );
    await device.init('https://signage.example.com');

    expect(mockIntegration.removeCredentials).toHaveBeenCalledOnce();
    expect(mockIntegration.setSetting).toHaveBeenCalledWith(
      'BASE_URL',
      'https://signage.example.com'
    );
  });

  it('keeps the credentials when the fixed server is the saved one', async () => {
    mockIntegration.getSetting.mockImplementation(async (key: string) =>
      key === 'BASE_URL' ? 'https://signage.example.com' : null
    );
    await device.init('https://signage.example.com/');

    expect(mockIntegration.removeCredentials).not.toHaveBeenCalled();
    expect(mockIntegration.setSetting).not.toHaveBeenCalledWith(
      'BASE_URL',
      expect.anything()
    );
  });

  it('should refresh and persist the current device identity', async () => {
    const credentials = {
      device: {
        id: 'device-1',
        name: 'Old name',
        token: 'device-token',
        organizationName: 'Organization',
      },
    };
    mockIntegration.getCredentials.mockResolvedValue(
      JSON.stringify(credentials)
    );
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({
        data: {
          id: 'device-1',
          name: 'Renamed player',
        },
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      await device.init('https://castmill.example');
      const identity = await device.refreshIdentity();

      expect(identity).toEqual({
        id: 'device-1',
        name: 'Renamed player',
      });
      expect(device.id).toBe('device-1');
      expect(device.name).toBe('Renamed player');
      expect(fetchMock).toHaveBeenCalledWith(
        'https://castmill.example/devices/device-1',
        {
          headers: {
            Accept: 'application/json',
            Authorization: 'Bearer device-token',
          },
        }
      );
      expect(mockIntegration.storeCredentials).toHaveBeenCalledWith(
        JSON.stringify({
          device: {
            ...credentials.device,
            name: 'Renamed player',
          },
        })
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('should keep the refreshed identity when credential persistence fails', async () => {
    mockIntegration.getCredentials.mockResolvedValue(
      JSON.stringify({
        device: {
          id: 'device-1',
          name: 'Old name',
          token: 'device-token',
        },
      })
    );
    mockIntegration.storeCredentials.mockRejectedValue(
      new Error('storage unavailable')
    );
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: vi.fn().mockResolvedValue({
          data: {
            id: 'device-1',
            name: 'Current name',
          },
        }),
      })
    );

    try {
      await device.init('https://castmill.example');

      await expect(device.refreshIdentity()).rejects.toThrow(
        'storage unavailable'
      );
      expect(device.id).toBe('device-1');
      expect(device.name).toBe('Current name');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  describe('server selection', () => {
    const servers = [
      { name: 'Production', url: 'https://castmill.net', default: true },
      { name: 'Development', url: 'https://castmill.dev' },
    ];

    it('offers the servers of the build by default', () => {
      expect(device.getAvailableBaseUrls()).toEqual(DEFAULT_SERVERS);
    });

    it('uses the default server until another is selected', async () => {
      mockIntegration.getSetting.mockResolvedValue(null);
      const playerDevice = new Device(mockIntegration, mockStorageIntegration, {
        servers: [...servers].reverse(),
      });

      expect(playerDevice.getAvailableBaseUrls()).toHaveLength(2);
      await expect(playerDevice.getBaseUrl()).resolves.toBe(
        'https://castmill.net'
      );

      mockIntegration.getSetting.mockResolvedValue('https://castmill.dev');
      await expect(playerDevice.getBaseUrl()).resolves.toBe(
        'https://castmill.dev'
      );
    });

    it('keeps a saved custom server', async () => {
      mockIntegration.getSetting.mockResolvedValue('http://10.0.0.5:4000');
      await device.init();
      expect(device['baseUrl']).toBe('http://10.0.0.5:4000');
      expect(device.canSelectServer()).toBe(true);
    });

    it('falls back to the first server without a default', async () => {
      mockIntegration.getSetting.mockResolvedValue(null);
      const playerDevice = new Device(mockIntegration, mockStorageIntegration, {
        servers: servers.map(({ name, url }) => ({ name, url })),
      });

      await expect(playerDevice.getBaseUrl()).resolves.toBe(
        'https://castmill.net'
      );
    });

    it('cannot select a server when the player fixes it', async () => {
      await device.init('https://castmill.example');
      expect(device.canSelectServer()).toBe(false);
    });

    it('cannot select a server when the player disables it', () => {
      const legacyDevice = new Device(mockIntegration, mockStorageIntegration, {
        serverSelection: false,
      });
      expect(legacyDevice.canSelectServer()).toBe(false);
    });

    describe('setBaseUrl', () => {
      const originalLocation = window.location;

      beforeEach(() => {
        delete (window as any).location;
        window.location = { reload: vi.fn() } as any;
      });

      afterEach(() => {
        window.location = originalLocation;
      });

      it('saves the normalized address and reloads', async () => {
        await device.setBaseUrl(' 192.168.1.10:4000/ ');
        expect(mockIntegration.setSetting).toHaveBeenCalledWith(
          'BASE_URL',
          'https://192.168.1.10:4000'
        );
        expect(window.location.reload).toHaveBeenCalledOnce();
      });

      it('removes the credentials when switching servers', async () => {
        await device.init('https://castmill.net');
        await device.setBaseUrl('https://castmill.dev');
        expect(mockIntegration.removeCredentials).toHaveBeenCalledOnce();
      });

      it('keeps the credentials when the server is unchanged', async () => {
        await device.init('https://castmill.net');
        await device.setBaseUrl('castmill.net/');
        expect(mockIntegration.removeCredentials).not.toHaveBeenCalled();
      });

      it('rejects an invalid address without saving', async () => {
        await expect(device.setBaseUrl('ftp://castmill.net')).rejects.toThrow(
          'Invalid server URL'
        );
        expect(mockIntegration.setSetting).not.toHaveBeenCalled();
        expect(window.location.reload).not.toHaveBeenCalled();
      });
    });
  });
});

describe('Device - Credentials', () => {
  let device: Device;
  let mockIntegration: any;

  beforeEach(() => {
    mockIntegration = {
      getCredentials: vi.fn(),
      removeCredentials: vi.fn(),
      getMachineGUID: vi.fn(),
    };

    device = new Device(mockIntegration, {} as any);
  });

  it('should get valid credentials', async () => {
    const validCredentials = JSON.stringify({
      device: { id: 'device1', token: 'token123', name: 'Device 1' },
    });

    mockIntegration.getCredentials.mockResolvedValue(validCredentials);
    const credentials = await device.getCredentials();
    expect(credentials).toEqual(JSON.parse(validCredentials));
  });

  it('should return undefined for invalid credentials', async () => {
    mockIntegration.getCredentials.mockResolvedValue(null);
    const credentials = await device.getCredentials();
    expect(credentials).toBeUndefined();
  });

  it('should handle invalid credentials', async () => {
    mockIntegration.getCredentials.mockResolvedValue('{invalid_json');
    const credentials = await device.getCredentials();
    expect(credentials).toBeUndefined();
  });
});

describe('Device - Start/Stop', () => {
  let device: Device;
  let mockIntegration: any;
  let mockStorageIntegration: any;

  beforeEach(() => {
    mockIntegration = {
      getCredentials: vi.fn(),
      getBaseUrl: vi.fn(),
      getMachineGUID: vi.fn(),
      removeCredentials: vi.fn(),
    };

    mockStorageIntegration = {};

    device = new Device(mockIntegration, mockStorageIntegration);
  });

  it('should throw an error if credentials are invalid on start', async () => {
    mockIntegration.getCredentials.mockResolvedValue(null);
    await expect(device.start(document.createElement('div'))).rejects.toThrow(
      'Invalid credentials'
    );
  });

  it('should stop the device and set closing flag', async () => {
    device['player'] = { stop: vi.fn() } as any;
    const playerStopSpy = vi.spyOn(device['player'], 'stop');
    await device.stop();
    expect(device['closing']).toBe(true);
    expect(device['player']).toBeUndefined();
    expect(playerStopSpy).toHaveBeenCalled();
  });
});

describe('Device - Commands', () => {
  let device: Device;
  let mockIntegration: any;
  let mockStorageIntegration: any;
  let mockCache: any;

  beforeEach(() => {
    mockIntegration = {
      getCredentials: vi.fn(),
      getMachineGUID: vi.fn(),
      removeCredentials: vi.fn().mockResolvedValue(undefined),
      setSetting: vi.fn().mockResolvedValue(undefined),
    };

    mockStorageIntegration = {
      getItem: vi.fn(),
      setItem: vi.fn(),
      removeItem: vi.fn(),
    };

    device = new Device(mockIntegration, mockStorageIntegration, {
      cache: { maxItems: 100 },
    });

    // Mock the cache
    mockCache = {
      clean: vi.fn().mockResolvedValue(undefined),
    };
    device['cache'] = mockCache;
    device['maintenanceToastDelayMs'] = 0;
  });

  it('should handle device_removed command by clearing credentials and cache', async () => {
    // Mock location.reload to prevent actual page reload in tests
    const originalLocation = window.location;
    delete (window as any).location;
    window.location = { reload: vi.fn() } as any;

    // Create a mock Phoenix channel
    const mockChannel = {
      on: vi.fn(),
      push: vi.fn(),
      join: vi.fn(),
    };

    // Get the command handler by calling initListeners
    device['initListeners'](mockChannel as any);

    // Find the 'command' event handler
    const commandHandler = mockChannel.on.mock.calls.find(
      (call) => call[0] === 'command'
    )?.[1];

    expect(commandHandler).toBeDefined();

    // Simulate the device_removed command
    await commandHandler({ command: 'device_removed' });

    // Verify that credentials were removed
    expect(mockIntegration.removeCredentials).toHaveBeenCalled();

    // Verify that cache was cleaned
    expect(mockCache.clean).toHaveBeenCalled();

    // Verify that page reload was called
    expect(window.location.reload).toHaveBeenCalled();

    // Restore location
    window.location = originalLocation;
  });

  it('clears all storage and reloads for the clear_cache command', async () => {
    const originalLocation = window.location;
    delete (window as any).location;
    window.location = { reload: vi.fn() } as any;
    const mockChannel = {
      on: vi.fn(),
      push: vi.fn(),
      join: vi.fn(),
    };

    device['initListeners'](mockChannel as any);
    const commandHandler = mockChannel.on.mock.calls.find(
      (call) => call[0] === 'command'
    )?.[1];

    await commandHandler({ command: 'clear_cache' });

    expect(mockCache.clean).toHaveBeenCalledOnce();
    expect(window.location.reload).toHaveBeenCalledOnce();
    window.location = originalLocation;
  });

  it('clears platform caches after the content cache for clear_cache', async () => {
    const originalLocation = window.location;
    delete (window as any).location;
    window.location = { reload: vi.fn() } as any;
    const order: string[] = [];
    mockCache.clean.mockImplementation(async () => order.push('content'));
    mockIntegration.clearCache = vi.fn(async () => order.push('platform'));
    const mockChannel = { on: vi.fn(), push: vi.fn(), join: vi.fn() };

    device['initListeners'](mockChannel as any);
    const commandHandler = mockChannel.on.mock.calls.find(
      (call) => call[0] === 'command'
    )?.[1];
    await commandHandler({ command: 'clear_cache' });

    expect(order).toEqual(['content', 'platform']);
    expect(window.location.reload).toHaveBeenCalledOnce();
    window.location = originalLocation;
  });

  it('still reloads when clearing platform caches fails', async () => {
    const originalLocation = window.location;
    delete (window as any).location;
    window.location = { reload: vi.fn() } as any;
    mockIntegration.clearCache = vi
      .fn()
      .mockRejectedValue(new Error('unsupported'));
    const mockChannel = { on: vi.fn(), push: vi.fn(), join: vi.fn() };

    device['initListeners'](mockChannel as any);
    const commandHandler = mockChannel.on.mock.calls.find(
      (call) => call[0] === 'command'
    )?.[1];
    await commandHandler({ command: 'clear_cache' });

    expect(mockIntegration.clearCache).toHaveBeenCalledOnce();
    expect(window.location.reload).toHaveBeenCalledOnce();
    window.location = originalLocation;
  });

  it('clears all cache storage, responds with the pre-clear count, then reloads after acknowledgement', async () => {
    const originalLocation = window.location;
    delete (window as any).location;
    window.location = { reload: vi.fn() } as any;
    const response = createMockPush();
    const mockChannel = {
      on: vi.fn(),
      push: vi.fn().mockReturnValue(response),
      join: vi.fn(),
    };
    mockCache.clean.mockResolvedValue(3);
    device['initListeners'](mockChannel as any);
    const deleteHandler = mockChannel.on.mock.calls.find(
      (call) => call[0] === 'delete'
    )?.[1];

    await deleteHandler({
      resource: 'cache',
      opts: { type: 'all', urls: [], ref: 'cache-clear' },
    });

    expect(mockCache.clean).toHaveBeenCalledOnce();
    expect(mockChannel.push).toHaveBeenCalledWith('res:delete', {
      result: { success: true, deleted: 3 },
      ref: 'cache-clear',
    });
    expect(window.location.reload).not.toHaveBeenCalled();

    response._trigger('ok');

    expect(window.location.reload).toHaveBeenCalledOnce();
    window.location = originalLocation;
  });

  it('rejects an empty category clear without deleting or reloading', async () => {
    const response = createMockPush();
    const mockChannel = {
      on: vi.fn(),
      push: vi.fn().mockReturnValue(response),
      join: vi.fn(),
    };
    device['initListeners'](mockChannel as any);
    const deleteHandler = mockChannel.on.mock.calls.find(
      (call) => call[0] === 'delete'
    )?.[1];

    await deleteHandler({
      resource: 'cache',
      opts: { type: 'media', urls: [], ref: 'invalid-clear' },
    });

    expect(mockCache.clean).not.toHaveBeenCalled();
    expect(mockChannel.push).toHaveBeenCalledWith('res:delete', {
      result: {
        success: false,
        error: 'At least one URL is required when clearing a cache category',
      },
      ref: 'invalid-clear',
    });
  });

  it('reloads after a bounded timeout when the delete acknowledgement is lost', async () => {
    vi.useFakeTimers();
    const originalLocation = window.location;
    delete (window as any).location;
    window.location = { reload: vi.fn() } as any;
    const mockChannel = {
      on: vi.fn(),
      push: vi.fn().mockReturnValue(createMockPush()),
      join: vi.fn(),
    };
    mockCache.clean.mockResolvedValue(1);
    device['initListeners'](mockChannel as any);
    const deleteHandler = mockChannel.on.mock.calls.find(
      (call) => call[0] === 'delete'
    )?.[1];

    const handled = deleteHandler({
      resource: 'cache',
      opts: { type: 'all', urls: [], ref: 'cache-clear' },
    });
    await vi.advanceTimersByTimeAsync(0);
    await handled;
    await vi.advanceTimersByTimeAsync(1_000);

    expect(window.location.reload).toHaveBeenCalledOnce();
    window.location = originalLocation;
    vi.useRealTimers();
  });

  const toastText = () => document.getElementById(DEVICE_TOAST_ID)?.textContent;

  it('installs the target of an update command', async () => {
    device['maintenanceToastDelayMs'] = 0;
    mockIntegration.update = vi.fn().mockResolvedValue(undefined);
    const mockChannel = { on: vi.fn(), push: vi.fn(), join: vi.fn() };
    device['initListeners'](mockChannel as any);
    const commandHandler = mockChannel.on.mock.calls.find(
      (call) => call[0] === 'command'
    )?.[1];
    const target = { version: '1.3.0', url: 'https://u.example/a.json' };

    await commandHandler({ command: 'update_app', target });
    await vi.waitFor(() =>
      expect(mockIntegration.update).toHaveBeenCalledWith(target)
    );
    expect(mockChannel.push).not.toHaveBeenCalled();
  });

  it('asks the server what to install when updated from the menu', async () => {
    device['maintenanceToastDelayMs'] = 0;
    mockIntegration.updateFirmware = vi.fn().mockResolvedValue(undefined);
    const push = createMockPush();
    const mockChannel = {
      on: vi.fn(),
      push: vi.fn().mockReturnValue(push),
      join: vi.fn(),
    };
    device['initListeners'](mockChannel as any);
    const target = { version: '03.30.85', url: 'https://u.example/f.epk' };

    const updating = device.updateFirmware();
    await vi.waitFor(() =>
      expect(mockChannel.push).toHaveBeenCalledWith('update:target', {
        command: 'update_firmware',
      })
    );
    push._trigger('ok', { target });
    await updating;

    expect(mockIntegration.updateFirmware).toHaveBeenCalledWith(target);
  });

  it.each([
    ['restart_app', 'restart', 'Restarting app'],
    ['restart_device', 'reboot', 'Rebooting'],
    ['update_app', 'update', 'Checking for app updates'],
    ['update_firmware', 'updateFirmware', 'Checking for firmware updates'],
    ['shutdown', 'shutdown', 'Shutting down'],
  ])(
    'shows a toast before running the %s command',
    async (command, method, message) => {
      vi.useFakeTimers();
      device['maintenanceToastDelayMs'] = MAINTENANCE_TOAST_DELAY_MS;
      mockIntegration[method] = vi.fn().mockResolvedValue(undefined);
      const expectExit = vi.spyOn(device['errorReporter'], 'expectExit');
      const mockChannel = { on: vi.fn(), push: vi.fn(), join: vi.fn() };
      device['initListeners'](mockChannel as any);
      const commandHandler = mockChannel.on.mock.calls.find(
        (call) => call[0] === 'command'
      )?.[1];

      await commandHandler({ command });

      expect(toastText()).toBe(message);
      expect(mockIntegration[method]).not.toHaveBeenCalled();
      expect(expectExit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(MAINTENANCE_TOAST_DELAY_MS);
      expect(mockIntegration[method]).toHaveBeenCalledOnce();
      expect(expectExit).toHaveBeenCalledOnce();
      vi.useRealTimers();
    }
  );

  it.each([
    ['refresh', 'Refreshing'],
    ['clear_cache', 'Clearing cache'],
    ['device_removed', 'Device removed, resetting'],
  ])('shows a toast for the %s command', async (command, message) => {
    const originalLocation = window.location;
    delete (window as any).location;
    window.location = { reload: vi.fn() } as any;
    const mockChannel = { on: vi.fn(), push: vi.fn(), join: vi.fn() };
    device['initListeners'](mockChannel as any);
    const commandHandler = mockChannel.on.mock.calls.find(
      (call) => call[0] === 'command'
    )?.[1];

    await commandHandler({ command });

    expect(toastText()).toBe(message);
    expect(window.location.reload).toHaveBeenCalledOnce();
    window.location = originalLocation;
  });

  it('shows a failure toast and reports instead of rejecting when an action fails', async () => {
    mockIntegration.reboot = vi.fn().mockRejectedValue(new Error('denied'));
    const report = vi.spyOn(device['errorReporter'], 'report');
    const resumeSession = vi.spyOn(device['errorReporter'], 'resumeSession');

    await expect(device.reboot()).resolves.toBeUndefined();

    expect(toastText()).toBe('Reboot failed');
    expect(resumeSession).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({ category: 'device' })
    );
  });

  it('shows no toast for actions the platform does not support', async () => {
    document.getElementById(DEVICE_TOAST_ID)?.remove();
    delete mockIntegration.shutdown;

    await device.shutdown();

    expect(document.getElementById(DEVICE_TOAST_ID)).toBeNull();
  });

  it('shows clearing toasts for a dashboard clear-all cache request', async () => {
    const mockChannel = {
      on: vi.fn(),
      push: vi.fn().mockReturnValue(createMockPush()),
      join: vi.fn(),
    };
    mockCache.clean.mockRejectedValue(new Error('locked'));
    device['initListeners'](mockChannel as any);
    const deleteHandler = mockChannel.on.mock.calls.find(
      (call) => call[0] === 'delete'
    )?.[1];

    await deleteHandler({
      resource: 'cache',
      opts: { type: 'all', urls: [], ref: 'cache-clear-failed' },
    });

    expect(toastText()).toBe('Clearing cache failed');
  });

  it('delays a dashboard clear-all cache request until the toast has shown', async () => {
    vi.useFakeTimers();
    device['maintenanceToastDelayMs'] = MAINTENANCE_TOAST_DELAY_MS;
    const mockChannel = {
      on: vi.fn(),
      push: vi.fn().mockReturnValue(createMockPush()),
      join: vi.fn(),
    };
    mockCache.clean.mockResolvedValue(2);
    device['initListeners'](mockChannel as any);
    const deleteHandler = mockChannel.on.mock.calls.find(
      (call) => call[0] === 'delete'
    )?.[1];

    const handled = deleteHandler({
      resource: 'cache',
      opts: { type: 'all', urls: [], ref: 'cache-clear-delayed' },
    });

    expect(toastText()).toBe('Clearing cache');
    expect(mockCache.clean).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(MAINTENANCE_TOAST_DELAY_MS);
    await handled;
    expect(mockCache.clean).toHaveBeenCalledOnce();
    expect(mockChannel.push).toHaveBeenCalledWith('res:delete', {
      result: { success: true, deleted: 2 },
      ref: 'cache-clear-delayed',
    });
    vi.clearAllTimers();
    vi.useRealTimers();
  });
});

describe('Device - Channel Updates', () => {
  let device: Device;
  let mockIntegration: any;
  let mockStorageIntegration: any;

  beforeEach(() => {
    mockIntegration = {
      getCredentials: vi.fn(),
      getMachineGUID: vi.fn(),
      removeCredentials: vi.fn().mockResolvedValue(undefined),
    };

    mockStorageIntegration = {
      getItem: vi.fn(),
      setItem: vi.fn(),
      removeItem: vi.fn(),
    };

    device = new Device(mockIntegration, mockStorageIntegration, {
      cache: { maxItems: 100 },
    });
  });

  it('should handle channel_updated event and update channel default_playlist_id', async () => {
    // Create a mock Phoenix channel
    const mockChannel = {
      on: vi.fn(),
      push: vi.fn(),
      join: vi.fn(),
    };

    // Set up mock channels on the device
    device['channels'] = [
      {
        attrs: {
          // API responses contain numeric channel IDs.
          id: 123,
          name: 'Test Channel',
          default_playlist_id: '100',
        },
      } as any,
      {
        attrs: {
          id: '456',
          name: 'Another Channel',
          default_playlist_id: '200',
        },
      } as any,
    ];

    // Call initListeners to set up the handlers
    device['initListeners'](mockChannel as any);

    // Find the 'channel_updated' event handler
    const channelUpdatedHandler = mockChannel.on.mock.calls.find(
      (call) => call[0] === 'channel_updated'
    )?.[1];

    expect(channelUpdatedHandler).toBeDefined();

    // Simulate the channel_updated event
    await channelUpdatedHandler({
      event: 'channel_updated',
      channel_id: 123,
      default_playlist_id: 999,
    });

    // Verify that the channel's default_playlist_id was updated
    expect(device['channels'][0].attrs.default_playlist_id).toBe('999');

    // Verify that the other channel was not affected
    expect(device['channels'][1].attrs.default_playlist_id).toBe('200');
  });

  it('refetches channels after channel events so the offline cache stays current', async () => {
    const mockChannel = { on: vi.fn(), push: vi.fn(), join: vi.fn() };
    const sync = vi
      .spyOn(device as any, 'syncChannels')
      .mockResolvedValue(undefined);
    device['channels'] = [
      { attrs: { id: 1, name: 'A', default_playlist_id: '100' } } as any,
      { attrs: { id: 2, name: 'B', default_playlist_id: '200' } } as any,
    ];
    device['initListeners'](mockChannel as any);
    const handler = (event: string) =>
      mockChannel.on.mock.calls.find((call) => call[0] === event)![1];

    // Without a started device there is no channel list to refresh yet.
    await handler('channel_updated')({ channel_id: 1, default_playlist_id: 5 });
    expect(sync).not.toHaveBeenCalled();

    device['id'] = 'd1';
    await handler('channel_updated')({ channel_id: 1, default_playlist_id: 6 });
    // An unchanged default playlist needs no refresh.
    await handler('channel_updated')({ channel_id: 1, default_playlist_id: 6 });
    await handler('channel_added')({
      channel: { id: 3, name: 'C', timezone: 'UTC', default_playlist_id: 7 },
    });
    await handler('channel_removed')({ channel_id: 2 });

    expect(sync).toHaveBeenCalledTimes(3);
    expect(sync).toHaveBeenCalledWith('d1');
  });

  it('should handle channel_updated event with null default_playlist_id', async () => {
    const mockChannel = {
      on: vi.fn(),
      push: vi.fn(),
      join: vi.fn(),
    };

    device['channels'] = [
      {
        attrs: {
          id: 123,
          name: 'Test Channel',
          default_playlist_id: '100',
        },
      } as any,
    ];
    const queuedLayer = {};
    const clear = vi.fn();
    const layers = [queuedLayer];
    const contentQueue = {
      layers,
      get length() {
        return layers.length;
      },
      time: 5000,
      remove: vi.fn((layer) => {
        const index = layers.indexOf(layer);
        layers.splice(index, 1);
        return contentQueue;
      }),
    };
    device['player'] = { clear } as any;
    device['contentQueue'] = contentQueue as any;

    device['initListeners'](mockChannel as any);

    const channelUpdatedHandler = mockChannel.on.mock.calls.find(
      (call) => call[0] === 'channel_updated'
    )?.[1];

    expect(channelUpdatedHandler).toBeDefined();

    // Simulate the channel_updated event with null default_playlist_id
    await channelUpdatedHandler({
      event: 'channel_updated',
      channel_id: 123,
      default_playlist_id: null,
    });

    // Verify that the channel's default_playlist_id was set to undefined
    expect(device['channels'][0].attrs.default_playlist_id).toBeUndefined();
    expect(device['channelGeneration']).toBe(1);
    expect(clear).toHaveBeenCalledOnce();
    expect(contentQueue.remove).toHaveBeenCalledWith(queuedLayer);
    expect(device['contentQueue']!.length).toBe(0);
    expect(device['contentQueue']!.time).toBe(0);
  });

  it('should not update if channel is not found', async () => {
    const mockChannel = {
      on: vi.fn(),
      push: vi.fn(),
      join: vi.fn(),
    };

    device['channels'] = [
      {
        attrs: {
          id: '123',
          name: 'Test Channel',
          default_playlist_id: '100',
        },
      } as any,
    ];

    device['initListeners'](mockChannel as any);

    const channelUpdatedHandler = mockChannel.on.mock.calls.find(
      (call) => call[0] === 'channel_updated'
    )?.[1];

    expect(channelUpdatedHandler).toBeDefined();

    // Simulate the channel_updated event for a non-existent channel
    await channelUpdatedHandler({
      event: 'channel_updated',
      channel_id: 999,
      default_playlist_id: 888,
    });

    // Verify that the existing channel was not affected
    expect(device['channels'][0].attrs.default_playlist_id).toBe('100');
  });

  it('should handle channel_added event and add new channel to list', async () => {
    const mockChannel = {
      on: vi.fn(),
      push: vi.fn(),
      join: vi.fn(),
    };

    device['channels'] = [
      {
        attrs: {
          id: '123',
          name: 'Existing Channel',
          default_playlist_id: '100',
        },
      } as any,
    ];

    device['initListeners'](mockChannel as any);

    const channelAddedHandler = mockChannel.on.mock.calls.find(
      (call) => call[0] === 'channel_added'
    )?.[1];

    expect(channelAddedHandler).toBeDefined();

    // Simulate the channel_added event
    await channelAddedHandler({
      event: 'channel_added',
      channel: {
        id: 456,
        name: 'New Channel',
        timezone: 'Europe/Amsterdam',
        default_playlist_id: 789,
        entries: [],
      },
    });

    // Verify that the new channel was added
    expect(device['channels'].length).toBe(2);
    expect(device['channels'][1].attrs.id).toBe('456');
    expect(device['channels'][1].attrs.name).toBe('New Channel');
    expect(device['channels'][1].attrs.default_playlist_id).toBe('789');
  });

  it('should handle channel_removed event and remove channel from list', async () => {
    const mockChannel = {
      on: vi.fn(),
      push: vi.fn(),
      join: vi.fn(),
    };

    device['channels'] = [
      {
        attrs: {
          id: '123',
          name: 'Channel 1',
          default_playlist_id: '100',
        },
      } as any,
      {
        attrs: {
          id: '456',
          name: 'Channel 2',
          default_playlist_id: '200',
        },
      } as any,
    ];
    device['channelIndex'] = 1;

    device['initListeners'](mockChannel as any);

    const channelRemovedHandler = mockChannel.on.mock.calls.find(
      (call) => call[0] === 'channel_removed'
    )?.[1];

    expect(channelRemovedHandler).toBeDefined();

    // Simulate the channel_removed event
    await channelRemovedHandler({
      event: 'channel_removed',
      channel_id: 456,
    });

    // Verify that the channel was removed
    expect(device['channels'].length).toBe(1);
    expect(device['channels'][0].attrs.id).toBe('123');

    // Verify that channelIndex was reset since it was pointing to the removed channel
    expect(device['channelIndex']).toBe(0);
  });

  it('should not affect channels when removing non-existent channel', async () => {
    const mockChannel = {
      on: vi.fn(),
      push: vi.fn(),
      join: vi.fn(),
    };

    device['channels'] = [
      {
        attrs: {
          id: '123',
          name: 'Channel 1',
          default_playlist_id: '100',
        },
      } as any,
    ];

    device['initListeners'](mockChannel as any);

    const channelRemovedHandler = mockChannel.on.mock.calls.find(
      (call) => call[0] === 'channel_removed'
    )?.[1];

    expect(channelRemovedHandler).toBeDefined();

    // Simulate the channel_removed event for a non-existent channel
    await channelRemovedHandler({
      event: 'channel_removed',
      channel_id: 999,
    });

    // Verify that the existing channel was not affected
    expect(device['channels'].length).toBe(1);
    expect(device['channels'][0].attrs.id).toBe('123');
  });

  it('should clear active playback when a playlist is updated', async () => {
    const mockChannel = {
      on: vi.fn(),
      push: vi.fn(),
      join: vi.fn(),
    };
    const queuedLayer = {};
    const clear = vi.fn();
    const layers = [queuedLayer];
    const contentQueue = {
      layers,
      get length() {
        return layers.length;
      },
      time: 5000,
      remove: vi.fn((layer) => {
        layers.splice(layers.indexOf(layer), 1);
        return contentQueue;
      }),
    };
    device['player'] = { clear } as any;
    device['contentQueue'] = contentQueue as any;
    device['initListeners'](mockChannel as any);

    const playlistUpdatedHandler = mockChannel.on.mock.calls.find(
      (call) => call[0] === 'playlist_updated'
    )?.[1];

    expect(playlistUpdatedHandler).toBeDefined();

    await playlistUpdatedHandler({
      event: 'playlist_updated',
      playlist_id: 100,
    });

    expect(device['channelGeneration']).toBe(1);
    expect(clear).toHaveBeenCalledOnce();
    expect(contentQueue.remove).toHaveBeenCalledWith(queuedLayer);
    expect(contentQueue.length).toBe(0);
    expect(contentQueue.time).toBe(0);
  });
});

describe('Device - Programming queue', () => {
  let device: Device;

  const layer = (duration: number) =>
    ({ duration: () => duration, unload: vi.fn() }) as unknown as Layer;

  const setup = (...layers: Layer[]) => {
    const queue = new Playlist('content-queue', {} as any);
    layers.forEach((entry) => {
      queue.add(entry);
      device['programmingPlaylists'].set(entry, '{}');
    });
    const play = vi.fn();
    const stop = vi.fn();
    const discard = vi.fn();
    device['contentQueue'] = queue;
    device['player'] = { play, stop } as any;
    device['renderer'] = { discard } as any;
    return { queue, play, stop, discard };
  };

  beforeEach(() => {
    device = new Device(
      {
        getCredentials: vi.fn(),
        getMachineGUID: vi.fn(),
        removeCredentials: vi.fn(),
      } as any,
      { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() } as any,
      { cache: { maxItems: 100 } }
    );
  });

  it('drops programming that finished its pass and keeps the position', () => {
    const previous = layer(20000);
    const next = layer(24000);
    const { queue, play, stop, discard } = setup(previous, next);
    const wake = vi.fn();
    device['wakeProgramming'] = wake;
    queue.time = 20500;

    device['retireFinishedProgramming']();

    expect(queue.layers).toEqual([next]);
    expect(queue.time).toBe(500);
    expect(discard).toHaveBeenCalledWith(previous);
    expect(stop).toHaveBeenCalledOnce();
    expect(stop.mock.invocationCallOrder[0]).toBeLessThan(
      play.mock.invocationCallOrder[0]
    );
    expect(play).toHaveBeenCalledWith({ loop: true });
    expect(wake).toHaveBeenCalledOnce();
  });

  it('keeps the queue while the first layer is still playing', () => {
    const { queue, play } = setup(layer(20000), layer(24000));
    queue.time = 19950;

    device['retireFinishedProgramming']();

    expect(queue.length).toBe(2);
    expect(play).not.toHaveBeenCalled();
  });

  it('never empties a queue with a single looping layer', () => {
    const only = layer(20000);
    const { queue, play } = setup(only);
    queue.time = 25000;

    device['retireFinishedProgramming']();

    expect(queue.layers).toEqual([only]);
    expect(play).not.toHaveBeenCalled();
  });

  it('reports the playlist and channel at the queue position', () => {
    const previous = layer(20000);
    const next = layer(24000);
    const { queue } = setup(previous, next);
    device['playbackSources'].set(previous, {
      playlist: 'Old',
      channel: 'Lobby',
    });
    device['playbackSources'].set(next, { playlist: 'New', channel: 'Lobby' });

    queue.time = 5000;
    expect(device.getPlaybackInfo()).toEqual({
      playlist: 'Old',
      channel: 'Lobby',
    });
    queue.time = 21000;
    expect(device.getPlaybackInfo()).toEqual({
      playlist: 'New',
      channel: 'Lobby',
    });
  });

  it('reports nothing while the queue is empty', () => {
    setup();
    expect(device.getPlaybackInfo()).toBeUndefined();
  });

  it('leaves automation content alone', () => {
    const interruption = layer(20000);
    const { queue, play } = setup(layer(24000));
    queue.add(interruption, 0);
    queue.time = 21000;

    device['retireFinishedProgramming']();

    expect(queue.length).toBe(2);
    expect(play).not.toHaveBeenCalled();
  });
});

describe('Device - Pincode Polling', () => {
  let device: Device;
  let mockIntegration: any;
  let mockStorageIntegration: any;
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();

    mockIntegration = {
      getCredentials: vi.fn(),
      getSetting: vi.fn(),
      getMachineGUID: vi.fn().mockResolvedValue('test-hardware-id'),
      removeCredentials: vi.fn(),
      storeCredentials: vi.fn(),
      getLocation: vi.fn().mockResolvedValue({ latitude: 0, longitude: 0 }),
      getTimezone: vi.fn().mockResolvedValue('UTC'),
    };

    mockStorageIntegration = {
      getItem: vi.fn(),
      setItem: vi.fn(),
      removeItem: vi.fn(),
    };

    device = new Device(mockIntegration, mockStorageIntegration, {
      cache: { maxItems: 100 },
    });
    device['baseUrl'] = 'http://localhost:4000';

    fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([true, false])(
    'registers with optional geolocation (available: %s)',
    async (available) => {
      vi.stubGlobal('navigator', {
        geolocation: {
          getCurrentPosition: vi.fn((success) => {
            if (available) {
              success({ coords: { latitude: 59.33, longitude: 18.07 } });
            }
          }),
        },
      });
      mockIntegration.getLocation = getBrowserLocation;
      fetchSpy.mockResolvedValue({
        status: 201,
        json: async () => ({ data: { pincode: 'ABC123' } }),
      });

      try {
        const pincodePromise = device['requestPincode']('test-hardware-id');
        await vi.advanceTimersByTimeAsync(5000);

        await expect(pincodePromise).resolves.toBe('ABC123');
        expect(fetchSpy).toHaveBeenCalledOnce();
        expect(fetchSpy.mock.calls[0][0]).toBe(
          'http://localhost:4000/registrations'
        );
        expect(JSON.parse(fetchSpy.mock.calls[0][1].body)).toEqual({
          hardware_id: 'test-hardware-id',
          timezone: 'UTC',
          ...(available
            ? { location: { latitude: 59.33, longitude: 18.07 } }
            : {}),
        });
      } finally {
        vi.unstubAllGlobals();
      }
    }
  );

  it('should keep retrying pincode request when network is unavailable', async () => {
    // First 3 calls fail with network error, 4th succeeds
    fetchSpy
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({
        status: 201,
        json: async () => ({ data: { pincode: 'ABC123' } }),
      });

    // Start the pincode request (it will await the first fetch which rejects)
    const pincodePromise = device['requestPincode']('test-hardware-id');

    // Advance through the backoff delays for each retry
    // Retry 1: 1s delay (1000 * 2^0)
    // Retry 1: 1s delay (1000 * 2^0)
    await vi.advanceTimersByTimeAsync(1000);
    // Retry 2: 2s delay (1000 * 2^1)
    await vi.advanceTimersByTimeAsync(2000);
    // Retry 3: 4s delay (1000 * 2^2)
    await vi.advanceTimersByTimeAsync(4000);

    const pincode = await pincodePromise;

    expect(pincode).toBe('ABC123');
    expect(fetchSpy).toHaveBeenCalledTimes(4);

    // Verify all calls were to the registrations endpoint
    for (const call of fetchSpy.mock.calls) {
      expect(call[0]).toBe('http://localhost:4000/registrations');
    }
  });

  it('should stop retrying when device is closing', async () => {
    // All calls fail
    fetchSpy.mockRejectedValue(new TypeError('Failed to fetch'));

    const pincodePromise = device['requestPincode']('test-hardware-id');

    // Attach a catch handler immediately to prevent unhandled rejection
    const resultPromise = pincodePromise.catch((e) => e);

    // Let the first retry happen
    await vi.advanceTimersByTimeAsync(1000);

    // Signal closing
    device['closing'] = true;

    // Advance past the next backoff so the loop checks `closing`
    await vi.advanceTimersByTimeAsync(2000);

    const error = await resultPromise;
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('Pincode request cancelled: device is closing');
  });

  it('should use exponential backoff between retries', async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

    // Fail 3 times then succeed
    fetchSpy
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({
        status: 201,
        json: async () => ({ data: { pincode: 'XYZ789' } }),
      });

    const pincodePromise = device['requestPincode']('test-hardware-id');

    // Advance through each backoff delay
    await vi.advanceTimersByTimeAsync(1000); // 1st retry: 1s
    await vi.advanceTimersByTimeAsync(2000); // 2nd retry: 2s
    await vi.advanceTimersByTimeAsync(4000); // 3rd retry: 4s

    await pincodePromise;

    // Find the setTimeout calls used for backoff delays
    const backoffCalls = setTimeoutSpy.mock.calls.filter(
      (call) => typeof call[1] === 'number' && call[1] >= 1000
    );

    // Verify exponential backoff: 1s, 2s, 4s
    expect(backoffCalls.length).toBeGreaterThanOrEqual(3);
    expect(backoffCalls[0][1]).toBe(1000);
    expect(backoffCalls[1][1]).toBe(2000);
    expect(backoffCalls[2][1]).toBe(4000);
  });

  it('should store flattened org and network names from recovery response', async () => {
    const originalLocation = window.location;
    delete (window as any).location;
    window.location = {
      reload: vi.fn(() => {
        device['closing'] = true;
      }),
    } as any;

    fetchSpy.mockResolvedValueOnce({
      status: 200,
      json: async () => ({
        data: {
          id: 'device-1',
          name: 'Device 1',
          token: 'token-1',
          organization_name: 'Org Alpha',
          network_name: 'Network One',
        },
      }),
    });

    const pincodePromise = device['requestPincode']('test-hardware-id');
    const resultPromise = pincodePromise.catch((e) => e);

    // Let the retry delay elapse so loop exits after closing is set by reload()
    await vi.advanceTimersByTimeAsync(1000);
    const error = await resultPromise;

    expect(mockIntegration.storeCredentials).toHaveBeenCalledWith(
      JSON.stringify({
        device: {
          id: 'device-1',
          name: 'Device 1',
          token: 'token-1',
          organizationName: 'Org Alpha',
          networkName: 'Network One',
        },
      })
    );
    expect(window.location.reload).toHaveBeenCalled();
    expect(error).toBeInstanceOf(Error);

    window.location = originalLocation;
  });

  it('should not retry the registration request after a successful recovery', async () => {
    const reloadMock = vi.fn();
    const originalLocation = window.location;
    delete (window as any).location;
    window.location = {
      reload: vi.fn(() => {
        reloadMock();
      }),
    } as any;

    // Server returns 200 for recovery on first call
    fetchSpy.mockResolvedValueOnce({
      status: 200,
      json: async () => ({
        data: { id: 'dev-1', name: 'Device', token: 'tok-1' },
      }),
    });

    // If the bug is present a second fetch would be made with status 201, causing
    // the registration (pincode) flow to start even though credentials were stored.
    fetchSpy.mockResolvedValueOnce({
      status: 201,
      json: async () => ({ data: { pincode: 'SHOULDNOTBEUSED' } }),
    });

    const pincodePromise = device['requestPincode']('test-hardware-id').catch(
      (e: Error) => e.message
    );

    // Flush microtasks so the fetch and credential-store steps complete
    await vi.advanceTimersByTimeAsync(0);

    // Close the device to stop the idle loop and let the promise settle
    device['closing'] = true;
    await vi.advanceTimersByTimeAsync(2000);

    const result = await pincodePromise;

    // The function must exit via closing, not via a pincode return
    expect(result).toBe('Pincode request cancelled: device is closing');

    // Only one fetch call (the recovery request) - no retry should have occurred
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(reloadMock).toHaveBeenCalledTimes(1);

    window.location = originalLocation;
  });

  it('should throw when recovery is blocked for security reasons', async () => {
    fetchSpy.mockResolvedValueOnce({
      status: 403,
      json: async () => ({
        error: 'Device recovery blocked for security reasons',
        error_code: 'recovery_blocked',
      }),
    });

    await expect(device['requestPincode']('test-hardware-id')).rejects.toThrow(
      'Device recovery blocked for security reasons'
    );

    // Must not keep retrying when the backend explicitly blocks recovery
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('Device - Metadata Names', () => {
  let device: Device;
  let mockIntegration: any;

  beforeEach(() => {
    mockIntegration = {
      getCredentials: vi.fn(),
      getSetting: vi.fn(),
    };

    device = new Device(mockIntegration, {} as any);
    device['baseUrl'] = 'http://localhost:4000';
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should return organization/network names directly from flattened credentials', async () => {
    mockIntegration.getCredentials.mockResolvedValue(
      JSON.stringify({
        device: {
          id: 'device-1',
          name: 'Device 1',
          token: 'token-1',
          organizationName: 'Org Alpha',
          networkName: 'Network One',
        },
      })
    );

    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    await expect(device.getOrganizationName()).resolves.toBe('Org Alpha');
    await expect(device.getCastmillNetworkName()).resolves.toBe('Network One');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('should fall back to channels metadata when flattened names are missing', async () => {
    mockIntegration.getCredentials.mockResolvedValue(
      JSON.stringify({
        device: {
          id: 'device-1',
          name: 'Device 1',
          token: 'token-1',
        },
      })
    );

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          data: [
            {
              organization_name: 'Org Beta',
              network_name: 'Network Two',
            },
          ],
        }),
      })
    );

    await expect(device.getOrganizationName()).resolves.toBe('Org Beta');
    await expect(device.getCastmillNetworkName()).resolves.toBe('Network Two');
  });
});

describe('Device - Registration Payload Normalization', () => {
  let device: Device;
  let mockIntegration: any;

  beforeEach(() => {
    mockIntegration = {
      getCredentials: vi.fn(),
      getSetting: vi.fn(),
      getMachineGUID: vi.fn().mockResolvedValue('test-hardware-id'),
      storeCredentials: vi.fn(),
      getLocation: vi.fn().mockResolvedValue({ latitude: 0, longitude: 0 }),
      getTimezone: vi.fn().mockResolvedValue('UTC'),
    };

    device = new Device(mockIntegration, {} as any, {
      cache: { maxItems: 100 },
    });
    device['baseUrl'] = 'http://localhost:4000';
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should store flattened credentials from device:registered payload', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        status: 201,
        json: async () => ({ data: { pincode: 'ABC123' } }),
      })
    );

    const { mockPhoenixChannel } = installPhoenixMocks();

    const originalLocation = window.location;
    delete (window as any).location;
    window.location = { reload: vi.fn() } as any;

    await device.register('test-hardware-id');

    const onCall = mockPhoenixChannel.on.mock.calls.find(
      (call) => call[0] === 'device:registered'
    );
    expect(onCall).toBeDefined();

    const handler = onCall![1];
    await handler({
      device: {
        id: 'device-1',
        name: 'Device 1',
        token: 'token-1',
        organizationName: 'Org Gamma',
        networkName: 'Network Three',
      },
    });

    expect(mockIntegration.storeCredentials).toHaveBeenCalledWith(
      JSON.stringify({
        device: {
          id: 'device-1',
          name: 'Device 1',
          token: 'token-1',
          organizationName: 'Org Gamma',
          networkName: 'Network Three',
        },
      })
    );
    expect(window.location.reload).toHaveBeenCalled();

    window.location = originalLocation;
  });
});

describe('Device - Registration pincode renewal', () => {
  let device: Device;
  let mockIntegration: any;
  let fetchSpy: ReturnType<typeof vi.fn>;
  let originalLocation: Location;

  const created = (pincode: string) => ({
    status: 201,
    json: async () => ({ data: { pincode } }),
  });

  beforeEach(() => {
    mockIntegration = {
      getCredentials: vi.fn(),
      getSetting: vi.fn(),
      getMachineGUID: vi.fn().mockResolvedValue('test-hardware-id'),
      storeCredentials: vi.fn(),
      getLocation: vi.fn().mockResolvedValue({ latitude: 0, longitude: 0 }),
      getTimezone: vi.fn().mockResolvedValue('UTC'),
    };
    device = new Device(mockIntegration, {} as any, {
      cache: { maxItems: 100 },
    });
    device['baseUrl'] = 'http://localhost:4000';
    fetchSpy = vi.fn().mockResolvedValueOnce(created('OLDCODE111'));
    vi.stubGlobal('fetch', fetchSpy);
    originalLocation = window.location;
    delete (window as any).location;
    window.location = { reload: vi.fn() } as any;
  });

  afterEach(() => {
    window.location = originalLocation as any;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  // Registers with OLDCODE111; the next channel the device joins is returned.
  async function registerWithRenewal() {
    const { mockPhoenixChannel: first, mockSocket } = installPhoenixMocks();
    const second = createMockPhoenixChannel();
    mockSocket.channel.mockReturnValueOnce(first).mockReturnValueOnce(second);
    const pincodes: string[] = [];
    device.on('pincode', (pincode) => pincodes.push(pincode));

    await expect(device.register('test-hardware-id')).resolves.toBe(
      'OLDCODE111'
    );
    return { first, second, mockSocket, pincodes };
  }

  const handler = (channel: any, event: string) =>
    channel.on.mock.calls.find((call: any[]) => call[0] === event)?.[1];

  it('shows a new pincode when the server refuses the old one on rejoin', async () => {
    fetchSpy.mockResolvedValueOnce(created('NEWCODE222'));
    const { first, second, mockSocket, pincodes } = await registerWithRenewal();
    expect(mockSocket.channel).toHaveBeenLastCalledWith(
      'register:test-hardware-id',
      { pincode: 'OLDCODE111', renews: true }
    );

    first._joinPush._trigger('error', { reason: 'unauthorized' });
    // A second refusal while renewing asks for one pincode only.
    first._joinPush._trigger('error', { reason: 'unauthorized' });

    await vi.waitFor(() => expect(pincodes).toEqual(['NEWCODE222']));
    expect(first.leave).toHaveBeenCalledOnce();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(mockSocket.channel).toHaveBeenLastCalledWith(
      'register:test-hardware-id',
      { pincode: 'NEWCODE222', renews: true }
    );
    expect(second.join).toHaveBeenCalledOnce();
    expect(handler(second, 'device:registered')).toBeDefined();
  });

  it('shows a new pincode when the server stops keeping the old one', async () => {
    fetchSpy.mockResolvedValueOnce(created('NEWCODE222'));
    const { first, mockSocket, pincodes } = await registerWithRenewal();

    handler(first, 'registration:expired')({});

    await vi.waitFor(() => expect(pincodes).toEqual(['NEWCODE222']));
    expect(first.leave).toHaveBeenCalledOnce();
    expect(mockSocket.channel).toHaveBeenLastCalledWith(
      'register:test-hardware-id',
      { pincode: 'NEWCODE222', renews: true }
    );
  });

  it('spaces out renewals the server keeps refusing', async () => {
    fetchSpy
      .mockResolvedValueOnce(created('NEWCODE222'))
      .mockResolvedValueOnce(created('NEWCODE333'));
    const { first, second, mockSocket, pincodes } = await registerWithRenewal();
    const third = createMockPhoenixChannel();
    mockSocket.channel.mockReturnValueOnce(third);
    const flush = async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve();
    };

    vi.useFakeTimers();
    try {
      // The first renewal is immediate.
      first._joinPush._trigger('error', { reason: 'unauthorized' });
      await flush();
      expect(pincodes).toEqual(['NEWCODE222']);
      expect(fetchSpy).toHaveBeenCalledTimes(2);

      // The new pincode is refused too: the next POST waits.
      second._joinPush._trigger('error', { reason: 'unauthorized' });
      await flush();
      await vi.advanceTimersByTimeAsync(999);
      await flush();
      expect(fetchSpy).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(1);
      await flush();
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect(pincodes).toEqual(['NEWCODE222', 'NEWCODE333']);

      // An accepted pincode resets the backoff.
      third._joinPush._trigger('ok', {});
      expect(device['pincodeRenewals']).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a renewal whose location lookup fails', async () => {
    fetchSpy.mockResolvedValueOnce(created('NEWCODE222'));
    const { first, mockSocket, pincodes } = await registerWithRenewal();
    mockIntegration.getLocation.mockRejectedValueOnce(new Error('no fix'));

    vi.useFakeTimers();
    try {
      handler(first, 'registration:expired')({});
      // The failed attempt is retried after the backoff, not dropped.
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(() => expect(pincodes).toEqual(['NEWCODE222']));
    } finally {
      vi.useRealTimers();
    }
    expect(mockSocket.channel).toHaveBeenLastCalledWith(
      'register:test-hardware-id',
      { pincode: 'NEWCODE222', renews: true }
    );
  });

  it('stops renewing once the device is closing', async () => {
    const { first, pincodes } = await registerWithRenewal();
    mockIntegration.getLocation.mockRejectedValue(new Error('no fix'));

    vi.useFakeTimers();
    try {
      // The first renewal is immediate and fails.
      handler(first, 'registration:expired')({});
      await vi.advanceTimersByTimeAsync(0);
      expect(mockIntegration.getLocation).toHaveBeenCalledTimes(2);

      // Closing during the backoff ends the retries.
      device['closing'] = true;
      await vi.advanceTimersByTimeAsync(60_000);
    } finally {
      vi.useRealTimers();
    }

    expect(mockIntegration.getLocation).toHaveBeenCalledTimes(2);
    expect(pincodes).toEqual([]);
  });

  it('keeps its pincode on other join errors', async () => {
    const { first, pincodes } = await registerWithRenewal();

    first._joinPush._trigger('error', { reason: 'join crashed' });
    await Promise.resolve();

    expect(first.leave).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(pincodes).toEqual([]);
  });

  it('logs in when the pincode was claimed while it was away', async () => {
    fetchSpy.mockResolvedValueOnce({
      status: 200,
      json: async () => ({
        data: { id: 'device-1', name: 'Lobby', token: 'token-1' },
      }),
    });
    const { first, pincodes } = await registerWithRenewal();

    first._joinPush._trigger('error', { reason: 'unauthorized' });

    await vi.waitFor(() =>
      expect(window.location.reload).toHaveBeenCalledOnce()
    );
    expect(mockIntegration.storeCredentials).toHaveBeenCalledWith(
      expect.stringContaining('"token":"token-1"')
    );
    expect(pincodes).toEqual([]);
    // Ends the wait for the page reload.
    device['closing'] = true;
  });

  it('shows the recovery blocked screen when recovery is blocked', async () => {
    fetchSpy.mockResolvedValueOnce({
      status: 403,
      json: async () => ({ error_code: 'recovery_blocked' }),
    });
    const { first, pincodes } = await registerWithRenewal();

    first._joinPush._trigger('error', { reason: 'unauthorized' });

    await vi.waitFor(() =>
      expect(window.location.reload).toHaveBeenCalledOnce()
    );
    expect(pincodes).toEqual([]);
  });
});

describe('Device - Registration secrets', () => {
  let device: Device;
  let mockIntegration: any;
  let fetchSpy: ReturnType<typeof vi.fn>;
  let originalLocation: Location;

  const STORAGE_KEY = 'castmill.registration';
  const created = (pincode: string, id?: string, secret?: string) => ({
    status: 201,
    json: async () => ({
      data: {
        pincode,
        ...(id ? { registration_id: id, registration_secret: secret } : {}),
      },
    }),
  });
  const body = (call: number) => JSON.parse(fetchSpy.mock.calls[call][1].body);
  const handler = (channel: any, event: string) =>
    channel.on.mock.calls.find((call: any[]) => call[0] === event)?.[1];

  beforeEach(() => {
    window.localStorage.clear();
    mockIntegration = {
      getCredentials: vi.fn(),
      getSetting: vi.fn(),
      getMachineGUID: vi.fn().mockResolvedValue('hw-1'),
      storeCredentials: vi.fn(),
      getLocation: vi.fn().mockResolvedValue(undefined),
      getTimezone: vi.fn().mockResolvedValue('UTC'),
    };
    device = new Device(mockIntegration, {} as any, {
      cache: { maxItems: 100 },
    });
    device['baseUrl'] = 'http://localhost:4000';
    fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    originalLocation = window.location;
    delete (window as any).location;
    window.location = { reload: vi.fn() } as any;
  });

  afterEach(() => {
    window.location = originalLocation as any;
    window.localStorage.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('listens on registration:<id> with its secret, not on the hardware id', async () => {
    fetchSpy.mockResolvedValueOnce(created('CODE111111', 'reg-1', 's3cret'));
    const { mockSocket } = installPhoenixMocks();
    vi.mocked(Socket).mockClear();

    await expect(device.register('hw-1')).resolves.toBe('CODE111111');

    expect(mockSocket.channel).toHaveBeenCalledWith('registration:reg-1', {
      secret: 's3cret',
      renews: true,
    });
    // No pincode or token in the socket URL.
    expect(vi.mocked(Socket).mock.calls[0][1]).not.toHaveProperty('params');
    expect(JSON.parse(window.localStorage.getItem(STORAGE_KEY)!)).toEqual({
      hardwareId: 'hw-1',
      id: 'reg-1',
      secret: 's3cret',
    });
  });

  it('falls back to register:<hardware id> on servers without secrets', async () => {
    fetchSpy.mockResolvedValueOnce(created('CODE222222'));
    const { mockSocket } = installPhoenixMocks();

    await device.register('hw-1');

    expect(mockSocket.channel).toHaveBeenCalledWith('register:hw-1', {
      pincode: 'CODE222222',
      renews: true,
    });
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it('presents its registration after a reload, and to renew', async () => {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ hardwareId: 'hw-1', id: 'reg-1', secret: 's3cret' })
    );
    fetchSpy
      .mockResolvedValueOnce(created('CODE111111', 'reg-1', 's3cret'))
      .mockResolvedValueOnce(created('CODE333333', 'reg-1', 's3cret'));
    const { mockPhoenixChannel: first, mockSocket } = installPhoenixMocks();
    const second = createMockPhoenixChannel();
    mockSocket.channel.mockReturnValueOnce(first).mockReturnValueOnce(second);
    const pincodes: string[] = [];
    device.on('pincode', (pincode) => pincodes.push(pincode));

    await device.register('hw-1');
    expect(body(0)).toMatchObject({
      hardware_id: 'hw-1',
      registration_id: 'reg-1',
      registration_secret: 's3cret',
    });

    handler(first, 'registration:expired')({});
    await vi.waitFor(() => expect(pincodes).toEqual(['CODE333333']));
    expect(body(1)).toMatchObject({
      registration_id: 'reg-1',
      registration_secret: 's3cret',
    });
    expect(mockSocket.channel).toHaveBeenLastCalledWith('registration:reg-1', {
      secret: 's3cret',
      renews: true,
    });
  });

  it('ignores a stored registration of another hardware id', async () => {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ hardwareId: 'hw-other', id: 'reg-9', secret: 'x' })
    );
    fetchSpy.mockResolvedValueOnce(created('CODE111111', 'reg-1', 's3cret'));
    installPhoenixMocks();

    await device.register('hw-1');
    expect(body(0).registration_id).toBeUndefined();
  });

  it('waits as long as the server asks while another registration is live', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ hardwareId: 'hw-1', id: 'stale', secret: 'old' })
    );
    fetchSpy
      .mockResolvedValueOnce({
        status: 409,
        headers: { get: () => null },
        json: async () => ({
          error_code: 'registration_in_use',
          retry_after: 90,
        }),
      })
      .mockResolvedValueOnce(created('CODE444444', 'reg-2', 'new'));

    const pincode = device['requestPincode']('hw-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(window.localStorage.getItem(STORAGE_KEY)!)).toEqual({
      hardwareId: 'hw-1',
      id: 'stale',
      secret: 'old',
    });

    await vi.advanceTimersByTimeAsync(89_999);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pincode).resolves.toBe('CODE444444');
    expect(body(1)).toMatchObject({
      registration_id: 'stale',
      registration_secret: 'old',
    });
    expect(JSON.parse(window.localStorage.getItem(STORAGE_KEY)!)).toEqual({
      hardwareId: 'hw-1',
      id: 'reg-2',
      secret: 'new',
    });
  });

  it('keeps handoff proof after a claim races with registration', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ hardwareId: 'hw-1', id: 'reg-1', secret: 's3cret' })
    );
    fetchSpy
      .mockResolvedValueOnce({
        status: 409,
        headers: { get: () => '1' },
        json: async () => ({ error_code: 'registration_in_use' }),
      })
      .mockResolvedValueOnce({
        status: 200,
        json: async () => ({
          data: { id: 'device-1', name: 'Lobby', token: 'token-1' },
        }),
      });

    const request = device['requestPincode']('hw-1').catch(() => undefined);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(body(1)).toMatchObject({
      registration_id: 'reg-1',
      registration_secret: 's3cret',
    });
    expect(mockIntegration.storeCredentials).toHaveBeenCalledWith(
      expect.stringContaining('"token":"token-1"')
    );
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(window.location.reload).toHaveBeenCalledOnce();
    device['closing'] = true;
    await vi.advanceTimersByTimeAsync(1_000);
    await request;
  });

  it('backs off on 429', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    fetchSpy
      .mockResolvedValueOnce({
        status: 429,
        headers: {
          get: (name: string) => (name === 'retry-after' ? '60' : null),
        },
        json: async () => ({ error_code: 'rate_limited' }),
      })
      .mockResolvedValueOnce(created('CODE555555'));

    const pincode = device['requestPincode']('hw-1');
    await vi.advanceTimersByTimeAsync(59_999);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pincode).resolves.toBe('CODE555555');
  });

  it('forgets its registration once registered', async () => {
    fetchSpy.mockResolvedValueOnce(created('CODE111111', 'reg-1', 's3cret'));
    const { mockPhoenixChannel } = installPhoenixMocks();

    await device.register('hw-1');
    await handler(
      mockPhoenixChannel,
      'device:registered'
    )({
      device: { id: 'd-1', name: 'Lobby', token: 'tok' },
    });

    expect(mockIntegration.storeCredentials).toHaveBeenCalledWith(
      expect.stringContaining('"token":"tok"')
    );
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(window.location.reload).toHaveBeenCalled();
  });

  it('a waiting recovery checks every 20 seconds or more', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    fetchSpy.mockResolvedValue({
      status: 403,
      json: async () => ({ error_code: 'recovery_blocked' }),
    });

    void device['startRecoveryBlockedWatcher']('hw-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // Allowed back into registration: the reloaded player keeps the new
    // registration.
    fetchSpy.mockResolvedValueOnce(created('CODE666666', 'reg-3', 'sec'));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(window.location.reload).toHaveBeenCalled();
    expect(JSON.parse(window.localStorage.getItem(STORAGE_KEY)!)).toMatchObject(
      { id: 'reg-3', secret: 'sec' }
    );
    device['closing'] = true;
  });
});

describe('Device - loginOrRegister (non-blocking login)', () => {
  let device: Device;
  let mockIntegration: any;
  let mockStorageIntegration: any;

  beforeEach(() => {
    mockIntegration = {
      getCredentials: vi.fn(),
      getSetting: vi.fn(),
      setSetting: vi.fn().mockResolvedValue(undefined),
      getMachineGUID: vi.fn().mockResolvedValue('test-hardware-id'),
      removeCredentials: vi.fn().mockResolvedValue(undefined),
      storeCredentials: vi.fn(),
      getLocation: vi.fn().mockResolvedValue({ latitude: 0, longitude: 0 }),
      getTimezone: vi.fn().mockResolvedValue('UTC'),
      getDeviceInfo: vi.fn().mockResolvedValue({
        appType: 'Electron',
        appVersion: '1.2.3',
        os: 'Linux',
        hardware: 'x86_64',
        userAgent: 'Castmill Player',
      }),
    };

    mockStorageIntegration = {
      getItem: vi.fn(),
      setItem: vi.fn(),
      removeItem: vi.fn(),
    };

    device = new Device(mockIntegration, mockStorageIntegration, {
      cache: { maxItems: 100 },
    });
    device['baseUrl'] = 'http://localhost:4000';
  });

  it('should return Status.Ready immediately without waiting for login to complete', async () => {
    const validCredentials = JSON.stringify({
      device: { id: 'device1', token: 'token123', name: 'Device 1' },
    });
    mockIntegration.getCredentials.mockResolvedValue(validCredentials);

    // Mock login to return a promise that never resolves (simulating slow network)
    vi.spyOn(device as any, 'login').mockReturnValue(new Promise(() => {}));

    const result = await device.loginOrRegister();

    // loginOrRegister should still return immediately with Ready
    expect(result.status).toBe(Status.Ready);
    expect(result.pincode).toBeUndefined();
  });

  it('should start login in the background when credentials exist', async () => {
    const validCredentials = JSON.stringify({
      device: { id: 'device1', token: 'token123', name: 'Device 1' },
    });
    mockIntegration.getCredentials.mockResolvedValue(validCredentials);

    const loginSpy = vi
      .spyOn(device as any, 'login')
      .mockReturnValue(new Promise(() => {}));

    const result = await device.loginOrRegister();

    expect(result.status).toBe(Status.Ready);

    // login was called (in the background)
    expect(loginSpy).toHaveBeenCalledWith(
      { device: { id: 'device1', token: 'token123', name: 'Device 1' } },
      'test-hardware-id'
    );
  });

  it('should post device info after background login succeeds', async () => {
    const validCredentials = JSON.stringify({
      device: { id: 'device1', token: 'token123', name: 'Device 1' },
    });
    mockIntegration.getCredentials.mockResolvedValue(validCredentials);

    const mockChannel = { on: vi.fn(), push: vi.fn() };

    // Mock login to resolve with a mock channel
    vi.spyOn(device as any, 'login').mockResolvedValue(mockChannel);

    const updateDeviceInfoSpy = vi
      .spyOn(device as any, 'updateDeviceInfo')
      .mockResolvedValue(undefined);

    await device.loginOrRegister();

    // Wait for the background .then() to execute
    await vi.waitFor(() => {
      expect(updateDeviceInfoSpy).toHaveBeenCalled();
    });

    expect(updateDeviceInfoSpy).toHaveBeenCalledWith({
      device: { id: 'device1', token: 'token123', name: 'Device 1' },
    });
  });

  it('reports the capabilities again when the machine gains actions', async () => {
    mockIntegration.getCredentials.mockResolvedValue(
      JSON.stringify({
        device: { id: 'device1', token: 'token123', name: 'Device 1' },
      })
    );
    let changed: (() => void) | undefined;
    const unsubscribe = vi.fn();
    mockIntegration.onCapabilitiesChange = vi.fn((listener) => {
      changed = listener;
      return unsubscribe;
    });
    vi.spyOn(device as any, 'login').mockResolvedValue({});
    const updateDeviceInfoSpy = vi
      .spyOn(device as any, 'updateDeviceInfo')
      .mockResolvedValue(undefined);

    const onCapabilities = vi.fn();
    device.on('capabilities', onCapabilities);

    await device.loginOrRegister();
    await vi.waitFor(() => expect(updateDeviceInfoSpy).toHaveBeenCalled());
    mockIntegration.reboot = vi.fn();
    changed!();

    expect(updateDeviceInfoSpy).toHaveBeenCalledTimes(2);
    expect(onCapabilities).toHaveBeenCalledWith(
      expect.objectContaining({ reboot: true })
    );

    await device.stop();
    expect(unsubscribe).toHaveBeenCalled();
  });

  it('tells the menu about new actions before logging in', async () => {
    mockIntegration.getCredentials.mockResolvedValue(
      JSON.stringify({
        device: { id: 'device1', token: 'token123', name: 'Device 1' },
      })
    );
    let changed: (() => void) | undefined;
    mockIntegration.onCapabilitiesChange = vi.fn((listener) => {
      changed = listener;
      return vi.fn();
    });
    // The server cannot be reached yet.
    vi.spyOn(device as any, 'login').mockReturnValue(new Promise(() => {}));
    const updateDeviceInfoSpy = vi
      .spyOn(device as any, 'updateDeviceInfo')
      .mockResolvedValue(undefined);
    const onCapabilities = vi.fn();
    device.on('capabilities', onCapabilities);

    await device.loginOrRegister();
    await device.loginOrRegister();
    mockIntegration.reboot = vi.fn();
    changed!();

    expect(mockIntegration.onCapabilitiesChange).toHaveBeenCalledOnce();
    expect(onCapabilities).toHaveBeenCalledOnce();
    expect(updateDeviceInfoSpy).not.toHaveBeenCalled();
    await device.stop();
  });

  it('should post device metadata after connecting', async () => {
    const credentials = {
      device: { id: 'device1', token: 'token123', name: 'Device 1' },
    };
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    const csrfToken = document.createElement('meta');
    csrfToken.name = 'csrf-token';
    csrfToken.content = 'test-csrf-token';
    document.head.append(csrfToken);
    vi.stubGlobal('fetch', fetchMock);

    try {
      await (device as any).updateDeviceInfo(credentials);

      expect(fetchMock).toHaveBeenCalledWith(
        'http://localhost:4000/devices/device1/info',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            Authorization: 'Bearer token123',
            'Content-Type': 'application/json',
            'x-csrf-token': 'test-csrf-token',
          }),
          body: JSON.stringify({
            info: {
              appType: 'Electron',
              appVersion: '1.2.3',
              os: 'Linux',
              hardware: 'x86_64',
              userAgent: 'Castmill Player',
              capabilities: {
                restart: false,
                quit: false,
                reboot: false,
                shutdown: false,
                update: false,
                updateFirmware: false,
                orientation: true,
                remote_management: false,
                automation_sources: ['clock'],
                automation_actions: ['interrupt'],
                // Detected hardware capabilities (jsdom has no WebGL, so the
                // GPU stays unknown).
                display_outputs: 1,
              },
            },
          }),
        })
      );
    } finally {
      csrfToken.remove();
      vi.unstubAllGlobals();
    }
  });

  it('should replace stale local timers with the server schedule', async () => {
    const credentials = {
      device: { id: 'device1', token: 'token123', name: 'Device 1' },
    };
    const timers = { on: [], off: [] };
    mockIntegration.getCredentials.mockResolvedValue(
      JSON.stringify(credentials)
    );
    mockIntegration.getSetting.mockResolvedValue(null);
    mockIntegration.setSetting = vi.fn().mockResolvedValue(undefined);
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ entries: [], timers }),
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      await expect(device.syncSchedule()).resolves.toBe(true);

      expect(fetchMock).toHaveBeenCalledWith(
        'http://localhost:4000/devices/device1/schedule',
        {
          headers: {
            Authorization: 'Bearer token123',
          },
        }
      );
      expect(mockIntegration.setSetting).toHaveBeenCalledWith(
        'TIMERS',
        JSON.stringify(timers)
      );
      expect(mockIntegration.setSetting).toHaveBeenCalledWith(
        'TIMER_OFF',
        'false'
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('should time out schedule synchronization so startup can fall back to local timers', async () => {
    const credentials = {
      device: { id: 'device1', token: 'token123', name: 'Device 1' },
    };
    mockIntegration.getCredentials.mockResolvedValue(
      JSON.stringify(credentials)
    );
    const fetchMock = vi.fn(() => new Promise<Response>(() => {}));
    vi.stubGlobal('fetch', fetchMock);
    vi.useFakeTimers();

    try {
      const syncPromise = device.syncSchedule();

      await vi.advanceTimersByTimeAsync(5000);

      await expect(syncPromise).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('should unload queued layers when resetting playback', () => {
    const currentLayer = { unload: vi.fn() };
    const queuedLayer = { unload: vi.fn() };
    const removedLayers: unknown[] = [];

    (device as any).player = {
      clear: vi.fn(),
      getCurrentLayer: vi.fn().mockReturnValue(currentLayer),
    };
    (device as any).contentQueue = {
      layers: [currentLayer, queuedLayer],
      get length() {
        return this.layers.length;
      },
      remove(layer: unknown) {
        removedLayers.push(layer);
        this.layers.splice(this.layers.indexOf(layer as any), 1);
      },
      time: 99,
    };

    (device as any).resetPlaybackQueue();

    expect((device as any).player.clear).toHaveBeenCalledOnce();
    expect(currentLayer.unload).not.toHaveBeenCalled();
    expect(queuedLayer.unload).toHaveBeenCalledOnce();
    expect(removedLayers).toEqual([currentLayer, queuedLayer]);
    expect((device as any).contentQueue.time).toBe(0);
  });

  it('should handle invalid_device error by clearing credentials and reloading', async () => {
    const validCredentials = JSON.stringify({
      device: { id: 'device1', token: 'token123', name: 'Device 1' },
    });
    mockIntegration.getCredentials.mockResolvedValue(validCredentials);

    // Mock login to reject with auth error
    vi.spyOn(device as any, 'login').mockRejectedValue('invalid_device');

    const originalLocation = window.location;
    delete (window as any).location;
    window.location = { reload: vi.fn() } as any;

    await device.loginOrRegister();

    // Wait for the background .catch() to execute
    await vi.waitFor(() => {
      expect(mockIntegration.removeCredentials).toHaveBeenCalled();
    });

    expect(window.location.reload).toHaveBeenCalled();

    window.location = originalLocation;
  });

  it('should log non-auth errors without reloading the page', async () => {
    const validCredentials = JSON.stringify({
      device: { id: 'device1', token: 'token123', name: 'Device 1' },
    });
    mockIntegration.getCredentials.mockResolvedValue(validCredentials);

    // Mock login to reject with a non-auth error
    vi.spyOn(device as any, 'login').mockRejectedValue('connection_timeout');

    const originalLocation = window.location;
    delete (window as any).location;
    window.location = { reload: vi.fn() } as any;

    await device.loginOrRegister();

    // Flush microtasks to let the background .catch handler execute
    await new Promise((r) => queueMicrotask(r));
    await new Promise((r) => queueMicrotask(r));

    // Should NOT reload or remove credentials for non-auth errors
    expect(mockIntegration.removeCredentials).not.toHaveBeenCalled();
    expect(window.location.reload).not.toHaveBeenCalled();

    window.location = originalLocation;
  });
});

describe('Device - Login Reconnection', () => {
  let device: Device;
  let mockIntegration: any;
  let mockStorageIntegration: any;
  let mockPhoenixChannel: ReturnType<typeof createMockPhoenixChannel>;

  beforeEach(() => {
    vi.useFakeTimers();

    const mocks = installPhoenixMocks();
    mockPhoenixChannel = mocks.mockPhoenixChannel;

    mockIntegration = {
      getCredentials: vi.fn(),
      getSetting: vi.fn(),
      getMachineGUID: vi.fn().mockResolvedValue('test-hardware-id'),
      removeCredentials: vi.fn().mockResolvedValue(undefined),
      storeCredentials: vi.fn(),
      getLocation: vi.fn().mockResolvedValue({ latitude: 0, longitude: 0 }),
      getTimezone: vi.fn().mockResolvedValue('UTC'),
    };

    mockStorageIntegration = {};

    device = new Device(mockIntegration, mockStorageIntegration, {
      cache: { maxItems: 100 },
    });
    device['baseUrl'] = 'http://localhost:4000';
  });

  afterEach(() => {
    device['controlConnection']?.stop();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('should only reject on auth errors (invalid_device)', async () => {
    const credentials = {
      device: { id: 'd1', token: 't1', name: 'D1' },
    };

    const loginPromise = device.login(credentials as any, 'hw1');

    // Trigger auth error
    mockPhoenixChannel._joinPush._trigger('error', 'invalid_device');

    await expect(loginPromise).rejects.toBe('invalid_device');
  });

  it('restores listeners, reporting and assignments on a fresh socket without stopping playback', async () => {
    const credentials = { device: { id: 'd1', token: 't1', name: 'D1' } };
    const listeners = vi.spyOn(device as any, 'initListeners');
    const sync = vi.spyOn(device, 'syncChannels').mockResolvedValue(undefined);
    const automations = vi
      .spyOn(device as any, 'refreshAutomations')
      .mockResolvedValue(undefined);
    const report = vi.spyOn(device['errorReporter'], 'report');
    const player = { stop: vi.fn(), play: vi.fn() };
    device['player'] = player as any;
    mockPhoenixChannel.state = 'joined';
    const initialLogin = device.login(credentials, 'hw1');
    mockPhoenixChannel._joinPush._trigger('ok', { heartbeat_ack: true });
    await initialLogin;
    mockPhoenixChannel.push.mock.results[0].value._trigger('ok');
    const socket = vi.mocked(Socket).mock.results.at(-1)!.value as ReturnType<
      typeof createMockSocket
    >;
    const next = createMockPhoenixChannel();
    socket.channel.mockImplementation(() => {
      socket.channels = [next];
      return next;
    });
    next.state = 'joined';

    await vi.advanceTimersByTimeAsync(91_000);
    next._joinPush._trigger('ok', { heartbeat_ack: true });
    next.push.mock.results[0].value._trigger('ok');

    expect(listeners).toHaveBeenCalledTimes(2);
    expect(sync).toHaveBeenCalledTimes(2);
    expect(automations).toHaveBeenCalledTimes(2);
    expect(player.stop).not.toHaveBeenCalled();
    expect(player.play).not.toHaveBeenCalled();
    expect(device.getServerConnectionStatus()).toBe('connected');
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({
        category: 'network-sync',
        code: 'control_connection_recovered',
        error:
          'Control connection recovered after 91000 ms disconnected; 1 watchdog reconnect attempts',
      })
    );
    expect(
      next.on.mock.calls.filter(([event]) => event === 'command')
    ).toHaveLength(1);
  });

  it('restarts OS status reporting on rejoin and stops it on shutdown', async () => {
    const status = { state: 'idle' };
    const getStatus = vi.fn().mockResolvedValue(status);
    device['integration'].getOsUpdateStatus = getStatus;
    vi.spyOn(device, 'syncChannels').mockResolvedValue(undefined);
    vi.spyOn(device, 'refreshAutomations').mockResolvedValue(undefined);
    const listeners = vi.spyOn(device, 'initListeners');
    const login = device.login(
      { device: { id: 'd1', token: 't1', name: 'D1' } },
      'hw1'
    );
    mockPhoenixChannel._joinPush._trigger('ok', { heartbeat_ack: true });
    await login;
    await vi.advanceTimersByTimeAsync(0);
    expect(device['connectedAt']).toBeDefined();
    expect(mockPhoenixChannel.push).toHaveBeenCalledWith(
      'os_update:report',
      status
    );

    mockPhoenixChannel._joinPush._trigger('ok', { heartbeat_ack: true });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(listeners).toHaveBeenCalledOnce();
    expect(getStatus).toHaveBeenCalledTimes(3);

    await device.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(getStatus).toHaveBeenCalledTimes(3);
  });

  it('should only reject on auth errors (unauthorized)', async () => {
    const credentials = {
      device: { id: 'd1', token: 't1', name: 'D1' },
    };

    const loginPromise = device.login(credentials as any, 'hw1');

    // Trigger auth error
    mockPhoenixChannel._joinPush._trigger('error', 'unauthorized');

    await expect(loginPromise).rejects.toBe('unauthorized');
  });

  it('should NOT reject on non-auth errors (keep trying)', async () => {
    const credentials = {
      device: { id: 'd1', token: 't1', name: 'D1' },
    };

    const loginPromise = device.login(credentials as any, 'hw1');
    let resolved = false;
    let rejected = false;

    loginPromise.then(() => (resolved = true)).catch(() => (rejected = true));

    // Trigger non-auth error
    mockPhoenixChannel._joinPush._trigger('error', 'some_connection_error');

    // Wait one tick
    await vi.advanceTimersByTimeAsync(100);

    // Should still be pending — not rejected
    expect(resolved).toBe(false);
    expect(rejected).toBe(false);

    // Phoenix runs the join receive hooks again after a successful rejoin.
    mockPhoenixChannel.state = 'joined';
    mockPhoenixChannel._joinPush._trigger('ok', { heartbeat_ack: true });
    await vi.advanceTimersByTimeAsync(1000);

    expect(resolved).toBe(true);
    expect(rejected).toBe(false);
  });

  it('should resolve when a rejoin is acknowledged after initial timeout', async () => {
    const credentials = {
      device: { id: 'd1', token: 't1', name: 'D1' },
    };

    const loginPromise = device.login(credentials as any, 'hw1');

    // Trigger timeout (does not reject)
    mockPhoenixChannel._joinPush._trigger('timeout');

    // Wait — should not resolve or reject yet
    await vi.advanceTimersByTimeAsync(500);

    // Simulate the channel successfully joining via reconnection
    mockPhoenixChannel.state = 'joined';
    mockPhoenixChannel._joinPush._trigger('ok', { heartbeat_ack: true });

    // Let asynchronous rejoin work finish.
    await vi.advanceTimersByTimeAsync(1000);

    const result = await loginPromise;
    expect(result).toBe(mockPhoenixChannel);
  });

  it('should clean up the watchdog interval on stop', async () => {
    const clearIntervalSpy = vi.spyOn(global, 'clearInterval');

    const credentials = {
      device: { id: 'd1', token: 't1', name: 'D1' },
    };

    const loginPromise = device.login(credentials as any, 'hw1');

    // Simulate successful join
    mockPhoenixChannel._joinPush._trigger('ok');

    await loginPromise;
    await device.stop();

    expect(clearIntervalSpy).toHaveBeenCalled();
  });

  it('keeps listeners installed once across repeated successful rejoins', async () => {
    const credentials = {
      device: { id: 'd1', token: 't1', name: 'D1' },
    };

    let resolveCount = 0;
    const listeners = vi.spyOn(device as any, 'initListeners');
    const loginPromise = device.login(credentials as any, 'hw1');
    loginPromise.then(() => resolveCount++);

    // Trigger ok callback
    mockPhoenixChannel._joinPush._trigger('ok');

    // Phoenix repeats the join receive hook after reconnecting.
    mockPhoenixChannel.state = 'joined';
    mockPhoenixChannel._joinPush._trigger('ok');

    await vi.advanceTimersByTimeAsync(2000);

    expect(resolveCount).toBe(1);
    expect(listeners).toHaveBeenCalledOnce();
  });
});

describe('Device - Progress Events', () => {
  let device: Device;
  let mockIntegration: any;
  let mockStorageIntegration: any;

  beforeEach(() => {
    mockIntegration = {
      getCredentials: vi.fn(),
      getSetting: vi.fn(),
      getMachineGUID: vi.fn().mockResolvedValue('test-hardware-id'),
      removeCredentials: vi.fn(),
      storeCredentials: vi.fn(),
      getLocation: vi.fn().mockResolvedValue({ latitude: 0, longitude: 0 }),
      getTimezone: vi.fn().mockResolvedValue('UTC'),
    };

    mockStorageIntegration = {};

    device = new Device(mockIntegration, mockStorageIntegration, {
      cache: { maxItems: 100 },
    });
    device['baseUrl'] = 'http://localhost:4000';
  });

  it('should emit progress events with correct structure', () => {
    const progressEvents: any[] = [];
    device.on('progress', (event) => progressEvents.push(event));

    device['emitProgress'](2, 5, 'Loading');

    expect(progressEvents).toHaveLength(1);
    expect(progressEvents[0]).toEqual({
      step: 2,
      totalSteps: 5,
      percent: 40,
      label: 'Loading',
    });
  });

  it('should emit progress during loginOrRegister with credentials', async () => {
    const validCredentials = JSON.stringify({
      device: { id: 'device1', token: 'token123', name: 'Device 1' },
    });
    mockIntegration.getCredentials.mockResolvedValue(validCredentials);

    const progressEvents: any[] = [];
    device.on('progress', (event) => progressEvents.push(event));

    await device.loginOrRegister();

    // Should have emitted 'Identifying device' progress (step 1 of 5 when credentials exist)
    const identifyEvent = progressEvents.find(
      (e) => e.label === 'Identifying device'
    );
    expect(identifyEvent).toBeDefined();
    expect(identifyEvent.totalSteps).toBe(5);
    expect(identifyEvent.step).toBe(1);
  });

  it('should emit progress during loginOrRegister without credentials (registration path)', async () => {
    mockIntegration.getCredentials.mockResolvedValue(null);

    const progressEvents: any[] = [];
    device.on('progress', (event) => progressEvents.push(event));

    // Mock fetch for registration
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        status: 201,
        json: async () => ({ data: { pincode: 'ABCDEF' } }),
      })
    );

    // Install phoenix mocks for registration
    installPhoenixMocks();

    const result = await device.loginOrRegister();

    expect(result.status).toBe(Status.Registering);

    // Should have emitted 'Identifying device' progress (step 1 of 3 when no credentials)
    const identifyEvent = progressEvents.find(
      (e) => e.label === 'Identifying device'
    );
    expect(identifyEvent).toBeDefined();
    expect(identifyEvent.totalSteps).toBe(3);
    expect(identifyEvent.step).toBe(1);

    vi.restoreAllMocks();
  });

  it('should return RecoveryBlocked and reload once recovery is enabled later', async () => {
    mockIntegration.getCredentials.mockResolvedValue(null);

    const reloadMock = vi.fn();
    const originalLocation = window.location;
    delete (window as any).location;
    window.location = { reload: reloadMock } as any;

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        status: 403,
        json: async () => ({ error_code: 'recovery_blocked' }),
      })
      .mockResolvedValueOnce({
        status: 200,
        json: async () => ({
          data: {
            id: 'device-123',
            name: 'Recovered Device',
            token: 'recovered-token',
          },
        }),
      });

    vi.stubGlobal('fetch', fetchMock);

    const result = await device.loginOrRegister();

    expect(result.status).toBe(Status.RecoveryBlocked);

    await vi.waitFor(() => {
      expect(mockIntegration.storeCredentials).toHaveBeenCalledWith(
        JSON.stringify({
          device: {
            id: 'device-123',
            name: 'Recovered Device',
            token: 'recovered-token',
          },
        })
      );
    });

    expect(reloadMock).toHaveBeenCalled();

    window.location = originalLocation;
    vi.restoreAllMocks();
  });

  it('replaces registration progress with credential recovery instructions on a blocked response', async () => {
    vi.useFakeTimers();
    mockIntegration.getCredentials.mockResolvedValue(null);
    const fetchMock = vi.fn().mockResolvedValue({
      status: 403,
      json: async () => ({
        error: 'Device recovery blocked for security reasons',
        error_code: 'recovery_blocked',
      }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const view = render(() => createComponent(DeviceComponent, { device }));

    try {
      await vi.advanceTimersByTimeAsync(0);

      const alert = screen.getByRole('alert');
      expect(alert).toHaveTextContent('lost its stored credentials');
      expect(alert).toHaveTextContent(
        'Ask an organization admin or device manager to allow recovery'
      );
      expect(alert).toHaveTextContent('Maintenance tab');
      expect(alert).toHaveTextContent('at most 24 hours and works once');
      expect(
        screen.getByRole('link', { name: 'docs.castmill.io' })
      ).toHaveAttribute(
        'href',
        'https://docs.castmill.io/docs/players/troubleshooting#the-screen-shows-automatic-recovery-is-blocked'
      );
      expect(screen.queryByText('Initializing…')).not.toBeInTheDocument();
      expect(
        screen.queryByText('Connecting to server')
      ).not.toBeInTheDocument();
      expect(mockIntegration.storeCredentials).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledWith(
        'http://localhost:4000/registrations',
        expect.objectContaining({ method: 'POST' })
      );
    } finally {
      view.unmount();
      await device.stop();
      await vi.advanceTimersByTimeAsync(5000);
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

describe('Device - Channel resynchronization on (re)join', () => {
  let device: Device;
  let mockPhoenixChannel: ReturnType<typeof createMockPhoenixChannel>;
  const credentials = { device: { id: 'd1', token: 't1', name: 'D1' } };

  const staleChannels = [
    {
      id: 1,
      name: 'Lobby',
      timezone: 'UTC',
      default_playlist_id: 10,
      entries: [],
    },
  ];

  beforeEach(() => {
    mockPhoenixChannel = installPhoenixMocks().mockPhoenixChannel;
    device = new Device({} as any, {} as any, { cache: { maxItems: 100 } });
    device['baseUrl'] = 'http://localhost:4000';
    device['resourceManager'] = { getFreshData: vi.fn() } as any;
    device['channels'] = staleChannels.map((c) => new Channel({ ...c } as any));
    device['initialChannelsLoad'] = Promise.resolve();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('refetches fresh channels when the device channel joins', async () => {
    const getFreshData = vi
      .mocked(device['resourceManager']!.getFreshData)
      .mockResolvedValue({
        data: [{ ...staleChannels[0], default_playlist_id: 20 }],
      });
    const resetSpy = vi.spyOn(device as any, 'resetPlaybackQueue');

    const login = device.login(credentials as any, 'hw1');
    mockPhoenixChannel._joinPush._trigger('ok');
    await login;

    await vi.waitFor(() => expect(resetSpy).toHaveBeenCalledOnce());
    expect(getFreshData).toHaveBeenCalledWith(
      'http://localhost:4000/devices/d1/channels'
    );
    expect(device['channels'][0].attrs.default_playlist_id).toBe(20);
  });

  it('resynchronizes again after every rejoin', async () => {
    const getFreshData = vi
      .mocked(device['resourceManager']!.getFreshData)
      .mockResolvedValue({ data: staleChannels });

    const login = device.login(credentials as any, 'hw1');
    mockPhoenixChannel._joinPush._trigger('ok');
    await login;
    mockPhoenixChannel._joinPush._trigger('ok');

    await vi.waitFor(() => expect(getFreshData).toHaveBeenCalledTimes(2));
  });

  it('keeps playback untouched when channels did not change', async () => {
    vi.mocked(device['resourceManager']!.getFreshData).mockResolvedValue({
      // Websocket updates store ids as strings; REST returns numbers.
      data: staleChannels,
    });
    device['channels'][0].attrs.default_playlist_id = '10';
    const resetSpy = vi.spyOn(device as any, 'resetPlaybackQueue');

    await device['syncChannels']('d1');

    expect(resetSpy).not.toHaveBeenCalled();
  });

  it('applies schedule entry changes', async () => {
    vi.mocked(device['resourceManager']!.getFreshData).mockResolvedValue({
      data: [
        {
          ...staleChannels[0],
          entries: [{ start: 1, end: 2, playlist_id: 30, channel_id: 1 }],
        },
      ],
    });
    const resetSpy = vi.spyOn(device as any, 'resetPlaybackQueue');

    await device['syncChannels']('d1');

    expect(resetSpy).toHaveBeenCalledOnce();
    expect(device['channels'][0].sortedEntries).toHaveLength(1);
  });

  it('keeps cached channels when no channel data could be loaded', async () => {
    vi.mocked(device['resourceManager']!.getFreshData).mockResolvedValue(
      undefined
    );
    const resetSpy = vi.spyOn(device as any, 'resetPlaybackQueue');

    await device['syncChannels']('d1');

    expect(resetSpy).not.toHaveBeenCalled();
    expect(device['channels'][0].attrs.default_playlist_id).toBe(10);
  });

  it('discards the result when a channel event changed playback meanwhile', async () => {
    const getFreshData = vi
      .mocked(device['resourceManager']!.getFreshData)
      .mockImplementationOnce(async () => {
        device['channelGeneration']++;
        return { data: [{ ...staleChannels[0], default_playlist_id: 20 }] };
      })
      .mockResolvedValueOnce({ data: staleChannels });

    await device['syncChannels']('d1');

    // The outdated response is dropped and a fresh one is fetched instead.
    expect(getFreshData).toHaveBeenCalledTimes(2);
    expect(device['channels'][0].attrs.default_playlist_id).toBe(10);
  });

  it('does nothing before the player has started', async () => {
    device['initialChannelsLoad'] = undefined;

    await device['syncChannels']('d1');

    expect(device['resourceManager']!.getFreshData).not.toHaveBeenCalled();
  });

  it('reports synchronization failures without throwing', async () => {
    const error = new Error('boom');
    vi.mocked(device['resourceManager']!.getFreshData).mockRejectedValue(error);
    const reportSpy = vi.spyOn(device['errorReporter'], 'report');

    await expect(device['syncChannels']('d1')).resolves.toBeUndefined();

    expect(reportSpy).toHaveBeenCalledWith({ category: 'network-sync', error });
  });

  it('serializes synchronizations and refetches after events during a download', async () => {
    const pending: Array<(value: unknown) => void> = [];
    const getFreshData = vi
      .mocked(device['resourceManager']!.getFreshData)
      .mockImplementation(
        () => new Promise((resolve) => pending.push(resolve))
      );
    device['id'] = 'd1';
    device['channels'][0].attrs.default_playlist_id = '10';
    const mockChannel = { on: vi.fn(), push: vi.fn(), join: vi.fn() };
    device['initListeners'](mockChannel as any);
    const handler = (event: string) =>
      mockChannel.on.mock.calls.find((call) => call[0] === event)![1];

    // First event starts a download; a second event arrives meanwhile.
    await handler('channel_updated')({
      channel_id: 1,
      default_playlist_id: 20,
    });
    await vi.waitFor(() => expect(getFreshData).toHaveBeenCalledOnce());
    await handler('channel_updated')({
      channel_id: 1,
      default_playlist_id: 30,
    });
    // A reconnect while the download is pending must not start another one.
    const rejoin = device['syncChannels']('d1');
    expect(getFreshData).toHaveBeenCalledOnce();

    // The first (older) response must not undo the second event.
    pending[0]({ data: [{ ...staleChannels[0], default_playlist_id: 20 }] });
    await vi.waitFor(() => expect(getFreshData).toHaveBeenCalledTimes(2));
    expect(device['channels'][0].attrs.default_playlist_id).toBe('30');

    pending[1]({ data: [{ ...staleChannels[0], default_playlist_id: 30 }] });
    await rejoin;
    expect(getFreshData).toHaveBeenCalledTimes(2);
    expect(device['channels'][0].attrs.default_playlist_id).toBe('30');
    expect(device['channelSync']).toBeUndefined();
  });

  it('keeps event-applied channels when the refresh after an event fails', async () => {
    // getFreshData never falls back to the older cached channel list.
    vi.mocked(device['resourceManager']!.getFreshData).mockResolvedValue(
      undefined
    );
    device['id'] = 'd1';
    device['channels'][0].attrs.default_playlist_id = '10';
    const mockChannel = { on: vi.fn(), push: vi.fn(), join: vi.fn() };
    device['initListeners'](mockChannel as any);
    const handler = mockChannel.on.mock.calls.find(
      (call) => call[0] === 'channel_updated'
    )![1];

    await handler({ channel_id: 1, default_playlist_id: 20 });
    await device['syncChannels']('d1');

    expect(device['channels'][0].attrs.default_playlist_id).toBe('20');
  });
});

describe('Castmill OS updates', () => {
  const channel = () => ({ on: vi.fn(), push: vi.fn(), join: vi.fn() });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('hands the os_update target to the OS', async () => {
    const machine = {
      getSetting: vi.fn().mockResolvedValue(null),
      setOsUpdate: vi.fn().mockResolvedValue(undefined),
    };
    const device = new Device(machine as unknown as Machine, {} as never);
    const ch = channel();
    device['initListeners'](ch as any);
    const handler = ch.on.mock.calls.find(([name]) => name === 'os_update')![1];

    const target = {
      version: '0.3.0',
      url: 'https://example.com/b.raucb',
      activate: 'window',
      override: false,
    };
    handler(target);
    expect(machine.setOsUpdate).toHaveBeenCalledWith(target);
  });

  // A channel whose pushes are answered with the given replies, in order.
  const replyingChannel = (replies: Array<'ok' | 'error'>) => {
    const ch = channel();
    ch.push.mockImplementation(() => {
      const reply = replies.shift() ?? 'ok';
      const push = {
        receive: vi.fn((status: string, cb: () => void) => {
          if (status === reply) cb();
          return push;
        }),
      };
      return push;
    });
    return ch;
  };

  it('hands the display layout and identify to the OS', async () => {
    const machine = {
      getSetting: vi.fn().mockResolvedValue(null),
      setDisplays: vi.fn().mockResolvedValue(undefined),
      identifyDisplays: vi.fn().mockResolvedValue(undefined),
    };
    const device = new Device(machine as unknown as Machine, {} as never);
    const ch = channel();
    device['initListeners'](ch as any);
    const on = (event: string) =>
      ch.on.mock.calls.find(([name]) => name === event)![1];

    const layout = { host: 'ab'.repeat(16), revision: 4, walls: [] };
    on('displays')(layout);
    expect(machine.setDisplays).toHaveBeenCalledWith(layout);

    // The OS refuses a layout: Castmill is told why, except for a revision
    // the OS already has.
    machine.setDisplays.mockRejectedValueOnce(
      new Error(
        "Error invoking remote method 'castmill:machine': Error: set_displays: wall 1 not used: different modes"
      )
    );
    // Promise callbacks only: no timers, whatever clock an earlier test left.
    const settle = async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    };
    on('displays')({ ...layout, revision: 5 });
    await settle();
    expect(ch.push).toHaveBeenCalledWith('displays:error', {
      revision: 5,
      error: 'wall 1 not used: different modes',
    });
    machine.setDisplays.mockRejectedValueOnce(
      new Error('set_displays: revision 5 is not newer than 5')
    );
    on('displays')({ ...layout, revision: 5 });
    await settle();
    expect(ch.push).toHaveBeenCalledTimes(1);

    on('identify')({ outputs: { 'HDMI-A-1': 1 } });
    expect(machine.identifyDisplays).toHaveBeenCalledWith({ 'HDMI-A-1': 1 });
    on('identify')({});
    expect(machine.identifyDisplays).toHaveBeenCalledTimes(1);
  });

  it('reports the displays after login and when they change', async () => {
    vi.useFakeTimers();
    let displays: Record<string, unknown> = {
      host: 'ab'.repeat(16),
      revision: 1,
      outputs: [],
      walls: [],
      errors: [],
      trial: true,
    };
    const machine = {
      getSetting: vi.fn().mockResolvedValue(null),
      getDisplays: vi.fn(async () => displays),
    };
    const device = new Device(machine as unknown as Machine, {} as never);
    const ch = replyingChannel(['ok', 'ok']);
    device['initDisplaysReports'](ch as any);
    await vi.advanceTimersByTimeAsync(0);
    expect(ch.push).toHaveBeenCalledWith('displays:report', displays);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(ch.push).toHaveBeenCalledTimes(1);

    // The trial ended.
    displays = { ...displays, trial: false };
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ch.push).toHaveBeenCalledTimes(2);
    expect(ch.push).toHaveBeenLastCalledWith('displays:report', displays);
    device['stopDisplaysReports']?.();
  });

  it('reports the OS update status after login and when it changes', async () => {
    vi.useFakeTimers();
    let status: Record<string, unknown> = {
      compatible: 'castmill-os-genericx86-64',
      state: 'idle',
      current_version: '0.2.0',
    };
    const machine = {
      getSetting: vi.fn().mockResolvedValue(null),
      getOsUpdateStatus: vi.fn(async () => status),
    };
    const device = new Device(machine as unknown as Machine, {} as never);
    const ch = replyingChannel(['ok', 'ok']);
    device['initOsUpdateReports'](ch as any);
    await vi.advanceTimersByTimeAsync(0);
    expect(ch.push).toHaveBeenCalledWith('os_update:report', status);

    // Unchanged: nothing new is sent.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(ch.push).toHaveBeenCalledTimes(1);

    status = { ...status, state: 'installing', progress: 20 };
    await vi.advanceTimersByTimeAsync(30_000);
    expect(ch.push).toHaveBeenCalledTimes(2);
    expect(ch.push).toHaveBeenLastCalledWith('os_update:report', status);
  });

  it('sends a report again when the server did not acknowledge it', async () => {
    vi.useFakeTimers();
    const status = { compatible: 'castmill-os-raspberrypi5', state: 'idle' };
    const machine = {
      getSetting: vi.fn().mockResolvedValue(null),
      getOsUpdateStatus: vi.fn(async () => status),
    };
    const device = new Device(machine as unknown as Machine, {} as never);
    const ch = replyingChannel(['error', 'ok']);
    device['initOsUpdateReports'](ch as any);
    await vi.advanceTimersByTimeAsync(0);
    expect(ch.push).toHaveBeenCalledTimes(1);

    // Failed: the same status is sent again, then acknowledged.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(ch.push).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(ch.push).toHaveBeenCalledTimes(2);
  });

  it('reports every few seconds while an update runs and after a new target', async () => {
    vi.useFakeTimers();
    let status: Record<string, unknown> = {
      compatible: 'castmill-os-genericx86-64',
      state: 'idle',
    };
    const machine = {
      getSetting: vi.fn().mockResolvedValue(null),
      getOsUpdateStatus: vi.fn(async () => status),
      setOsUpdate: vi.fn().mockResolvedValue(undefined),
    };
    const device = new Device(machine as unknown as Machine, {} as never);
    const ch = replyingChannel([]);
    device['initOsUpdateReports'](ch as any);
    await vi.advanceTimersByTimeAsync(0);
    expect(ch.push).toHaveBeenCalledTimes(1);

    // A target arrives: the OS starts installing, and that is reported at
    // once and then every 3 seconds.
    status = { ...status, state: 'installing', progress: 0 };
    device['setOsUpdate']({ version: '0.5.0' });
    await vi.advanceTimersByTimeAsync(0);
    expect(ch.push).toHaveBeenCalledTimes(2);
    for (const progress of [30, 60, 90]) {
      status = { ...status, progress };
      await vi.advanceTimersByTimeAsync(3_000);
      expect(ch.push).toHaveBeenLastCalledWith('os_update:report', status);
    }
    expect(ch.push).toHaveBeenCalledTimes(5);
    device['stopOsUpdateReports']?.();
  });

  it('checks every 3 seconds while installing or activating, without a new target', async () => {
    vi.useFakeTimers();
    let status = { compatible: 'castmill-os-genericx86-64', state: 'idle' };
    const machine = {
      getSetting: vi.fn().mockResolvedValue(null),
      getOsUpdateStatus: vi.fn(async () => status),
    };
    const device = new Device(machine as unknown as Machine, {} as never);
    device['initOsUpdateReports'](replyingChannel([]) as any);
    await vi.advanceTimersByTimeAsync(0);
    const reads = () => machine.getOsUpdateStatus.mock.calls.length;
    expect(reads()).toBe(1);

    // Idle: the next check comes after 30 seconds, not before.
    await vi.advanceTimersByTimeAsync(29_000);
    expect(reads()).toBe(1);

    // The OS started an update on its own (its maintenance window): the
    // check at 30 seconds sees it, and the next ones come every 3 seconds.
    status = { ...status, state: 'installing' };
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reads()).toBe(2);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(reads()).toBe(5);
    status = { ...status, state: 'activating' };
    await vi.advanceTimersByTimeAsync(9_000);
    expect(reads()).toBe(8);

    // Done: one more fast check sees it, then every 30 seconds again.
    status = { ...status, state: 'idle' };
    await vi.advanceTimersByTimeAsync(3_000);
    expect(reads()).toBe(9);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(reads()).toBe(9);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reads()).toBe(10);
    device['stopOsUpdateReports']?.();
  });

  it('goes back to a check every 30 seconds two minutes after a target, if nothing is installing', async () => {
    vi.useFakeTimers();
    const status = { compatible: 'castmill-os-genericx86-64', state: 'idle' };
    const machine = {
      getSetting: vi.fn().mockResolvedValue(null),
      getOsUpdateStatus: vi.fn(async () => status),
      setOsUpdate: vi.fn().mockResolvedValue(undefined),
    };
    const device = new Device(machine as unknown as Machine, {} as never);
    device['initOsUpdateReports'](replyingChannel([]) as any);
    await vi.advanceTimersByTimeAsync(0);
    const reads = () => machine.getOsUpdateStatus.mock.calls.length;

    device['setOsUpdate']({ version: '0.5.0' });
    await vi.advanceTimersByTimeAsync(0);
    const start = reads();

    // 120 seconds of checks every 3 seconds...
    await vi.advanceTimersByTimeAsync(120_000);
    expect(reads()).toBe(start + 40);
    // ...then the next one only after 30 seconds.
    await vi.advanceTimersByTimeAsync(29_000);
    expect(reads()).toBe(start + 40);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reads()).toBe(start + 41);
    device['stopOsUpdateReports']?.();
  });

  it('keeps one chain of checks when a target arrives during a check', async () => {
    vi.useFakeTimers();
    let release: (() => void) | undefined;
    const status = { compatible: 'castmill-os-genericx86-64', state: 'idle' };
    const machine = {
      getSetting: vi.fn().mockResolvedValue(null),
      // The first read hangs until released.
      getOsUpdateStatus: vi
        .fn()
        .mockImplementationOnce(
          () => new Promise((resolve) => (release = () => resolve(status)))
        )
        .mockImplementation(async () => status),
      setOsUpdate: vi.fn().mockResolvedValue(undefined),
    };
    const device = new Device(machine as unknown as Machine, {} as never);
    device['initOsUpdateReports'](replyingChannel([]) as any);
    await vi.advanceTimersByTimeAsync(0);
    expect(machine.getOsUpdateStatus).toHaveBeenCalledTimes(1);

    // Targets arrive while that read is pending: no second read in parallel.
    device['setOsUpdate']({ version: '0.5.0' });
    device['setOsUpdate']({ version: '0.5.1' });
    await vi.advanceTimersByTimeAsync(0);
    expect(machine.getOsUpdateStatus).toHaveBeenCalledTimes(1);

    // Released: one check follows at once, then one every 3 seconds.
    release!();
    await vi.advanceTimersByTimeAsync(0);
    expect(machine.getOsUpdateStatus).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(machine.getOsUpdateStatus).toHaveBeenCalledTimes(5);
    device['stopOsUpdateReports']?.();
  });

  it('sends nothing on platforms without OS updates', () => {
    const device = new Device(
      { getSetting: vi.fn() } as unknown as Machine,
      {} as never
    );
    const ch = channel();
    device['initOsUpdateReports'](ch as any);
    expect(ch.push).not.toHaveBeenCalled();
  });
});

import { EventEmitter } from 'eventemitter3';
import { cleanup, fireEvent, render, screen } from '@solidjs/testing-library';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Device } from '../src/classes/device';
import {
  type DeviceServer,
  DEFAULT_SERVERS,
  LOCAL_SERVER,
  getServerUpdateUrl,
  normalizeServerUrl,
  requireUpdateTarget,
  serversFromEnv,
  withDefaultServer,
} from '../src/classes/servers';
import { MenuComponent } from '../src/components/menu.component';
import { ServerDialog } from '../src/components/server-dialog.component';

const SERVERS: readonly DeviceServer[] = [
  { name: 'Production', url: 'https://castmill.net' },
  { name: 'Development', url: 'https://castmill.dev' },
];

const getDefaultUrl = (servers: readonly DeviceServer[]) =>
  servers.find((server) => server.default)?.url;

const key = (target: Element | Window, keyCode: number) =>
  fireEvent.keyDown(target, { keyCode, key: String(keyCode) });

function createDevice(savedUrl: string, canSelect = true) {
  const setBaseUrl = vi.fn(async (_url: string) => {});
  const overrides: Record<string, unknown> = {
    id: 'device-1',
    name: 'Lobby',
    canSelectServer: () => canSelect,
    getAvailableBaseUrls: () => [...SERVERS],
    getBaseUrl: async () => savedUrl,
    setBaseUrl,
    getCapabilities: () => ({}),
    getDeviceInfo: async () => ({}),
  };
  const device = new Proxy(overrides, {
    get: (target, prop: string) =>
      prop in target ? target[prop] : vi.fn(async () => undefined),
  }) as unknown as Device;
  return { device, setBaseUrl };
}

async function openServerMenu(device: Device) {
  render(() => <MenuComponent device={device} />);
  fireEvent.click(window);
  // Let the menu's async resources settle so rows are not re-rendered.
  await new Promise((resolve) => setTimeout(resolve, 0));
  fireEvent.click(await screen.findByText(/^\W*Settings$/));
  fireEvent.click(await screen.findByText(/^\W*Server$/));
}

describe('normalizeServerUrl', () => {
  it.each([
    ['castmill.net', 'https://castmill.net'],
    [' HTTP://Castmill.DEV/ ', 'http://castmill.dev'],
    ['192.168.68.57:4000', 'https://192.168.68.57:4000'],
    ['http://192.168.68.57:4000//', 'http://192.168.68.57:4000'],
    ['https://example.com/castmill', 'https://example.com/castmill'],
    ['http://[::1]:4000', 'http://[::1]:4000'],
    ['https://[2001:db8::8a2e:370:7334]', 'https://[2001:db8::8a2e:370:7334]'],
    ['https://[1:2:3:4:5:6:7:8]', 'https://[1:2:3:4:5:6:7:8]'],
    ['https://[::ffff:192.0.2.1]', 'https://[::ffff:192.0.2.1]'],
    ['http://10.0.0.255:4000', 'http://10.0.0.255:4000'],
    ['https://castmill.net1', 'https://castmill.net1'],
  ])('normalizes %s', (input, expected) => {
    expect(normalizeServerUrl(input)).toBe(expected);
  });

  it.each([
    '',
    '   ',
    'ftp://castmill.net',
    'https://',
    'https://castmill.net:99999',
    'https://user@castmill.net',
    'https://castmill.net?x=1',
    'https://cast mill.net',
    'https://-castmill.net',
    'https://[::::]',
    'https://[1:2:3:4:5:6:7:8:9]',
    'https://[1::2::3]',
    'https://[12345::1]',
    'https://[::ffff:300.1.1.1]',
    'http://192.168.1.999:4000',
    'http://192.168.1:4000',
    'http://1.2.3.4.5',
    'https://castmill.123',
    'https://0x7f.0.0.1',
  ])('rejects %j', (input) => {
    expect(normalizeServerUrl(input)).toBeUndefined();
  });
});

describe('withDefaultServer', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('keeps the servers without a default address', () => {
    expect(withDefaultServer(SERVERS)).toEqual(SERVERS);
  });

  it('marks a listed server as the default', () => {
    expect(withDefaultServer(SERVERS, 'https://castmill.dev/')).toEqual([
      { name: 'Production', url: 'https://castmill.net' },
      { name: 'Development', url: 'https://castmill.dev', default: true },
    ]);
  });

  it('adds another address first and makes it the default', () => {
    expect(withDefaultServer(SERVERS, 'http://192.168.68.57:4000')).toEqual([
      { name: 'Default', url: 'http://192.168.68.57:4000', default: true },
      { name: 'Production', url: 'https://castmill.net' },
      { name: 'Development', url: 'https://castmill.dev' },
    ]);
  });

  it('sets the dashboard of the default server', () => {
    expect(
      withDefaultServer(
        SERVERS,
        'https://castmill.dev',
        'https://app.castmill.dev'
      )[1]
    ).toEqual({
      name: 'Development',
      url: 'https://castmill.dev',
      default: true,
      dashboardUrl: 'https://app.castmill.dev',
    });
    expect(
      withDefaultServer(SERVERS, 'http://host:4000', 'http://app')[0]
    ).toEqual({
      name: 'Default',
      url: 'http://host:4000',
      default: true,
      dashboardUrl: 'http://app',
    });
  });

  it('ignores an invalid address', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(withDefaultServer(SERVERS, 'ftp://x')).toEqual(SERVERS);
    expect(warn).toHaveBeenCalledOnce();
  });

  it('reads VITE_DEFAULT_BASE_URL at build time', async () => {
    vi.stubEnv('VITE_DEFAULT_BASE_URL', 'https://signage.example.com');
    vi.resetModules();
    const servers = await import('../src/classes/servers');
    expect(servers.getDefaultServer(servers.DEFAULT_SERVERS)).toEqual({
      name: 'Default',
      url: 'https://signage.example.com',
      default: true,
    });
  });
});

describe('serversFromEnv', () => {
  const env = {
    VITE_PRODUCTION_BASE_URL: 'https://castmill.example',
    VITE_PRODUCTION_DASHBOARD_URL: 'https://app.castmill.example/',
    VITE_PRODUCTION_UPDATE_URL: 'https://update.castmill.example',
    VITE_DEV_BASE_URL: 'https://castmill.test',
    VITE_DEV_DASHBOARD_URL: 'https://app.castmill.test',
    VITE_DEV_UPDATE_URL: 'https://update.castmill.test',
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('builds the servers of an installation', () => {
    expect(
      serversFromEnv({
        ...env,
        VITE_DEFAULT_BASE_URL: 'https://castmill.example',
      })
    ).toEqual([
      {
        name: 'Production',
        url: 'https://castmill.example',
        dashboardUrl: 'https://app.castmill.example',
        updateUrl: 'https://update.castmill.example',
        default: true,
      },
      {
        name: 'Development',
        url: 'https://castmill.test',
        dashboardUrl: 'https://app.castmill.test',
        updateUrl: 'https://update.castmill.test',
      },
    ]);
  });

  it('defaults to the Development server', () => {
    expect(getDefaultUrl(serversFromEnv(env))).toBe('https://castmill.test');
  });

  it('offers a local server when none is configured', () => {
    expect(serversFromEnv({})).toEqual([{ ...LOCAL_SERVER, default: true }]);
    expect(DEFAULT_SERVERS).toEqual([{ ...LOCAL_SERVER, default: true }]);
  });

  it('ignores an invalid server', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(
      serversFromEnv({
        VITE_PRODUCTION_BASE_URL: 'ftp://x',
        VITE_DEV_BASE_URL: 'https://castmill.test',
      }).map(({ url }) => url)
    ).toEqual(['https://castmill.test']);
  });

  it('finds the update host of a server', () => {
    const servers = serversFromEnv({
      ...env,
      VITE_DEFAULT_BASE_URL: 'https://castmill.example',
    });
    expect(getServerUpdateUrl(null, servers)).toBe(
      'https://update.castmill.example'
    );
    expect(getServerUpdateUrl('castmill.test/', servers)).toBe(
      'https://update.castmill.test'
    );
    expect(getServerUpdateUrl('https://other.example', servers)).toBe(
      undefined
    );
  });
});

describe('requireUpdateTarget', () => {
  const host = 'https://u.example/';

  it('accepts files on the update host', () => {
    const target = {
      version: '1.2.0',
      url: 'https://u.example/webos/firmware/OLED55%20X/03.30.85.epk',
    };
    expect(requireUpdateTarget(target, host)).toBe(target);
  });

  it.each([
    'https://u.example.evil.com/android/app/1.2.0/manifest.json',
    'https://evil.example/android/app/1.2.0/manifest.json',
    'http://u.example/android/app/1.2.0/manifest.json',
    'https://u.example/android/../../x',
    'https://u.example/android/%2E%2e/x',
    'https://u.example/android//x',
    'https://u.example/android/x?y',
    'https://u.example/android/x#y',
    'https://u.example/a\\b',
    'https://u.example/',
  ])('refuses %s', (url) => {
    expect(() => requireUpdateTarget({ version: '1.0.0', url }, host)).toThrow(
      'not on the update server'
    );
  });

  it('needs a target and an update host', () => {
    expect(() => requireUpdateTarget(null, host)).toThrow(
      'No update is available'
    );
    expect(() =>
      requireUpdateTarget({ version: '1.0.0', url: `${host}x` }, undefined)
    ).toThrow('No update server is configured');
  });
});

describe('legacy server variables', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(['VITE_DEV_BASE_URL', 'VITE_PRODUCTION_BASE_URL'])(
    'falls back to %s',
    async (name) => {
      vi.stubEnv('VITE_DEFAULT_BASE_URL', '');
      vi.stubEnv('VITE_DEV_BASE_URL', '');
      vi.stubEnv('VITE_PRODUCTION_BASE_URL', '');
      vi.stubEnv(name, 'https://legacy.example.com');
      vi.resetModules();
      const servers = await import('../src/classes/servers');
      expect(servers.getDefaultServer(servers.DEFAULT_SERVERS).url).toBe(
        'https://legacy.example.com'
      );
    }
  );
});

describe('Server menu', () => {
  afterEach(cleanup);

  it('offers the shared servers and a custom one', async () => {
    const { device, setBaseUrl } = createDevice('https://castmill.net');
    await openServerMenu(device);

    expect(await screen.findByText('Production')).toBeTruthy();
    expect(screen.getByText('Development')).toBeTruthy();
    const custom = screen.getByText('Custom…');
    expect(custom.querySelector('input')?.checked).toBe(false);

    fireEvent.click(screen.getByText('Development'));
    expect(setBaseUrl).toHaveBeenCalledWith('https://castmill.dev');
  });

  it('marks a saved unlisted server as custom and edits it', async () => {
    const { device, setBaseUrl } = createDevice('http://10.0.0.5:4000');
    await openServerMenu(device);

    const custom = (await screen.findByText('Custom…')).closest('div')!;
    expect(custom.textContent).toContain('http://10.0.0.5:4000');
    expect(custom.querySelector('input')?.checked).toBe(true);

    fireEvent.click(custom);
    const input = (await screen.findByLabelText(
      'Server address'
    )) as HTMLInputElement;
    expect(input.value).toBe('http://10.0.0.5:4000');

    fireEvent.input(input, { target: { value: '10.0.0.6:4000' } });
    key(input, 13);
    await vi.waitFor(() =>
      expect(setBaseUrl).toHaveBeenCalledWith('https://10.0.0.6:4000')
    );
  });

  it('closes the dialog on cancel without saving', async () => {
    const { device, setBaseUrl } = createDevice('https://castmill.net');
    await openServerMenu(device);
    fireEvent.click(await screen.findByText('Custom…'));
    const input = await screen.findByLabelText('Server address');
    expect((input as HTMLInputElement).value).toBe('');

    key(input, 461);
    expect(screen.queryByRole('dialog')).toBeNull();
    // The menu stayed open: the Back key never reached it.
    expect(screen.getByText('Production')).toBeTruthy();
    expect(setBaseUrl).not.toHaveBeenCalled();
  });

  it('closes the dialog with the Samsung Tizen Return key', async () => {
    const { device, setBaseUrl } = createDevice('https://castmill.net');
    await openServerMenu(device);
    fireEvent.click(await screen.findByText('Custom…'));
    const input = await screen.findByLabelText('Server address');

    key(input, 10009);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText('Production')).toBeTruthy();
    expect(setBaseUrl).not.toHaveBeenCalled();
  });

  it('selects a build default server as its own entry', async () => {
    const { device } = createDevice('http://192.168.68.57:4000');
    (device as any).getAvailableBaseUrls = () =>
      withDefaultServer(SERVERS, 'http://192.168.68.57:4000');
    await openServerMenu(device);

    const entry = (await screen.findByText('Default')).closest('div')!;
    expect(entry.querySelector('input')?.checked).toBe(true);
    const custom = screen.getByText('Custom…').closest('div')!;
    expect(custom.querySelector('input')?.checked).toBe(false);
  });

  it('shows actions that become available after startup', async () => {
    const { device } = createDevice('https://castmill.net');
    const events = new EventEmitter();
    let capabilities: Record<string, boolean> = {};
    Object.assign(device, {
      getCapabilities: () => capabilities,
      on: events.on.bind(events),
      off: events.off.bind(events),
    });
    render(() => <MenuComponent device={device} />);
    fireEvent.click(window);
    await screen.findByText(/Status/);
    expect(screen.queryByText(/Reboot Device/)).toBeNull();

    capabilities = { reboot: true };
    events.emit('capabilities');

    expect(await screen.findByText(/Reboot Device/)).toBeTruthy();
    cleanup();
    expect(events.listenerCount('capabilities')).toBe(0);
  });

  it('is hidden when the player fixes the server', async () => {
    const { device } = createDevice('https://castmill.net', false);
    render(() => <MenuComponent device={device} />);
    fireEvent.click(window);
    await screen.findByText(/Status/);
    expect(screen.queryByText(/Settings/)).toBeNull();
  });
});

describe('Menu header', () => {
  afterEach(cleanup);

  const showVersion = async (info: Record<string, string>) => {
    const { device } = createDevice('https://castmill.net');
    Object.assign(device, { getDeviceInfo: async () => info });
    render(() => <MenuComponent device={device} />);
    fireEvent.click(window);
    return (await screen.findByText(/^Version:/)).textContent;
  };

  it('shows the build commit after the version', async () => {
    expect(
      await showVersion({
        appType: 'android',
        appVersion: '1.0.0',
        appCommit: 'abcd1234',
      })
    ).toBe('Version: android 1.0.0 (abcd1234)');
  });

  it('shows only the version without a build commit', async () => {
    expect(await showVersion({ appType: 'android', appVersion: '1.0.0' })).toBe(
      'Version: android 1.0.0'
    );
  });
});

describe('ServerDialog', () => {
  afterEach(cleanup);

  function setup(onSave = vi.fn(async (_url: string) => {})) {
    const onCancel = vi.fn();
    render(() => <ServerDialog onSave={onSave} onCancel={onCancel} />);
    const input = screen.getByLabelText('Server address') as HTMLInputElement;
    return { onSave, onCancel, input };
  }

  it('focuses the address field', async () => {
    const { input } = setup();
    await vi.waitFor(() => expect(document.activeElement).toBe(input));
  });

  it('shows an error for an invalid address', async () => {
    const { onSave, input } = setup();
    fireEvent.input(input, { target: { value: 'ftp://x' } });
    fireEvent.click(screen.getByText('Connect'));
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Enter a server address'
    );
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.input(input, { target: { value: 'castmill.dev' } });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('saves when the keyboard submits the form', async () => {
    const { onSave, input } = setup();
    fireEvent.input(input, { target: { value: 'http://192.168.68.57:4000/' } });
    fireEvent.submit(input.form!);
    await vi.waitFor(() =>
      expect(onSave).toHaveBeenCalledWith('http://192.168.68.57:4000')
    );
  });

  it('shows an error when saving fails', async () => {
    const { input } = setup(vi.fn(async () => Promise.reject(new Error('x'))));
    fireEvent.input(input, { target: { value: 'castmill.dev' } });
    fireEvent.click(screen.getByText('Connect'));
    expect((await screen.findByRole('alert')).textContent).toContain(
      'could not be saved'
    );
  });

  it('moves focus with the remote arrows', () => {
    const { onCancel, onSave, input } = setup();
    const cancel = screen.getByText('Cancel');
    const connect = screen.getByText('Connect');

    key(input, 40);
    expect(document.activeElement).toBe(connect);
    key(connect, 37);
    expect(document.activeElement).toBe(cancel);
    key(cancel, 39);
    expect(document.activeElement).toBe(connect);
    key(connect, 38);
    expect(document.activeElement).toBe(input);

    cancel.focus();
    key(cancel, 13);
    expect(onCancel).toHaveBeenCalledOnce();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('keeps Tab focus inside the dialog', () => {
    const { input } = setup();
    const cancel = screen.getByText('Cancel');
    const connect = screen.getByText('Connect');

    key(input, 9);
    expect(document.activeElement).toBe(cancel);
    key(cancel, 9);
    expect(document.activeElement).toBe(connect);
    key(connect, 9);
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(input, { keyCode: 9, key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(connect);
  });

  it('cancels with Escape and the Cancel button', () => {
    const { onCancel, input } = setup();
    key(input, 27);
    fireEvent.click(screen.getByText('Cancel'));
    expect(onCancel).toHaveBeenCalledTimes(2);
  });

  it('cannot be cancelled while saving', async () => {
    let finish!: () => void;
    const { onCancel, input } = setup(
      vi.fn(() => new Promise<void>((resolve) => (finish = resolve)))
    );
    const cancel = screen.getByText('Cancel') as HTMLButtonElement;
    fireEvent.input(input, { target: { value: 'castmill.dev' } });
    fireEvent.click(screen.getByText('Connect'));

    await vi.waitFor(() => expect(cancel.disabled).toBe(true));
    key(input, 27);
    key(input, 461);
    fireEvent.click(cancel);
    expect(onCancel).not.toHaveBeenCalled();

    finish();
    await vi.waitFor(() => expect(cancel.disabled).toBe(false));
    key(input, 27);
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it('keeps clicks and keys from reaching the window', () => {
    const { input } = setup();
    const onWindow = vi.fn();
    window.addEventListener('keydown', onWindow);
    window.addEventListener('click', onWindow);
    window.addEventListener('touchstart', onWindow);
    key(input, 40);
    fireEvent.click(input);
    fireEvent.touchStart(input);
    window.removeEventListener('keydown', onWindow);
    window.removeEventListener('click', onWindow);
    window.removeEventListener('touchstart', onWindow);
    expect(onWindow).not.toHaveBeenCalled();
  });
});

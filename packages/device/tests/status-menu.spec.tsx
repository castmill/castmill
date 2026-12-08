import { cleanup, fireEvent, render, screen } from '@solidjs/testing-library';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Device, PlaybackInfo } from '../src/classes/device';
import { MenuComponent } from '../src/components/menu.component';

interface Options {
  connection?: 'connected' | 'disconnected' | 'not-initialized';
  online?: boolean;
  timerOff?: boolean;
  playback?: PlaybackInfo;
}

function createDevice(options: Options) {
  const nextOn = new Date(2026, 11, 5, 7, 0);
  const nextOff = new Date(2026, 11, 4, 22, 0);
  const overrides: Record<string, unknown> = {
    id: 'device-1',
    name: 'Lobby',
    canSelectServer: () => false,
    getAvailableBaseUrls: () => [],
    getBaseUrl: async () => '',
    getCapabilities: () => ({}),
    getDeviceInfo: async () => ({}),
    getServerConnectionStatus: () => options.connection ?? 'connected',
    getPlaybackInfo: () => options.playback,
    isTimerOff: async () => !!options.timerOff,
    getNextOnTime: async () => nextOn,
    getNextOffTime: async () => nextOff,
  };
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(options.online ?? true);
  return {
    device: new Proxy(overrides, {
      get: (target, prop: string) =>
        prop in target ? target[prop] : vi.fn(async () => undefined),
    }) as unknown as Device,
    nextOn,
    nextOff,
  };
}

async function openStatus(device: Device) {
  render(() => <MenuComponent device={device} />);
  fireEvent.click(window);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const header = await screen.findByText(/^\W*Status$/);
  const badge = header.querySelector<HTMLElement>(
    '[style*="background-color"]'
  );
  fireEvent.click(header);
  return badge?.style.backgroundColor;
}

describe('Status menu', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('shows the connection and what is playing', async () => {
    const { device, nextOff } = createDevice({
      playback: { playlist: 'Lunch menu', channel: 'Lobby screens' },
    });

    expect(await openStatus(device)).toBe('rgb(76, 175, 80)');
    expect(screen.getByText('Connected')).toBeTruthy();
    expect(screen.getByText(/Connected to the Castmill server/)).toBeTruthy();
    expect(screen.getByText('Playing')).toBeTruthy();
    expect(screen.getByText('Lobby screens')).toBeTruthy();
    expect(screen.getByText('Lunch menu')).toBeTruthy();
    expect(screen.getByText(nextOff.toLocaleString())).toBeTruthy();
  });

  it('shows an unreachable server while the network is up', async () => {
    const { device } = createDevice({ connection: 'disconnected' });

    expect(await openStatus(device)).toBe('rgb(255, 152, 0)');
    expect(screen.getByText('Server unreachable')).toBeTruthy();
    expect(screen.getByText('Nothing to play')).toBeTruthy();
  });

  it('shows a neutral state before the server connection opens', async () => {
    const { device } = createDevice({ connection: 'not-initialized' });

    expect(await openStatus(device)).toBe('rgb(158, 158, 158)');
    expect(screen.getByText('Connecting')).toBeTruthy();
    expect(screen.queryByText('Server unreachable')).toBeNull();
  });

  it('shows a missing network', async () => {
    const { device } = createDevice({
      connection: 'disconnected',
      online: false,
    });

    expect(await openStatus(device)).toBe('rgb(244, 67, 54)');
    expect(screen.getByText('No network')).toBeTruthy();
  });

  it('shows automation content without a channel', async () => {
    const { device } = createDevice({ playback: { playlist: 'Alarm' } });

    await openStatus(device);
    expect(screen.getByText('Automation')).toBeTruthy();
    expect(screen.queryByText('Channel')).toBeNull();
  });

  it('shows a black dot while the timer turns playback off', async () => {
    const { device, nextOn } = createDevice({
      timerOff: true,
      connection: 'disconnected',
    });

    expect(await openStatus(device)).toBe('rgb(0, 0, 0)');
    expect(screen.getByText('Playback turned off by timer')).toBeTruthy();
    expect(screen.getByText(nextOn.toLocaleString())).toBeTruthy();
    expect(screen.queryByText('Playing')).toBeNull();
  });

  it('shows no network before the connection times out', async () => {
    const { device } = createDevice({ online: false });
    expect(await openStatus(device)).toBe('rgb(244, 67, 54)');
    expect(screen.getByText('No network')).toBeTruthy();
  });

  it('follows network changes while the menu is open', async () => {
    const { device } = createDevice({});
    await openStatus(device);
    expect(screen.getByText('Connected')).toBeTruthy();

    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    (device as any).getServerConnectionStatus = () => 'disconnected';
    window.dispatchEvent(new Event('offline'));

    expect(await screen.findByText('No network')).toBeTruthy();
  });
});

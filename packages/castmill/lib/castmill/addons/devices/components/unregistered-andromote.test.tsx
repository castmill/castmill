import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@solidjs/testing-library';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ANDROMOTE_POLL_MS } from './andromote-panel';
import { UnregisteredAndromote } from './unregistered-andromote';
import { DevicesService } from '../services/devices.service';

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));

vi.mock('@castmill/ui-common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@castmill/ui-common')>()),
  useToast: () => toast,
}));

vi.mock('../services/devices.service', () => ({
  DevicesService: { listUnregisteredAndromote: vi.fn() },
}));

const list = DevicesService.listUnregisteredAndromote as unknown as ReturnType<
  typeof vi.fn
>;

const t = (key: string) => key;

const item = (overrides: Record<string, any> = {}) => ({
  id: 'inst-1',
  device_name: 'Lobby',
  hardware_id: 'hw-1',
  online: true,
  last_seen_at: '2026-01-02T10:00:00Z',
  last_ip: '10.0.0.5',
  unregistered_at: '2026-01-01T09:00:00Z',
  model: 'Box X',
  android_version: '11',
  session: null,
  ...overrides,
});

const renderSection = (props: Record<string, any> = {}) =>
  render(() => (
    <UnregisteredAndromote
      baseUrl="https://api.test"
      organizationId="org-1"
      role="admin"
      t={t}
      {...props}
    />
  ));

describe('UnregisteredAndromote', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    list.mockResolvedValue([item()]);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('lists removed devices for admins', async () => {
    renderSection();
    expect(
      await screen.findByText('devices.andromote.unregistered.title')
    ).toBeInTheDocument();
    expect(list).toHaveBeenCalledWith('https://api.test', 'org-1');
    expect(screen.getByText('Lobby')).toBeInTheDocument();
    expect(screen.getByText('10.0.0.5')).toBeInTheDocument();
    expect(screen.getByText('devices.andromote.status.online')).toBeVisible();
  });

  it('is hidden and does not fetch for other roles', async () => {
    for (const role of ['manager', 'member', '']) {
      const view = renderSection({ role });
      await Promise.resolve();
      expect(
        screen.queryByText('devices.andromote.unregistered.title')
      ).toBeNull();
      view.unmount();
    }
    expect(list).not.toHaveBeenCalled();
  });

  it('is hidden when there are no removed devices', async () => {
    list.mockResolvedValue([]);
    renderSection({ role: 'device_manager' });
    await waitFor(() => expect(list).toHaveBeenCalled());
    expect(
      screen.queryByText('devices.andromote.unregistered.title')
    ).toBeNull();
  });

  it('opens the installation viewer and the register dialog', async () => {
    const openWindow = vi.fn();
    const onRegister = vi.fn();
    renderSection({ openWindow, onRegister });

    fireEvent.click(
      await screen.findByText('devices.andromote.unregistered.connect')
    );
    expect(openWindow).toHaveBeenCalledWith(
      `${window.location.origin}/org/org-1/andromote/unregistered/inst-1`
    );

    fireEvent.click(
      screen.getByText('devices.andromote.unregistered.register')
    );
    expect(onRegister).toHaveBeenCalled();
  });

  it('disables connect while offline and shows open sessions', async () => {
    list.mockResolvedValue([
      item({ online: false, session: { id: 's1', status: 'active' } }),
    ]);
    renderSection();
    const connect = (
      await screen.findByText('devices.andromote.unregistered.connect')
    ).closest('button')!;
    expect(connect).toBeDisabled();
    expect(
      screen.getByText('devices.andromote.unregistered.sessionActive')
    ).toBeInTheDocument();
    expect(
      screen.queryByText('devices.andromote.unregistered.register')
    ).toBeNull();
  });

  it('polls and keeps the list when a refresh fails', async () => {
    vi.useFakeTimers();
    renderSection();
    await vi.waitFor(() => expect(screen.getByText('Lobby')).toBeTruthy());

    list.mockRejectedValueOnce(new Error('offline'));
    await vi.advanceTimersByTimeAsync(ANDROMOTE_POLL_MS);
    expect(list).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Lobby')).toBeTruthy();

    list.mockResolvedValueOnce([item({ device_name: 'Renamed' })]);
    await vi.advanceTimersByTimeAsync(ANDROMOTE_POLL_MS);
    expect(screen.getByText('Renamed')).toBeTruthy();
  });
});

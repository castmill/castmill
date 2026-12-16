import { describe, it, expect, vi, beforeEach } from 'vitest';
import { isNetworkStaff, loadNetworkStatus } from './network-staff';
import { NetworkService } from '../services/network.service';
import { startAuthSession } from '../components/auth-session';
import { store, setStore } from '../store/store';

vi.mock('../services/network.service', () => ({
  NetworkService: { checkAdminStatus: vi.fn() },
}));

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => (resolve = res));
  return { promise, resolve };
};

const status = (role?: 'admin' | 'manager') => ({
  is_admin: role === 'admin',
  network_id: 'net-1',
  role,
});

describe('loadNetworkStatus', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setStore('network', {
      loaded: false,
      loading: false,
      isAdmin: false,
      networkId: null,
      access: undefined,
      role: undefined,
    });
  });

  it('loads the role once per session', async () => {
    vi.mocked(NetworkService.checkAdminStatus).mockResolvedValue(
      status('manager')
    );

    await loadNetworkStatus();
    await loadNetworkStatus();

    expect(NetworkService.checkAdminStatus).toHaveBeenCalledTimes(1);
    expect(store.network).toMatchObject({
      loaded: true,
      loading: false,
      isAdmin: false,
      role: 'manager',
      networkId: 'net-1',
    });
    expect(isNetworkStaff()).toBe(true);
  });

  it('reloads a role that changed elsewhere when refreshing', async () => {
    vi.mocked(NetworkService.checkAdminStatus)
      .mockResolvedValueOnce(status('admin'))
      .mockResolvedValueOnce(status());

    await loadNetworkStatus();
    expect(isNetworkStaff()).toBe(true);

    await loadNetworkStatus({ refresh: true });
    expect(store.network.role).toBeUndefined();
    expect(isNetworkStaff()).toBe(false);
  });

  it('keeps the newest answer when requests overlap', async () => {
    const older = deferred<any>();
    vi.mocked(NetworkService.checkAdminStatus)
      .mockReturnValueOnce(older.promise)
      .mockResolvedValueOnce(status());

    const first = loadNetworkStatus();
    await loadNetworkStatus({ refresh: true });
    older.resolve(status('admin'));
    await first;

    expect(store.network.isAdmin).toBe(false);
  });

  it('ignores an answer for a session that has ended', async () => {
    const answer = deferred<any>();
    vi.mocked(NetworkService.checkAdminStatus).mockReturnValueOnce(
      answer.promise
    );

    const loading = loadNetworkStatus();
    startAuthSession();
    answer.resolve(status('admin'));
    await loading;

    expect(store.network.isAdmin).toBe(false);
    expect(store.network.role).toBeUndefined();
  });

  it('shows no network dashboard when the status fails to load', async () => {
    vi.mocked(NetworkService.checkAdminStatus).mockRejectedValue(
      new Error('offline')
    );
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await loadNetworkStatus();

    expect(store.network).toMatchObject({ loaded: true, isAdmin: false });
    expect(isNetworkStaff()).toBe(false);
  });
});

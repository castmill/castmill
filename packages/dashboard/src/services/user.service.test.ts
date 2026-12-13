import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  UserService,
  ChildOrganizationsError,
  SoleAdministratorError,
  AccountDeletionRefusedError,
} from './user.service';

let authSession = {};
vi.mock('../components/auth', () => ({
  authFetch: vi.fn((...args: any[]) => (global.fetch as any)(...args)),
  getAuthSession: () => authSession,
}));

vi.mock('../env', () => ({ baseUrl: 'https://api.example.com' }));

// Every test sets up its own responses: no mock implementation outlives it.
beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const refused = (body: unknown) => ({
  ok: false,
  status: 422,
  json: async () => body,
});

describe('UserService.deleteAccount', () => {
  it('reports an organization with child organizations', async () => {
    (global.fetch as any).mockResolvedValue(
      refused({
        error: 'has_child_organizations',
        organization_name: 'Parent Org',
      })
    );

    const error = await UserService.deleteAccount('u1').catch((e) => e);

    expect(error).toBeInstanceOf(ChildOrganizationsError);
    expect(error.organizationName).toBe('Parent Org');
  });

  it('reports a sole administrator', async () => {
    (global.fetch as any).mockResolvedValue(
      refused({ error: 'sole_administrator', organization_name: 'Shop' })
    );

    await expect(UserService.deleteAccount('u1')).rejects.toBeInstanceOf(
      SoleAdministratorError
    );
  });

  it('reports the last admin of a network', async () => {
    (global.fetch as any).mockResolvedValue(
      refused({ error: 'last_network_admin', network_name: 'Castmill' })
    );

    const error = await UserService.deleteAccount('u1').catch((e) => e);

    expect(error).toBeInstanceOf(AccountDeletionRefusedError);
    expect(error.reason).toBe('last_network_admin');
    expect(error.networkName).toBe('Castmill');
  });

  it('reports a root admin', async () => {
    (global.fetch as any).mockResolvedValue(refused({ error: 'root_admin' }));

    const error = await UserService.deleteAccount('u1').catch((e) => e);

    expect(error).toBeInstanceOf(AccountDeletionRefusedError);
    expect(error.reason).toBe('root_admin');
  });
});

describe('UserService.getPreferences', () => {
  const ok = (data: unknown) => ({
    ok: true,
    status: 200,
    json: async () => ({ data }),
  });

  it('shares one request between concurrent loads of the same user', async () => {
    (global.fetch as any).mockResolvedValue(
      ok({ theme: 'light', locale: 'ar' })
    );

    const [theme, locale] = await Promise.all([
      UserService.getPreferences('u1'),
      UserService.getPreferences('u1'),
    ]);

    expect(theme).toEqual({ theme: 'light', locale: 'ar' });
    expect(locale).toBe(theme);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenCalledWith(
      'https://api.example.com/dashboard/users/u1/preferences',
      { method: 'GET' }
    );

    // A later load asks the server again.
    await UserService.getPreferences('u1');
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it('starts a fresh request in a new sign-in session', async () => {
    let finishStale: (value: unknown) => void = () => {};
    (global.fetch as any)
      .mockReturnValueOnce(new Promise((resolve) => (finishStale = resolve)))
      .mockResolvedValueOnce(ok({ theme: 'light' }))
      .mockResolvedValueOnce(ok({ theme: 'light' }));

    const stale = UserService.getPreferences('u1');
    // Signing out and back in as the same user starts a new session.
    authSession = {};
    const fresh = UserService.getPreferences('u1');

    expect(fresh).not.toBe(stale);
    expect(global.fetch).toHaveBeenCalledTimes(2);
    await expect(fresh).resolves.toEqual({ theme: 'light' });

    finishStale(ok({ theme: 'dark' }));
    await expect(stale).resolves.toEqual({ theme: 'dark' });
    // The stale request finishing does not drop the new session's request.
    const next = UserService.getPreferences('u1');
    expect(next).not.toBe(stale);
    await expect(next).resolves.toEqual({ theme: 'light' });
  });

  it('loads other users and retries after a failure', async () => {
    (global.fetch as any).mockRejectedValueOnce(new Error('offline'));
    await expect(UserService.getPreferences('u1')).rejects.toThrow('offline');

    (global.fetch as any).mockResolvedValue(ok({ locale: 'sv' }));
    await expect(UserService.getPreferences('u1')).resolves.toEqual({
      locale: 'sv',
    });
    await UserService.getPreferences('u2');
    expect(global.fetch).toHaveBeenLastCalledWith(
      'https://api.example.com/dashboard/users/u2/preferences',
      { method: 'GET' }
    );
  });

  it('saves the locale with the other preferences', async () => {
    (global.fetch as any).mockResolvedValue(ok({ locale: 'ko' }));

    await UserService.updatePreferences('u1', { locale: 'ko' });

    expect(global.fetch).toHaveBeenCalledWith(
      'https://api.example.com/dashboard/users/u1/preferences',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ preferences: { locale: 'ko' } }),
      })
    );
  });
});

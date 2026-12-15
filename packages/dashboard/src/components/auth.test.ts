import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('phoenix', () => {
  const push = { receive: () => push };
  return {
    Socket: class {
      connect() {}
      channel() {
        return { join: () => push };
      }
    },
  };
});

describe('auth', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('exposes authFetch on the store without calling it', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null));
    vi.resetModules();

    const { authFetch } = await import('./auth');
    const { store } = await import('../store');

    expect(store.authFetch).toBe(authFetch);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('starts a new sign-in session on every sign-in and sign-out', async () => {
    vi.resetModules();
    const { getAuthSession, loginUser, resetSession } = await import('./auth');

    const initial = getAuthSession();
    await loginUser({ user: { id: 'u1' }, token: 't1' });
    const first = getAuthSession();
    resetSession();
    const signedOut = getAuthSession();
    await loginUser({ user: { id: 'u1' }, token: 't1' });

    expect(new Set([initial, first, signedOut, getAuthSession()]).size).toBe(4);
    resetSession();
  });

  it('clears the organizations on sign-out', async () => {
    vi.resetModules();
    const { resetSession } = await import('./auth');
    const { store, setStore } = await import('../store');
    setStore('organizations', {
      data: [{ id: 'org-a', name: 'A' } as any],
      loaded: true,
      selectedId: 'org-a',
      selectedName: 'A',
    });

    resetSession();

    expect(store.organizations.data).toEqual([]);
    expect(store.organizations.loaded).toBe(false);
    expect(store.organizations.selectedId).toBeNull();
  });

  it('clears the network role on sign-out', async () => {
    vi.resetModules();
    const { resetSession } = await import('./auth');
    const { store, setStore } = await import('../store');
    setStore('network', {
      loaded: true,
      loading: false,
      isAdmin: true,
      networkId: 'net-1',
      access: 'full',
      role: 'admin',
    });

    resetSession();

    // The next user's role is loaded again, not inherited.
    expect(store.network).toMatchObject({
      loaded: false,
      isAdmin: false,
      networkId: null,
    });
    expect(store.network.role).toBeUndefined();
    expect(store.network.access).toBeUndefined();
  });
});

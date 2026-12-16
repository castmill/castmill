import { beforeEach, describe, expect, it, vi } from 'vitest';
import { store, setStore } from '../store/store';
import { OrganizationsService } from '../services/organizations.service';
import { loadPermissions } from '../hooks/usePermissions';
import { pinAuthSession, startAuthSession } from '../components/auth-session';
import {
  dropOrganization,
  refreshOrganizationAccess,
  reloadAfterLeaving,
  reloadOrganizations,
} from './organization-membership';

const auth = vi.hoisted(() => ({
  user: { id: 'user-1' } as { id: string } | null,
}));
vi.mock('../components/auth', () => ({ getUser: () => auth.user }));
vi.mock('../services/organizations.service', () => ({
  OrganizationsService: { getAll: vi.fn() },
}));
vi.mock('../hooks/usePermissions', () => ({
  loadPermissions: vi.fn(() => Promise.resolve()),
}));

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => (resolve = res));
  return { promise, resolve };
};

const org = (id: string) => ({
  id,
  name: `Org ${id}`,
  created_at: '2024-01-01T00:00:00Z',
  updated_at: '2024-01-01T00:00:00Z',
});

describe('organization membership sync', () => {
  beforeEach(() => {
    vi.mocked(OrganizationsService.getAll).mockReset();
    auth.user = { id: 'user-1' };
    vi.mocked(loadPermissions).mockClear();
    setStore('organizations', {
      data: [org('a'), org('b')],
      loaded: true,
      loading: false,
      selectedId: 'b',
      selectedName: 'Org b',
    });
  });

  it('drops an organization and selects another when it was current', () => {
    dropOrganization('b');
    expect(store.organizations.data.map((o) => o.id)).toEqual(['a']);
    expect(store.organizations.selectedId).toBe('a');
  });

  it('keeps the selection when another organization is dropped', () => {
    dropOrganization('a');
    expect(store.organizations.selectedId).toBe('b');
    dropOrganization('unknown');
    expect(store.organizations.data.map((o) => o.id)).toEqual(['b']);
  });

  it('clears the selection when no organization is left', () => {
    dropOrganization('a');
    dropOrganization('b');
    expect(store.organizations.selectedId).toBeNull();
    expect(store.organizations.selectedName).toBe('');
  });

  it('reloads organizations, selecting the requested one', async () => {
    vi.mocked(OrganizationsService.getAll).mockResolvedValue([
      org('a'),
      org('b'),
      org('c'),
    ]);
    await reloadOrganizations('c');
    expect(OrganizationsService.getAll).toHaveBeenCalledWith('user-1');
    expect(store.organizations.selectedId).toBe('c');

    // Without a preference the current selection stays.
    await reloadOrganizations();
    expect(store.organizations.selectedId).toBe('c');
  });

  it('ignores a reload superseded by a newer one', async () => {
    const older = deferred<any>();
    const newer = deferred<any>();
    vi.mocked(OrganizationsService.getAll)
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise);

    const first = reloadOrganizations();
    const second = reloadOrganizations();
    newer.resolve([org('a')]);
    await second;
    older.resolve([org('a'), org('b'), org('c')]);
    await first;

    expect(store.organizations.data.map((o) => o.id)).toEqual(['a']);
  });

  it('keeps the selection a superseded reload asked for', async () => {
    const older = deferred<any>();
    const newer = deferred<any>();
    vi.mocked(OrganizationsService.getAll)
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise);

    const first = reloadOrganizations('c');
    const second = reloadOrganizations();
    newer.resolve([org('a'), org('b'), org('c')]);
    await second;
    older.resolve([org('a'), org('b'), org('c')]);
    await first;
    expect(store.organizations.selectedId).toBe('c');

    // Once applied, the requested selection is not reapplied later.
    setStore('organizations', 'selectedId', 'a');
    vi.mocked(OrganizationsService.getAll).mockResolvedValue([
      org('a'),
      org('c'),
    ]);
    await reloadOrganizations();
    expect(store.organizations.selectedId).toBe('a');
  });

  it('refetches a reload answered before an organization was dropped', async () => {
    const stale = deferred<any>();
    vi.mocked(OrganizationsService.getAll)
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce([org('a')]);

    const reloading = reloadOrganizations('b');
    dropOrganization('b');
    stale.resolve([org('a'), org('b')]);
    await reloading;

    expect(OrganizationsService.getAll).toHaveBeenCalledTimes(2);
    expect(store.organizations.data.map((o) => o.id)).toEqual(['a']);
    expect(store.organizations.selectedId).toBe('a');
  });

  it('ignores a reload answered after the user signed out', async () => {
    const pending = deferred<ReturnType<typeof org>[]>();
    vi.mocked(OrganizationsService.getAll).mockReturnValueOnce(pending.promise);
    const reload = reloadOrganizations('c');
    auth.user = { id: 'user-2' };
    pending.resolve([org('a'), org('b'), org('c')]);
    await reload;
    expect(store.organizations.data.map((o) => o.id)).toEqual(['a', 'b']);
    expect(store.organizations.selectedId).toBe('b');
  });

  it('ignores a reload answered after the same user signed in again', async () => {
    const pending = deferred<ReturnType<typeof org>[]>();
    vi.mocked(OrganizationsService.getAll).mockReturnValueOnce(pending.promise);
    const reload = reloadOrganizations('c');
    startAuthSession();
    pending.resolve([org('a'), org('b'), org('c')]);
    await expect(reload).resolves.toBeUndefined();
    expect(store.organizations.data.map((o) => o.id)).toEqual(['a', 'b']);

    // The selection asked for in the old session is not applied later.
    vi.mocked(OrganizationsService.getAll).mockResolvedValue([
      org('a'),
      org('b'),
      org('c'),
    ]);
    await reloadOrganizations();
    expect(store.organizations.selectedId).toBe('b');
  });

  it('resolves a superseded reload with the list the newer one applied', async () => {
    const older = deferred<any>();
    const newer = deferred<any>();
    vi.mocked(OrganizationsService.getAll)
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise);

    const first = reloadOrganizations();
    const second = reloadOrganizations();
    older.resolve([org('a'), org('b'), org('c')]);
    newer.resolve([org('a')]);

    await expect(first).resolves.toEqual([org('a')]);
    await expect(second).resolves.toEqual([org('a')]);
  });

  it('selects with a function of the applied organizations', async () => {
    vi.mocked(OrganizationsService.getAll).mockResolvedValue([
      org('a'),
      org('b'),
      org('c'),
    ]);
    const select = vi.fn(
      (organizations: { id: string }[]) => organizations.at(-1)?.id
    );
    await reloadOrganizations(select);
    expect(select).toHaveBeenCalledWith([org('a'), org('b'), org('c')]);
    expect(store.organizations.selectedId).toBe('c');
  });

  it('refreshes the permissions of the selected organization', async () => {
    vi.mocked(OrganizationsService.getAll).mockResolvedValue([
      org('a'),
      org('b'),
    ]);
    await refreshOrganizationAccess('b');
    expect(loadPermissions).toHaveBeenCalledWith('b', { keepCurrent: true });

    // Another organization's change leaves the selected one's permissions.
    vi.mocked(loadPermissions).mockClear();
    await refreshOrganizationAccess('a');
    expect(loadPermissions).not.toHaveBeenCalled();

    // Without an organization (after a reconnect), the selected one's.
    await refreshOrganizationAccess();
    expect(loadPermissions).toHaveBeenCalledWith('b', { keepCurrent: true });
  });

  describe('reloadAfterLeaving', () => {
    const ids = () => store.organizations.data.map((o) => o.id);

    it('applies the server list, keeping a membership that started again', async () => {
      vi.mocked(OrganizationsService.getAll).mockResolvedValue([
        org('a'),
        org('b'),
      ]);
      await expect(reloadAfterLeaving('b')).resolves.toEqual([
        org('a'),
        org('b'),
      ]);
      expect(ids()).toEqual(['a', 'b']);
      expect(store.organizations.selectedId).toBe('b');
    });

    it('drops the organization when reloading fails', async () => {
      vi.mocked(OrganizationsService.getAll).mockRejectedValue(
        new Error('offline')
      );
      await expect(reloadAfterLeaving('b')).resolves.toEqual([org('a')]);
      expect(ids()).toEqual(['a']);
    });

    it('does nothing for a session that ended before the answer', async () => {
      const sessionCurrent = pinAuthSession();
      startAuthSession();
      await expect(
        reloadAfterLeaving('b', sessionCurrent)
      ).resolves.toBeUndefined();
      expect(OrganizationsService.getAll).not.toHaveBeenCalled();
      expect(ids()).toEqual(['a', 'b']);
    });

    it('does not drop when the session ends while reloading', async () => {
      let reject!: (error: Error) => void;
      vi.mocked(OrganizationsService.getAll).mockReturnValue(
        new Promise((_, rej) => (reject = rej))
      );
      const leaving = reloadAfterLeaving('b');
      startAuthSession();
      reject(new Error('unauthorized'));
      await expect(leaving).resolves.toBeUndefined();
      expect(ids()).toEqual(['a', 'b']);
    });
  });
});

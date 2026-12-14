import { beforeEach, describe, expect, it, vi } from 'vitest';
import { store, setStore } from '../store/store';
import { OrganizationsService } from '../services/organizations.service';
import {
  dropOrganization,
  reloadOrganizations,
} from './organization-membership';

vi.mock('../components/auth', () => ({ getUser: () => ({ id: 'user-1' }) }));
vi.mock('../services/organizations.service', () => ({
  OrganizationsService: { getAll: vi.fn() },
}));

const org = (id: string) => ({
  id,
  name: `Org ${id}`,
  created_at: '2024-01-01T00:00:00Z',
  updated_at: '2024-01-01T00:00:00Z',
});

describe('organization membership sync', () => {
  beforeEach(() => {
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
});

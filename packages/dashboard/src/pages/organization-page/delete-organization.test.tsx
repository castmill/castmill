import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@solidjs/testing-library';
import { DeleteOrganization } from './delete-organization';
import { OrganizationsService } from '../../services/organizations.service';
import { store, setStore } from '../../store';
import { dropOrganization } from '../../utils/organization-membership';
import { startAuthSession } from '../../components/auth-session';

const navigate = vi.fn();

vi.mock('@solidjs/router', () => ({ useNavigate: () => navigate }));
vi.mock('../../services/organizations.service');
vi.mock('../../components/auth', () => ({ getUser: () => ({ id: 'user-1' }) }));
vi.mock('../../hooks/usePermissions', () => ({ loadPermissions: vi.fn() }));
vi.mock('../../i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params?.name ? `${key}:${params.name}` : key,
  }),
}));

const mockToast = { success: vi.fn(), error: vi.fn() };

vi.mock('@castmill/ui-common', async () => {
  const actual = await vi.importActual('@castmill/ui-common');
  return { ...actual, useToast: () => mockToast };
});

const org = (id: string) => ({ id, name: `Org ${id}` }) as any;

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => (resolve = res));
  return { promise, resolve };
};

const organizationIds = () => store.organizations.data.map((o) => o.id);

const openDialog = () => {
  render(() => (
    <DeleteOrganization organizationId="org-1" organizationName="Corner Shop" />
  ));
  fireEvent.click(screen.getByText('organization.delete.action'));
  return {
    input: screen.getByLabelText('organization.delete.typeName:Corner Shop'),
    confirm: () =>
      screen.getByText('organization.delete.confirmAction').closest('button')!,
  };
};

describe('DeleteOrganization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setStore('organizations', {
      data: [org('org-1'), org('org-2'), org('org-3')],
      loaded: true,
      loading: false,
      selectedId: 'org-1',
      selectedName: 'Org org-1',
    });
  });

  it('only enables deletion once the exact name is typed', () => {
    const { input, confirm } = openDialog();
    expect(confirm()).toBeDisabled();

    fireEvent.input(input, { target: { value: 'corner shop' } });
    expect(confirm()).toBeDisabled();

    fireEvent.input(input, { target: { value: 'Corner Shop' } });
    expect(confirm()).not.toBeDisabled();
  });

  it('deletes, reloads the organizations and opens the next one', async () => {
    vi.mocked(OrganizationsService.deleteOrganization).mockResolvedValue(
      undefined
    );
    vi.mocked(OrganizationsService.getAll).mockResolvedValue([
      { id: 'org-2', name: 'Other' } as any,
    ]);

    const { input, confirm } = openDialog();
    fireEvent.input(input, { target: { value: 'Corner Shop' } });
    fireEvent.click(confirm());

    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith('/org/org-2', { replace: true })
    );
    expect(OrganizationsService.deleteOrganization).toHaveBeenCalledWith(
      'org-1',
      'Corner Shop'
    );
    expect(organizationIds()).toEqual(['org-2']);
    expect(store.organizations.selectedId).toBe('org-2');
    expect(mockToast.success).toHaveBeenCalled();
  });

  it('goes to the start page when no organization is left', async () => {
    vi.mocked(OrganizationsService.deleteOrganization).mockResolvedValue(
      undefined
    );
    vi.mocked(OrganizationsService.getAll).mockResolvedValue([]);

    const { input, confirm } = openDialog();
    fireEvent.input(input, { target: { value: 'Corner Shop' } });
    fireEvent.click(confirm());

    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith('/', { replace: true })
    );
  });

  it('leaves the deleted organization even if reloading fails', async () => {
    vi.mocked(OrganizationsService.deleteOrganization).mockResolvedValue(
      undefined
    );
    vi.mocked(OrganizationsService.getAll).mockRejectedValue(
      new Error('offline')
    );

    const { input, confirm } = openDialog();
    fireEvent.input(input, { target: { value: 'Corner Shop' } });
    fireEvent.click(confirm());

    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith('/org/org-2', { replace: true })
    );
    expect(organizationIds()).toEqual(['org-2', 'org-3']);
    expect(store.organizations.selectedId).toBe('org-2');
    expect(mockToast.error).not.toHaveBeenCalled();
  });

  it('does not restore an organization dropped while reloading', async () => {
    vi.mocked(OrganizationsService.deleteOrganization).mockResolvedValue(
      undefined
    );
    const stale = deferred<any[]>();
    vi.mocked(OrganizationsService.getAll)
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce([org('org-2')]);

    const { input, confirm } = openDialog();
    fireEvent.input(input, { target: { value: 'Corner Shop' } });
    fireEvent.click(confirm());
    await waitFor(() =>
      expect(OrganizationsService.getAll).toHaveBeenCalledTimes(1)
    );

    // Access to org-3 ends before the list fetched earlier arrives.
    dropOrganization('org-3');
    stale.resolve([org('org-2'), org('org-3')]);

    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith('/org/org-2', { replace: true })
    );
    expect(organizationIds()).toEqual(['org-2']);
  });

  it('keeps acting on the deleted organization when the selection moves first', async () => {
    // The server ends the deleter's membership (and tells this dashboard)
    // before it answers the request.
    const deletion = deferred<void>();
    vi.mocked(OrganizationsService.deleteOrganization).mockReturnValue(
      deletion.promise
    );
    vi.mocked(OrganizationsService.getAll).mockRejectedValue(
      new Error('offline')
    );

    // Like the organization page: the props follow the selected organization.
    render(() => (
      <DeleteOrganization
        organizationId={store.organizations.selectedId!}
        organizationName={store.organizations.selectedName}
      />
    ));
    fireEvent.click(screen.getByText('organization.delete.action'));
    fireEvent.input(
      screen.getByLabelText('organization.delete.typeName:Org org-1'),
      { target: { value: 'Org org-1' } }
    );
    fireEvent.click(
      screen.getByText('organization.delete.confirmAction').closest('button')!
    );
    expect(OrganizationsService.deleteOrganization).toHaveBeenCalledWith(
      'org-1',
      'Org org-1'
    );

    dropOrganization('org-1');
    expect(store.organizations.selectedId).toBe('org-2');
    deletion.resolve();

    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith('/org/org-2', { replace: true })
    );
    expect(organizationIds()).toEqual(['org-2', 'org-3']);
    expect(mockToast.success).toHaveBeenCalledWith(
      'organization.delete.deleted:Org org-1'
    );
  });

  it('ignores a deletion that finishes after the user signed out', async () => {
    const deletion = deferred<void>();
    vi.mocked(OrganizationsService.deleteOrganization).mockReturnValue(
      deletion.promise
    );

    const { input, confirm } = openDialog();
    fireEvent.input(input, { target: { value: 'Corner Shop' } });
    fireEvent.click(confirm());

    // A new session (here: another sign-in) has loaded its organizations.
    startAuthSession();
    setStore('organizations', 'data', [org('org-1'), org('org-9')]);
    deletion.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(OrganizationsService.getAll).not.toHaveBeenCalled();
    expect(organizationIds()).toEqual(['org-1', 'org-9']);
    expect(navigate).not.toHaveBeenCalled();
    expect(mockToast.success).not.toHaveBeenCalled();
  });

  it('cannot be dismissed while deleting', async () => {
    let finish: () => void = () => {};
    vi.mocked(OrganizationsService.deleteOrganization).mockReturnValue(
      new Promise<void>((resolve) => (finish = resolve))
    );
    vi.mocked(OrganizationsService.getAll).mockResolvedValue([]);

    const { input, confirm } = openDialog();
    fireEvent.input(input, { target: { value: 'Corner Shop' } });
    fireEvent.click(confirm());
    fireEvent.keyDown(document, { key: 'Escape' });

    expect(
      screen.getByText('organization.delete.deleting')
    ).toBeInTheDocument();
    finish();
    await waitFor(() => expect(navigate).toHaveBeenCalled());
  });

  it('explains why the server refused', async () => {
    vi.mocked(OrganizationsService.deleteOrganization).mockRejectedValue(
      Object.assign(new Error('refused'), { code: 'has_child_organizations' })
    );

    const { input, confirm } = openDialog();
    fireEvent.input(input, { target: { value: 'Corner Shop' } });
    fireEvent.click(confirm());

    await waitFor(() =>
      expect(mockToast.error).toHaveBeenCalledWith(
        'organization.delete.errorChildren'
      )
    );
    expect(navigate).not.toHaveBeenCalled();
  });
});

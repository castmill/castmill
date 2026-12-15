import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@solidjs/testing-library';
import { I18nProvider } from '../../i18n';
import NetworkUsers from './network-users';
import { NetworkService } from '../../services/network.service';

// Toast spies
const toastSpies = {
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
};

vi.mock('@castmill/ui-common', async () => {
  const actual = await vi.importActual('@castmill/ui-common');
  return {
    ...actual,
    useToast: () => toastSpies,
  };
});

vi.mock('../../services/network.service', () => ({
  NetworkService: {
    listUsers: vi.fn(),
    listInvitations: vi.fn(),
    listOrganizations: vi.fn(),
    inviteUser: vi.fn(),
    deleteUser: vi.fn(),
    blockUser: vi.fn(),
    unblockUser: vi.fn(),
    deleteInvitation: vi.fn(),
    setNetworkRole: vi.fn(),
  },
}));

vi.mock('../../components/auth', () => ({
  getUser: () => ({ id: 'me' }),
}));

const mockStats = {
  organizations_count: 5,
  users_count: 25,
  devices_count: 100,
  teams_count: 10,
  total_storage_bytes: 1073741824,
};

vi.mock('./network-context', () => ({
  useNetworkContext: () => ({
    settings: () => null,
    setSettings: vi.fn(),
    stats: () => mockStats,
    setStats: vi.fn(),
    loading: () => false,
    error: () => null,
    reload: vi.fn(),
  }),
}));

const mockUsers = [
  {
    id: 'user-1',
    name: 'User 1',
    email: 'user1@example.com',
    inserted_at: '2024-01-01T00:00:00Z',
  },
  {
    id: 'user-2',
    name: 'User 2',
    email: 'user2@example.com',
    inserted_at: '2024-01-02T00:00:00Z',
  },
];

const renderUsers = () =>
  render(() => (
    <I18nProvider>
      <NetworkUsers />
    </I18nProvider>
  ));

// The ui-common Modal (bottom sheet on phones) has no dialog role.
const findModal = async () => {
  const overlays = await screen.findAllByTestId('modal-overlay');
  const modal = overlays[overlays.length - 1];
  // Its content is accessible once the opening transition starts.
  await waitFor(() => expect(modal.className).toMatch(/active/));
  return modal;
};

describe('NetworkUsers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(NetworkService.listUsers).mockResolvedValue({
      data: mockUsers,
      pagination: { page: 1, page_size: 20, total_count: 2, total_pages: 1 },
    });
    vi.mocked(NetworkService.listInvitations).mockResolvedValue([]);
    vi.mocked(NetworkService.listOrganizations).mockResolvedValue({
      data: [],
      pagination: { page: 1, page_size: 100, total_count: 0, total_pages: 0 },
    });
  });

  it('displays list of users', async () => {
    renderUsers();
    expect(
      screen.getByText('Invite and manage users across your network.')
    ).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByText('User 1')).toBeInTheDocument();
      expect(screen.getByText('user1@example.com')).toBeInTheDocument();
      expect(screen.getByText('User 2')).toBeInTheDocument();
      expect(screen.getByText('user2@example.com')).toBeInTheDocument();
    });
  });

  it('shows empty state when no users', async () => {
    vi.mocked(NetworkService.listUsers).mockResolvedValue({
      data: [],
      pagination: { page: 1, page_size: 20, total_count: 0, total_pages: 0 },
    });

    renderUsers();

    await waitFor(() => {
      expect(screen.getByText(/no users/i)).toBeInTheDocument();
    });
  });

  it('loads invitations on mount', async () => {
    renderUsers();

    await waitFor(() => {
      expect(NetworkService.listInvitations).toHaveBeenCalled();
    });
  });

  describe('network admin roles', () => {
    const roleUsers = [
      {
        id: 'me',
        name: 'Me Admin',
        email: 'me@example.com',
        role: 'admin' as const,
        inserted_at: '2024-01-01T00:00:00Z',
      },
      {
        id: 'admin-2',
        name: 'Other Admin',
        email: 'other@example.com',
        role: 'admin' as const,
        inserted_at: '2024-01-01T00:00:00Z',
      },
      {
        id: 'manager-1',
        name: 'Support Manager',
        email: 'manager@example.com',
        role: 'manager' as const,
        inserted_at: '2024-01-01T00:00:00Z',
      },
      {
        id: 'member-1',
        name: 'Plain Member',
        email: 'member@example.com',
        role: 'member' as const,
        inserted_at: '2024-01-01T00:00:00Z',
      },
      {
        id: 'blocked-1',
        name: 'Blocked Member',
        email: 'blocked@example.com',
        role: 'member' as const,
        blocked_at: '2024-02-01T00:00:00Z',
        inserted_at: '2024-01-01T00:00:00Z',
      },
      {
        id: 'blocked-admin',
        name: 'Blocked Admin',
        email: 'blocked-admin@example.com',
        role: 'admin' as const,
        blocked_at: '2024-02-01T00:00:00Z',
        inserted_at: '2024-01-01T00:00:00Z',
      },
    ];

    const row = (name: string) => screen.getByText(name).closest('tr')!;

    beforeEach(() => {
      vi.mocked(NetworkService.listUsers).mockResolvedValue({
        data: roleUsers,
        pagination: { page: 1, page_size: 20, total_count: 6, total_pages: 1 },
      });
    });

    it('shows each user’s network role and only the actions that apply', async () => {
      renderUsers();
      await waitFor(() => screen.getByText('Plain Member'));

      expect(
        within(row('Me Admin')).getByText('Network admin')
      ).toBeInTheDocument();
      expect(
        within(row('Support Manager')).getByText('Network manager')
      ).toBeInTheDocument();
      expect(
        within(row('Plain Member')).getByText('Member')
      ).toBeInTheDocument();

      // Yourself: no way to change your own role, block or delete yourself.
      expect(within(row('Me Admin')).queryAllByRole('button')).toHaveLength(0);

      // Other admins can change role but are never blocked or deleted.
      const other = within(row('Other Admin'));
      expect(
        other.getByRole('button', { name: 'Change network role Other Admin' })
      ).toBeInTheDocument();
      expect(
        other.queryByRole('button', { name: 'Block Other Admin' })
      ).toBeNull();
      expect(
        other.queryByRole('button', { name: 'Delete Other Admin' })
      ).toBeNull();

      // Managers are staff too: demote them before blocking.
      expect(
        within(row('Support Manager')).queryByRole('button', {
          name: 'Block Support Manager',
        })
      ).toBeNull();

      const member = within(row('Plain Member'));
      expect(
        member.getByRole('button', { name: 'Change network role Plain Member' })
      ).toBeInTheDocument();
      expect(
        member.getByRole('button', { name: 'Block Plain Member' })
      ).toBeInTheDocument();
      expect(
        member.getByRole('button', { name: 'Delete Plain Member' })
      ).toBeInTheDocument();

      const blockedAdmin = within(row('Blocked Admin'));
      expect(
        blockedAdmin.getByRole('button', { name: 'Unblock Blocked Admin' })
      ).toBeInTheDocument();
      expect(
        blockedAdmin.queryByRole('button', { name: 'Block Blocked Admin' })
      ).toBeNull();
      expect(
        blockedAdmin.queryByRole('button', { name: 'Delete Blocked Admin' })
      ).toBeNull();
    });

    const openRoleModal = async (name: string) => {
      fireEvent.click(
        within(row(name)).getByRole('button', {
          name: `Change network role ${name}`,
        })
      );
      return (await findModal()) as HTMLElement;
    };

    it('makes a member a network manager', async () => {
      vi.mocked(NetworkService.setNetworkRole).mockResolvedValue({
        success: true,
        user: { ...roleUsers[3], role: 'manager' },
      });
      renderUsers();
      await waitFor(() => screen.getByText('Plain Member'));

      const dialog = await openRoleModal('Plain Member');
      const save = within(dialog).getByRole('button', { name: 'Save' });
      // Unchanged role: nothing to save.
      expect(save).toBeDisabled();

      fireEvent.change(within(dialog).getByRole('combobox'), {
        target: { value: 'manager' },
      });
      expect(
        within(dialog).getByText(/organizations of the network/i)
      ).toBeInTheDocument();
      fireEvent.click(save);

      await waitFor(() =>
        expect(toastSpies.success).toHaveBeenCalledWith(
          'Plain Member is now Network manager'
        )
      );
      expect(NetworkService.setNetworkRole).toHaveBeenCalledWith(
        'member-1',
        'manager'
      );
      expect(
        within(row('Plain Member')).getByText('Network manager')
      ).toBeInTheDocument();
    });

    it('a late role change does not close a role dialog opened since', async () => {
      let respond: (value: any) => void = () => {};
      vi.mocked(NetworkService.setNetworkRole).mockReturnValueOnce(
        new Promise((resolve) => (respond = resolve))
      );
      renderUsers();
      await waitFor(() => screen.getByText('Plain Member'));

      let dialog = await openRoleModal('Plain Member');
      fireEvent.change(within(dialog).getByRole('combobox'), {
        target: { value: 'manager' },
      });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      await waitFor(() =>
        expect(screen.queryByTestId('modal-overlay')).toBeNull()
      );

      dialog = await openRoleModal('Other Admin');
      fireEvent.change(within(dialog).getByRole('combobox'), {
        target: { value: 'manager' },
      });
      // The pending request belongs to the closed dialog, not this one.
      expect(
        within(dialog).getByRole('button', { name: 'Save' })
      ).not.toBeDisabled();

      respond({ success: true, user: { ...roleUsers[3], role: 'manager' } });
      await waitFor(() =>
        expect(toastSpies.success).toHaveBeenCalledWith(
          'Plain Member is now Network manager'
        )
      );
      expect(
        within(row('Plain Member')).getByText('Network manager')
      ).toBeInTheDocument();

      // The other user's dialog stays open with its selection.
      const open = within(await findModal());
      expect(
        open.getByText('Choose the network role of "Other Admin".')
      ).toBeInTheDocument();
      expect((open.getByRole('combobox') as HTMLSelectElement).value).toBe(
        'manager'
      );
    });

    it("waits for a user's pending role change before saving another", async () => {
      let respond: (value: any) => void = () => {};
      vi.mocked(NetworkService.setNetworkRole)
        .mockReturnValueOnce(new Promise((resolve) => (respond = resolve)))
        .mockResolvedValue({
          success: true,
          user: { ...roleUsers[3], role: 'admin' },
        });
      renderUsers();
      await waitFor(() => screen.getByText('Plain Member'));

      let dialog = await openRoleModal('Plain Member');
      fireEvent.change(within(dialog).getByRole('combobox'), {
        target: { value: 'manager' },
      });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      await waitFor(() =>
        expect(screen.queryByTestId('modal-overlay')).toBeNull()
      );

      // Reopened while the first change is pending: another change for the
      // same user cannot be sent, so the two cannot finish out of order.
      dialog = await openRoleModal('Plain Member');
      fireEvent.change(within(dialog).getByRole('combobox'), {
        target: { value: 'admin' },
      });
      const saving = within(dialog).getByRole('button', { name: 'Saving...' });
      expect(saving).toBeDisabled();
      fireEvent.click(saving);
      expect(NetworkService.setNetworkRole).toHaveBeenCalledTimes(1);
      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      await waitFor(() =>
        expect(screen.queryByTestId('modal-overlay')).toBeNull()
      );

      // Other users stay editable.
      dialog = await openRoleModal('Other Admin');
      fireEvent.change(within(dialog).getByRole('combobox'), {
        target: { value: 'manager' },
      });
      expect(
        within(dialog).getByRole('button', { name: 'Save' })
      ).not.toBeDisabled();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      await waitFor(() =>
        expect(screen.queryByTestId('modal-overlay')).toBeNull()
      );

      respond({ success: true, user: { ...roleUsers[3], role: 'manager' } });
      await waitFor(() =>
        expect(
          within(row('Plain Member')).getByText('Network manager')
        ).toBeInTheDocument()
      );

      // Once it has finished, the next change is sent and shown.
      dialog = await openRoleModal('Plain Member');
      fireEvent.change(within(dialog).getByRole('combobox'), {
        target: { value: 'admin' },
      });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
      await waitFor(() =>
        expect(
          within(row('Plain Member')).getByText('Network admin')
        ).toBeInTheDocument()
      );
      expect(NetworkService.setNetworkRole).toHaveBeenLastCalledWith(
        'member-1',
        'admin'
      );
    });

    it('only offers the member role to blocked users', async () => {
      renderUsers();
      await waitFor(() => screen.getByText('Blocked Admin'));

      const dialog = await openRoleModal('Blocked Admin');
      const options = within(dialog)
        .getAllByRole('option')
        .map((option) => (option as HTMLOptionElement).value)
        .filter(Boolean);
      expect(options).toEqual(['member']);
    });

    it('shows why a role change failed and keeps the role', async () => {
      vi.mocked(NetworkService.setNetworkRole).mockRejectedValue(
        new Error('A network must keep an admin')
      );
      renderUsers();
      await waitFor(() => screen.getByText('Other Admin'));

      const dialog = await openRoleModal('Other Admin');
      fireEvent.change(within(dialog).getByRole('combobox'), {
        target: { value: 'member' },
      });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));

      await waitFor(() =>
        expect(toastSpies.error).toHaveBeenCalledWith(
          'A network must keep an admin'
        )
      );
      expect(
        within(row('Other Admin')).getByText('Network admin')
      ).toBeInTheDocument();
    });
  });
});

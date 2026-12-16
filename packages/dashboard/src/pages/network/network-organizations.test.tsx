import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  render,
  screen,
  fireEvent,
  waitFor,
  within,
} from '@solidjs/testing-library';
import { I18nProvider } from '../../i18n';
import NetworkOrganizations from './network-organizations';
import { NetworkService } from '../../services/network.service';
import { OrganizationsService } from '../../services/organizations.service';
import { store, setStore } from '../../store/store';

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
    listOrganizations: vi.fn(),
    createOrganization: vi.fn(),
    joinOrganization: vi.fn(),
    deleteOrganization: vi.fn(),
    blockOrganization: vi.fn(),
    unblockOrganization: vi.fn(),
    inviteUserToOrganization: vi.fn(),
    listRoles: vi.fn(() =>
      Promise.resolve({ core_roles: [], addon_roles: [] })
    ),
    listIntegrationSettings: vi.fn(() => Promise.resolve([])),
  },
}));

vi.mock('../../services/support-access.service', () => ({
  SupportAccessService: {
    get: vi.fn(() =>
      Promise.resolve({
        active: [],
        history: [],
        limits: { default_days: 14, max_days: 30 },
        permissions: { extend: true, end: true, convert: false },
      })
    ),
  },
}));

vi.mock('../../services/organizations.service', () => ({
  OrganizationsService: { getAll: vi.fn() },
}));

vi.mock('../../components/auth', () => ({
  getUser: () => ({ id: 'user-1' }),
}));

const mockStats = {
  organizations_count: 5,
  users_count: 25,
  devices_count: 100,
  teams_count: 10,
  total_storage_bytes: 1073741824,
};

const mockSetStats = vi.fn();

vi.mock('./network-context', () => ({
  useNetworkContext: () => ({
    settings: () => null,
    setSettings: vi.fn(),
    stats: () => mockStats,
    setStats: mockSetStats,
    loading: () => false,
    error: () => null,
    reload: vi.fn(),
  }),
}));

const mockOrganizations = {
  data: [
    {
      id: 'org-1',
      name: 'Organization 1',
      inserted_at: '2024-01-01T00:00:00Z',
      updated_at: '2024-01-01T00:00:00Z',
    },
    {
      id: 'org-2',
      name: 'Organization 2',
      inserted_at: '2024-01-02T00:00:00Z',
      updated_at: '2024-01-02T00:00:00Z',
    },
  ],
  pagination: {
    page: 1,
    page_size: 10,
    total_count: 2,
    total_pages: 1,
  },
};

const renderOrganizations = () =>
  render(() => (
    <I18nProvider>
      <NetworkOrganizations />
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

describe('NetworkOrganizations', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(NetworkService.listOrganizations).mockResolvedValue(
      mockOrganizations
    );
    setStore('organizations', {
      data: [],
      loaded: true,
      loading: false,
      selectedId: null,
      selectedName: '',
    });
    setStore('network', { isAdmin: true, role: 'admin' });
  });

  it('displays list of organizations', async () => {
    renderOrganizations();
    expect(
      screen.getByText('Create and manage organizations in your network.')
    ).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByText('Organization 1')).toBeInTheDocument();
      expect(screen.getByText('Organization 2')).toBeInTheDocument();
    });
  });

  it("lets network admins manage an organization's support access", async () => {
    renderOrganizations();
    await waitFor(() => screen.getByText('Organization 1'));

    fireEvent.click(
      screen.getByRole('button', { name: 'Support access Organization 1' })
    );
    expect(
      await screen.findByText('Support access to Organization 1')
    ).toBeInTheDocument();
    expect(
      await screen.findByText('No one has support access to this organization.')
    ).toBeInTheDocument();
  });

  it('opens the integration settings of an organization', async () => {
    renderOrganizations();
    await waitFor(() => screen.getByText('Organization 1'));

    fireEvent.click(
      screen.getByRole('button', {
        name: 'Integration settings Organization 1',
      })
    );
    await waitFor(() =>
      expect(
        screen.getByText('Integration settings – Organization 1')
      ).toBeInTheDocument()
    );
    expect(NetworkService.listIntegrationSettings).toHaveBeenCalledWith(
      'org-1'
    );

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() =>
      expect(
        screen.queryByText('Integration settings – Organization 1')
      ).toBeNull()
    );
  });

  it('blocks through a phone-ready modal with a sticky action row', async () => {
    renderOrganizations();
    await waitFor(() => screen.getByText('Organization 1'));

    fireEvent.click(
      screen.getByRole('button', { name: 'Block Organization 1' })
    );
    await waitFor(() =>
      expect(screen.getByText('Block Organization')).toBeInTheDocument()
    );

    const reason = screen.getByLabelText('Reason (optional)');
    const form = reason.closest('[class*="block-form"]');
    expect(form).not.toBeNull();
    expect(form!.classList.contains('block-form')).toBe(false);

    const actions = form!.querySelector('[data-modal-actions]');
    expect(actions).not.toBeNull();
    expect(actions!.className).toContain('modal-actions');
    expect(actions!.querySelectorAll('button')).toHaveLength(2);
  });

  it('keeps a blocked organization blocked after the list reloads', async () => {
    const blockedAt = '2024-02-01T00:00:00Z';
    vi.mocked(NetworkService.blockOrganization).mockResolvedValue({
      success: true,
      message: 'Organization blocked',
      organization: {
        id: 'org-1',
        name: 'Organization 1',
        blocked_at: blockedAt,
        blocked_reason: 'Unpaid',
      },
    });

    const { unmount } = renderOrganizations();
    await waitFor(() => screen.getByText('Organization 1'));

    fireEvent.click(
      screen.getByRole('button', { name: 'Block Organization 1' })
    );
    const modal = await findModal();
    fireEvent.click(within(modal).getByRole('button', { name: 'Block' }));
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Unblock Organization 1' })
      ).toBeInTheDocument()
    );

    // The list endpoint returns the blocking state, so a reload (here a
    // fresh page load) still shows the organization as blocked.
    vi.mocked(NetworkService.listOrganizations).mockResolvedValue({
      ...mockOrganizations,
      data: [
        {
          ...mockOrganizations.data[0],
          blocked_at: blockedAt,
          blocked_reason: 'Unpaid',
        },
        {
          ...mockOrganizations.data[1],
          blocked_at: null,
          blocked_reason: null,
        },
      ],
    });
    unmount();
    renderOrganizations();

    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Unblock Organization 1' })
      ).toBeInTheDocument()
    );
    expect(
      screen.queryByRole('button', { name: 'Block Organization 1' })
    ).toBeNull();
    expect(
      screen.getByRole('button', { name: 'Block Organization 2' })
    ).toBeInTheDocument();
    expect(screen.getAllByText('Blocked')).toHaveLength(1);
  });

  const typeName = (name: string) =>
    fireEvent.input(screen.getByPlaceholderText(/enter organization name/i), {
      target: { value: name },
    });
  const clickCreate = () =>
    fireEvent.click(screen.getByText(/^create$/i).closest('button')!);
  const chooseAccess = (value: string) =>
    fireEvent.change(screen.getByLabelText('Your access'), {
      target: { value },
    });

  it('creates an organization with 14 days of support access by default', async () => {
    const newOrg = {
      id: 'org-new',
      name: 'New Organization',
      inserted_at: '2024-01-03T00:00:00Z',
      updated_at: '2024-01-03T00:00:00Z',
    };
    vi.mocked(NetworkService.createOrganization).mockResolvedValue(newOrg);
    vi.mocked(OrganizationsService.getAll).mockResolvedValue([
      { ...newOrg, created_at: newOrg.inserted_at },
    ]);

    renderOrganizations();
    await waitFor(() => screen.getByText('Organization 1'));

    typeName('New Organization');
    clickCreate();

    await waitFor(() => {
      expect(NetworkService.createOrganization).toHaveBeenCalledWith(
        'New Organization',
        { join: false, supportDays: 14 }
      );
      expect(toastSpies.success).toHaveBeenCalled();
    });
    expect(OrganizationsService.getAll).toHaveBeenCalledWith('user-1');
    await waitFor(() => expect(store.organizations.selectedId).toBe('org-new'));
    expect(store.organizations.selectedName).toBe('New Organization');
  });

  it('creates an organization without joining it', async () => {
    vi.mocked(NetworkService.createOrganization).mockResolvedValue({
      id: 'org-new',
      name: 'New Organization',
      inserted_at: '2024-01-03T00:00:00Z',
      updated_at: '2024-01-03T00:00:00Z',
    });
    renderOrganizations();
    await waitFor(() => screen.getByText('Organization 1'));

    chooseAccess('none');
    typeName('New Organization');
    clickCreate();

    await waitFor(() =>
      expect(NetworkService.createOrganization).toHaveBeenCalledWith(
        'New Organization',
        { join: false, supportDays: undefined }
      )
    );
    expect(OrganizationsService.getAll).not.toHaveBeenCalled();
    expect(store.organizations.selectedId).toBeNull();
  });

  it('asks before creating an organization with a permanent admin', async () => {
    vi.mocked(NetworkService.createOrganization).mockResolvedValue({
      id: 'org-new',
      name: 'New Organization',
      inserted_at: '2024-01-03T00:00:00Z',
      updated_at: '2024-01-03T00:00:00Z',
    });
    vi.mocked(OrganizationsService.getAll).mockResolvedValue([]);
    renderOrganizations();
    await waitFor(() => screen.getByText('Organization 1'));

    chooseAccess('permanent');
    typeName('New Organization');
    clickCreate();

    const dialog = await findModal();
    expect(
      within(dialog).getByText(/permanent administrator of "New Organization"/)
    ).toBeInTheDocument();
    expect(NetworkService.createOrganization).not.toHaveBeenCalled();

    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Join permanently' })
    );
    await waitFor(() =>
      expect(NetworkService.createOrganization).toHaveBeenCalledWith(
        'New Organization',
        { join: true, supportDays: undefined }
      )
    );
  });

  it('joins temporarily with the chosen duration', async () => {
    setStore('organizations', 'data', [
      { ...mockOrganizations.data[0], created_at: '2024-01-01T00:00:00Z' },
    ]);
    vi.mocked(NetworkService.joinOrganization).mockResolvedValue({
      id: 'org-2',
      name: 'Organization 2',
    });
    vi.mocked(OrganizationsService.getAll).mockResolvedValue(
      mockOrganizations.data.map((org) => ({
        ...org,
        created_at: org.inserted_at,
      }))
    );
    renderOrganizations();
    await waitFor(() => screen.getByText('Organization 2'));

    // Only organizations the user is not in can be joined.
    const joinButtons = screen.getAllByRole('button', {
      name: /^Join temporarily /,
    });
    expect(joinButtons).toHaveLength(1);
    fireEvent.click(joinButtons[0]);

    const dialog = await findModal();
    fireEvent.change(within(dialog).getByLabelText('Duration'), {
      target: { value: '7' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Join' }));

    await waitFor(() =>
      expect(toastSpies.success).toHaveBeenCalledWith(
        'You have support access to Organization 2 for 7 days.'
      )
    );
    expect(NetworkService.joinOrganization).toHaveBeenCalledWith('org-2', 7);
    expect(store.organizations.selectedId).toBe('org-2');
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: /^Join temporarily / })
      ).toBeNull()
    );
  });

  it('lets network admins join permanently after confirming', async () => {
    vi.mocked(NetworkService.joinOrganization).mockResolvedValue({
      id: 'org-1',
      name: 'Organization 1',
    });
    vi.mocked(OrganizationsService.getAll).mockResolvedValue([]);
    renderOrganizations();
    await waitFor(() => screen.getByText('Organization 1'));

    fireEvent.click(
      screen.getByRole('button', { name: 'Join permanently Organization 1' })
    );
    const dialog = await findModal();
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Join permanently' })
    );

    await waitFor(() =>
      expect(toastSpies.success).toHaveBeenCalledWith(
        'You are now an administrator of Organization 1.'
      )
    );
    expect(NetworkService.joinOrganization).toHaveBeenCalledWith(
      'org-1',
      undefined
    );
  });

  it('shows why joining an organization failed', async () => {
    vi.mocked(NetworkService.joinOrganization).mockRejectedValue(
      new Error('You are already a member of this organization')
    );
    renderOrganizations();
    await waitFor(() => screen.getByText('Organization 1'));

    fireEvent.click(
      screen.getByRole('button', { name: 'Join temporarily Organization 1' })
    );
    fireEvent.click(
      within(await findModal()).getByRole('button', {
        name: 'Join',
      })
    );

    await waitFor(() =>
      expect(toastSpies.error).toHaveBeenCalledWith(
        'You are already a member of this organization'
      )
    );
    expect(store.organizations.selectedId).toBeNull();
  });

  describe('network managers', () => {
    beforeEach(() => {
      setStore('network', { isAdmin: false, role: 'manager' });
      vi.mocked(NetworkService.listOrganizations).mockResolvedValue({
        ...mockOrganizations,
        data: [
          {
            ...mockOrganizations.data[0],
            support_access: {
              grant_id: 'grant-1',
              role: 'manager',
              origin: 'onboarding',
              expires_at: '2024-01-15T10:00:00Z',
            },
            can_onboard: true,
          },
          { ...mockOrganizations.data[1], can_onboard: false },
        ],
      });
    });

    it('only get support access and the actions they may use', async () => {
      setStore('organizations', 'data', [
        { ...mockOrganizations.data[0], created_at: '2024-01-01T00:00:00Z' },
      ]);
      renderOrganizations();
      await waitFor(() => screen.getByText('Organization 1'));

      // Support badge with the end date of their own access.
      expect(screen.getByText(/^Support until /)).toBeInTheDocument();

      // Durations only: no "no access" or permanent options.
      const options = Array.from(
        (screen.getByLabelText('Your access') as HTMLSelectElement).options
      ).map((option) => option.value);
      expect(options).not.toContain('none');
      expect(options).not.toContain('permanent');

      expect(
        screen.queryByRole('button', { name: /^Join permanently / })
      ).toBeNull();
      expect(screen.queryByRole('button', { name: /^Block / })).toBeNull();
      expect(screen.queryByRole('button', { name: /^Delete / })).toBeNull();
      expect(
        screen.queryByRole('button', { name: /^Integration settings / })
      ).toBeNull();
      expect(
        screen.queryByRole('button', { name: /^Support access / })
      ).toBeNull();

      // Invites only where they onboard.
      expect(
        screen.getByRole('button', { name: 'Invite User Organization 1' })
      ).toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: 'Invite User Organization 2' })
      ).toBeNull();
      expect(
        screen.getByRole('button', { name: 'Join temporarily Organization 2' })
      ).toBeInTheDocument();
    });

    it('invites users with any organization role', async () => {
      vi.mocked(NetworkService.inviteUserToOrganization).mockResolvedValue({
        success: true,
        message: 'ok',
      });
      renderOrganizations();
      await waitFor(() => screen.getByText('Organization 1'));

      fireEvent.click(
        screen.getByRole('button', { name: 'Invite User Organization 1' })
      );
      const dialog = await findModal();
      expect(
        within(dialog).getByText('Invite a user to Organization 1.')
      ).toBeInTheDocument();
      const roles = Array.from(
        (within(dialog).getByLabelText('Role') as HTMLSelectElement).options
      ).map((option) => option.value);
      expect(roles).toEqual(
        expect.arrayContaining(['admin', 'manager', 'guest'])
      );

      fireEvent.input(within(dialog).getByLabelText('Email Address'), {
        target: { value: 'owner@customer.com' },
      });
      fireEvent.change(within(dialog).getByLabelText('Role'), {
        target: { value: 'editor' },
      });
      fireEvent.click(
        within(dialog).getByRole('button', { name: 'Send Invitation' })
      );

      await waitFor(() =>
        expect(NetworkService.inviteUserToOrganization).toHaveBeenCalledWith(
          'org-1',
          'owner@customer.com',
          'editor'
        )
      );
      await waitFor(() =>
        expect(toastSpies.success).toHaveBeenCalledWith(
          'Invitation sent successfully'
        )
      );
      // The modal closes after a successful invitation.
      await waitFor(() =>
        expect(screen.queryByTestId('modal-overlay')).toBeNull()
      );
    });
  });

  describe('on a phone', () => {
    const OriginalResizeObserver = globalThis.ResizeObserver;
    const originalRect = Element.prototype.getBoundingClientRect;

    beforeEach(() => {
      // A 320px-wide container: tables become cards.
      Element.prototype.getBoundingClientRect = function () {
        return {
          width: 320,
          height: 40,
          top: 0,
          left: 0,
          right: 320,
          bottom: 40,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect;
      };
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
    });

    afterEach(() => {
      Element.prototype.getBoundingClientRect = originalRect;
      globalThis.ResizeObserver = OriginalResizeObserver;
    });

    it('shows the support badge on cards', async () => {
      setStore('network', { isAdmin: false, role: 'manager' });
      vi.mocked(NetworkService.listOrganizations).mockResolvedValue({
        ...mockOrganizations,
        data: [
          {
            ...mockOrganizations.data[0],
            support_access: {
              grant_id: 'grant-1',
              role: 'manager',
              origin: 'onboarding',
              expires_at: '2024-01-15T10:00:00Z',
            },
          },
          mockOrganizations.data[1],
        ],
      });
      const { container } = renderOrganizations();
      await waitFor(() => screen.getByText('Organization 1'));

      expect(container.querySelector('table')).toBeNull();
      expect(screen.getByText(/^Support until /)).toBeInTheDocument();
      // The duration picker stays usable at 320px.
      expect(screen.getByLabelText('Your access')).toBeInTheDocument();
    });
  });

  it('shows empty state when no organizations', async () => {
    vi.mocked(NetworkService.listOrganizations).mockResolvedValue({
      data: [],
      pagination: { page: 1, page_size: 10, total_count: 0, total_pages: 0 },
    });

    renderOrganizations();

    await waitFor(() => {
      expect(screen.getByText(/no organizations/i)).toBeInTheDocument();
    });
  });
});

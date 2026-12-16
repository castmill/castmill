import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  render,
  screen,
  fireEvent,
  waitFor,
  within,
} from '@solidjs/testing-library';
import { HttpError } from '@castmill/ui-common';
import { I18nProvider } from '../../i18n';
import { OrganizationMembersView } from './organization-members-view';
import { OrganizationsService } from '../../services/organizations.service';
import { getUser } from '../../components/auth';
import { QuotasService } from '../../services/quotas.service';
import { createSignal } from 'solid-js';
import type { AddonRole } from '../../utils/addon-access';
import { setStore } from '../../store/store';
import { dropOrganization } from '../../utils/organization-membership';
import { startAuthSession } from '../../components/auth-session';

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => (resolve = res));
  return { promise, resolve };
};

// The permissions load asynchronously, so tests can change them after render.
const [permissions, setPermissions] = createSignal<{
  addonRoles?: AddonRole[];
}>({});

const toastSpies = {
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
};

const mockNavigate = vi.fn();

vi.mock('../../services/organizations.service', () => ({
  OrganizationsService: {
    fetchMembers: vi.fn(),
    removeMemberFromOrganization: vi.fn(),
    inviteUser: vi.fn(),
    getAll: vi.fn(),
    updateMemberRole: vi.fn(),
  },
}));

const supportService = vi.hoisted(() => ({
  get: vi.fn(),
  extend: vi.fn(),
  convert: vi.fn(),
  end: vi.fn(),
}));
vi.mock('../../services/support-access.service', () => ({
  SupportAccessService: supportService,
}));

vi.mock('../../services/quotas.service', () => ({
  QuotasService: {
    getQuotaUsage: vi.fn().mockResolvedValue({}),
  },
}));

vi.mock('../../hooks/usePermissions', () => ({
  usePermissions: () => ({
    canPerformAction: () => true,
  }),
}));

vi.mock('../../components/auth', () => ({
  getUser: vi.fn(),
  authFetch: vi.fn(),
}));

vi.mock('@solidjs/router', () => ({
  useNavigate: () => mockNavigate,
}));

// Create a mutable store mock that tests can modify
const mockStore = {
  organizations: {
    data: [
      {
        id: 'org-1',
        name: 'Test Organization',
        created_at: '2024-01-01T00:00:00Z',
        updated_at: '2024-01-01T00:00:00Z',
      },
    ],
    loaded: true,
    loading: false,
    selectedId: 'org-1',
    selectedName: 'Test Organization',
  },
  network: { isAdmin: false, role: undefined as string | undefined },
  get permissions() {
    return permissions();
  },
};

vi.mock('../../store/store', () => ({
  get store() {
    return mockStore;
  },
  setStore: vi.fn(),
}));

vi.mock('@castmill/ui-common', async () => {
  const actual = await vi.importActual('@castmill/ui-common');
  return {
    ...actual,
    useToast: () => toastSpies,
  };
});

describe('OrganizationMembersView - leave organization', () => {
  beforeEach(() => {
    // Reset mockStore to single organization
    mockStore.organizations.data = [
      {
        id: 'org-1',
        name: 'Test Organization',
        created_at: '2024-01-01T00:00:00Z',
        updated_at: '2024-01-01T00:00:00Z',
      },
    ];

    toastSpies.success.mockClear();
    toastSpies.error.mockClear();
    toastSpies.info.mockClear();
    mockNavigate.mockClear();
    vi.mocked(OrganizationsService.fetchMembers).mockClear();
    vi.mocked(OrganizationsService.getAll).mockClear();
    vi.mocked(
      OrganizationsService.removeMemberFromOrganization
    ).mockResolvedValue(undefined);
    vi.mocked(getUser).mockReturnValue({
      id: 'user-1',
      name: 'Alice',
      email: 'member@example.com',
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  const renderComponent = () =>
    render(() => (
      <I18nProvider>
        <OrganizationMembersView
          organizationId="org-1"
          organizationName="Test Organization"
          onRemove={vi.fn()}
        />
      </I18nProvider>
    ));

  it('allows a member to leave when another admin exists and user has multiple orgs', async () => {
    // Set up store with multiple organizations
    mockStore.organizations.data = [
      {
        id: 'org-1',
        name: 'Test Organization',
        created_at: '2024-01-01T00:00:00Z',
        updated_at: '2024-01-01T00:00:00Z',
      },
      {
        id: 'org-2',
        name: 'Other Org',
        created_at: '2024-01-01T00:00:00Z',
        updated_at: '2024-01-01T00:00:00Z',
      },
    ];

    vi.mocked(OrganizationsService.fetchMembers).mockResolvedValue({
      count: 2,
      data: [
        {
          user: { id: 'user-1', name: 'Alice', email: 'member@example.com' },
          user_id: 'user-1',
          role: 'member',
        },
        {
          user: { id: 'user-2', name: 'Bob', email: 'admin@example.com' },
          user_id: 'user-2',
          role: 'admin',
        },
      ],
    });

    // Mock getAll to return another organization after leaving
    vi.mocked(OrganizationsService.getAll).mockResolvedValue([
      {
        id: 'org-2',
        name: 'Other Org',
        created_at: '2024-01-01T00:00:00Z',
        updated_at: '2024-01-01T00:00:00Z',
      },
    ]);

    renderComponent();

    const leaveButton = await screen.findByRole('button', {
      name: /leave organization/i,
    });

    expect(leaveButton).not.toBeDisabled();

    // Should leave directly without showing warning (has other orgs)
    fireEvent.click(leaveButton);

    // Should call API immediately (no warning dialog)
    await waitFor(() => {
      expect(
        OrganizationsService.removeMemberFromOrganization
      ).toHaveBeenCalledWith('org-1', 'user-1');
    });

    await waitFor(() => {
      expect(toastSpies.success).toHaveBeenCalled();
    });

    // Should navigate to another organization
    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/org/org-2', {
        replace: true,
      });
    });
  });

  it('shows warning dialog when leaving the last organization', async () => {
    vi.mocked(OrganizationsService.fetchMembers).mockResolvedValue({
      count: 2,
      data: [
        {
          user: { id: 'user-1', name: 'Alice', email: 'member@example.com' },
          user_id: 'user-1',
          role: 'member',
        },
        {
          user: { id: 'user-2', name: 'Bob', email: 'admin@example.com' },
          user_id: 'user-2',
          role: 'admin',
        },
      ],
    });

    // Mock getAll to return no organizations after leaving
    vi.mocked(OrganizationsService.getAll).mockResolvedValue([]);

    renderComponent();

    const leaveButton = await screen.findByRole('button', {
      name: /leave organization/i,
    });

    // Click the leave button - should show warning dialog first
    fireEvent.click(leaveButton);

    // Should show warning dialog
    await waitFor(() => {
      expect(
        screen.getByText(/leave your last organization/i)
      ).toBeInTheDocument();
    });

    // Should NOT have called the API yet
    expect(
      OrganizationsService.removeMemberFromOrganization
    ).not.toHaveBeenCalled();

    // Click confirm in the dialog
    const confirmButton = screen.getByLabelText(/confirm/i);
    fireEvent.click(confirmButton);

    // Now it should call the API
    await waitFor(() => {
      expect(
        OrganizationsService.removeMemberFromOrganization
      ).toHaveBeenCalledWith('org-1', 'user-1');
    });

    // Should show info toast about no organizations
    await waitFor(() => {
      expect(toastSpies.info).toHaveBeenCalled();
    });

    // Should navigate to login
    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/login', { replace: true });
    });
  });

  it('does not restore an organization dropped while leaving', async () => {
    mockStore.organizations.data = [
      { id: 'org-1', name: 'Test Organization' },
      { id: 'org-2', name: 'Other Org' },
      { id: 'org-3', name: 'Support Org' },
    ] as any;
    vi.mocked(OrganizationsService.fetchMembers).mockResolvedValue({
      count: 2,
      data: [
        {
          user: { id: 'user-1', name: 'Alice', email: 'member@example.com' },
          user_id: 'user-1',
          role: 'member',
        },
        {
          user: { id: 'user-2', name: 'Bob', email: 'admin@example.com' },
          user_id: 'user-2',
          role: 'admin',
        },
      ],
    });
    const stale = deferred<any[]>();
    vi.mocked(OrganizationsService.getAll)
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce([{ id: 'org-2', name: 'Other Org' }] as any);

    renderComponent();
    fireEvent.click(
      await screen.findByRole('button', { name: /leave organization/i })
    );
    await waitFor(() =>
      expect(OrganizationsService.getAll).toHaveBeenCalledTimes(1)
    );

    // Access to org-3 ends before the list fetched earlier arrives.
    dropOrganization('org-3');
    stale.resolve([
      { id: 'org-2', name: 'Other Org' },
      { id: 'org-3', name: 'Support Org' },
    ]);

    await waitFor(() =>
      expect(mockNavigate).toHaveBeenCalledWith('/org/org-2', {
        replace: true,
      })
    );
    const applied = vi
      .mocked(setStore)
      .mock.calls.filter(
        ([key, value]: any[]) => key === 'organizations' && value?.data
      )
      .map(([, value]: any[]) => value.data.map((o: any) => o.id));
    // The list fetched before the drop was refetched, not applied.
    expect(OrganizationsService.getAll).toHaveBeenCalledTimes(2);
    expect(applied.at(-1)).toEqual(['org-2']);
  });

  it('ignores a leave that finishes after the user signed out', async () => {
    mockStore.organizations.data = [
      { id: 'org-1', name: 'Test Organization' },
      { id: 'org-2', name: 'Other Org' },
    ] as any;
    vi.mocked(OrganizationsService.fetchMembers).mockResolvedValue({
      count: 2,
      data: [
        {
          user: { id: 'user-1', name: 'Alice', email: 'member@example.com' },
          user_id: 'user-1',
          role: 'member',
        },
        {
          user: { id: 'user-2', name: 'Bob', email: 'admin@example.com' },
          user_id: 'user-2',
          role: 'admin',
        },
      ],
    });
    const organizations = deferred<any[]>();
    vi.mocked(OrganizationsService.getAll).mockReturnValueOnce(
      organizations.promise
    );

    renderComponent();
    fireEvent.click(
      await screen.findByRole('button', { name: /leave organization/i })
    );
    await waitFor(() =>
      expect(OrganizationsService.getAll).toHaveBeenCalledTimes(1)
    );

    // Signing out empties the store; the reload answers afterwards.
    startAuthSession();
    mockStore.organizations.data = [];
    organizations.resolve([{ id: 'org-2', name: 'Other Org' }]);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(toastSpies.info).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('allows an admin to leave when another admin exists', async () => {
    vi.mocked(OrganizationsService.fetchMembers).mockResolvedValue({
      count: 2,
      data: [
        {
          user: { id: 'user-1', name: 'Alice', email: 'admin1@example.com' },
          user_id: 'user-1',
          role: 'admin',
        },
        {
          user: { id: 'user-2', name: 'Bob', email: 'admin2@example.com' },
          user_id: 'user-2',
          role: 'admin',
        },
      ],
    });

    renderComponent();

    const leaveButton = await screen.findByRole('button', {
      name: /leave organization/i,
    });

    expect(leaveButton).not.toBeDisabled();
    expect(await screen.findByRole('combobox', { name: 'Role' })).toBeTruthy();
  });

  it('passes temporary access from the invite dialog to the service', async () => {
    vi.mocked(QuotasService.getQuotaUsage).mockResolvedValue({});
    vi.mocked(OrganizationsService.fetchMembers).mockResolvedValue({
      count: 0,
      data: [],
    });
    vi.mocked(OrganizationsService.inviteUser).mockResolvedValue({ id: 1 });
    renderComponent();

    fireEvent.click(
      (await screen.findAllByRole('button', { name: /invite member/i })).at(-1)!
    );
    fireEvent.input(screen.getByLabelText('Email'), {
      target: { value: 'support@example.com' },
    });
    fireEvent.change(screen.getByLabelText('Access duration'), {
      target: { value: '3600' },
    });
    fireEvent.click(screen.getByText('Add'));

    await waitFor(() =>
      expect(OrganizationsService.inviteUser).toHaveBeenCalledWith(
        'org-1',
        'support@example.com',
        'member',
        3600
      )
    );
  });

  it('does not count a temporary admin as a permanent replacement', async () => {
    vi.mocked(OrganizationsService.fetchMembers).mockResolvedValue({
      count: 2,
      data: [
        {
          user: { id: 'user-1', name: 'Alice' },
          user_id: 'user-1',
          role: 'admin',
        },
        {
          user: { id: 'support', name: 'Support' },
          user_id: 'support',
          role: 'admin',
          expires_at: new Date(Date.now() + 3600000).toISOString(),
        },
      ],
    });
    renderComponent();
    expect(
      await screen.findByRole('button', { name: /leave organization/i })
    ).toBeDisabled();
  });

  it('disables inviting when the organization has no room for more members', async () => {
    vi.mocked(QuotasService.getQuotaUsage).mockResolvedValue({
      users: { used: 1, total: 1 },
    });
    vi.mocked(OrganizationsService.fetchMembers).mockResolvedValue({
      count: 1,
      data: [
        {
          user: { id: 'user-1', name: 'Alice', email: 'admin@example.com' },
          user_id: 'user-1',
          role: 'admin',
        },
      ],
    });

    renderComponent();

    await waitFor(() => {
      const invite = screen
        .getAllByRole('button', { name: /invite member/i })
        .at(-1)!;
      expect(invite).toBeDisabled();
    });
  });

  it('disables the leave button when user is the last admin', async () => {
    vi.mocked(OrganizationsService.fetchMembers).mockResolvedValue({
      count: 2,
      data: [
        {
          user: { id: 'user-1', name: 'Alice', email: 'admin@example.com' },
          user_id: 'user-1',
          role: 'admin',
        },
        {
          user: { id: 'user-2', name: 'Bob', email: 'member@example.com' },
          user_id: 'user-2',
          role: 'member',
        },
      ],
    });

    renderComponent();

    const leaveButton = await screen.findByRole('button', {
      name: /leave organization/i,
    });

    await waitFor(() => {
      expect(leaveButton).toBeDisabled();
    });
    expect(
      await screen.findByText(/add another admin before leaving/i)
    ).toBeInTheDocument();
  });

  it('does not show leave button for non-members', async () => {
    vi.mocked(getUser).mockReturnValue({
      id: 'user-3',
      name: 'Charlie',
      email: 'other@example.com',
    });

    vi.mocked(OrganizationsService.fetchMembers).mockResolvedValue({
      count: 2,
      data: [
        {
          user: { id: 'user-1', name: 'Alice', email: 'admin@example.com' },
          user_id: 'user-1',
          role: 'admin',
        },
        {
          user: { id: 'user-2', name: 'Bob', email: 'member@example.com' },
          user_id: 'user-2',
          role: 'member',
        },
      ],
    });

    renderComponent();

    await waitFor(() => {
      expect(
        screen.queryByRole('button', { name: /leave organization/i })
      ).not.toBeInTheDocument();
    });
  });
});

describe('OrganizationMembersView - addon roles', () => {
  beforeEach(() => {
    setPermissions({});
    vi.mocked(getUser).mockReturnValue({
      id: 'user-1',
      name: 'Alice',
      email: 'alice@example.com',
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('labels addon roles once the permissions load', async () => {
    vi.mocked(OrganizationsService.fetchMembers).mockResolvedValue({
      count: 1,
      data: [
        {
          user: { id: 'user-1', name: 'Alice', email: 'alice@example.com' },
          user_id: 'user-1',
          role: 'reviewer',
        },
      ],
    });

    render(() => (
      <I18nProvider>
        <OrganizationMembersView
          organizationId="org-1"
          organizationName="Test Organization"
          onRemove={vi.fn()}
        />
      </I18nProvider>
    ));

    expect(await screen.findByText('reviewer')).toBeInTheDocument();

    setPermissions({ addonRoles: [{ id: 'reviewer', name: 'Reviewer' }] });

    expect(await screen.findByText('Reviewer')).toBeInTheDocument();
  });

  it('disables a member’s role while its change is saved', async () => {
    vi.mocked(OrganizationsService.fetchMembers).mockResolvedValue({
      count: 2,
      data: [
        {
          user: { id: 'user-1', name: 'Alice', email: 'alice@example.com' },
          user_id: 'user-1',
          role: 'admin',
        },
        {
          user: { id: 'user-2', name: 'Bob', email: 'bob@example.com' },
          user_id: 'user-2',
          role: 'member',
        },
      ],
    });
    let respond: () => void = () => {};
    vi.mocked(OrganizationsService.updateMemberRole).mockReturnValueOnce(
      new Promise<void>((resolve) => (respond = resolve)) as any
    );
    render(() => (
      <I18nProvider>
        <OrganizationMembersView
          organizationId="org-1"
          organizationName="Test Organization"
          onRemove={vi.fn()}
        />
      </I18nProvider>
    ));

    await waitFor(() =>
      expect(document.getElementById('member-role-user-2')).not.toBeNull()
    );
    const select = () =>
      document.getElementById('member-role-user-2') as HTMLSelectElement;
    fireEvent.change(select(), { target: { value: 'editor' } });
    await waitFor(() => expect(select()).toBeDisabled());
    // A second change cannot race the first one.
    fireEvent.change(select(), { target: { value: 'guest' } });
    expect(OrganizationsService.updateMemberRole).toHaveBeenCalledTimes(1);

    respond();
    await waitFor(() => expect(select()).not.toBeDisabled());
  });
});

describe('OrganizationMembersView - support access', () => {
  const expiresAt = '2030-01-15T10:00:00Z';
  const grant = {
    id: 'grant-1',
    organization_id: 'org-1',
    organization_name: 'Test Organization',
    network_id: 'net-1',
    user_id: 'support-1',
    user_name: 'Sam Support',
    user_email: 'sam@network.com',
    role: 'manager',
    origin: 'onboarding',
    status: 'active',
    starts_at: '2030-01-01T10:00:00Z',
    expires_at: expiresAt,
    ended_at: null,
    end_reason: null,
    granted_by_id: 'support-1',
    ended_by_id: null,
    message: null,
    inserted_at: '2030-01-01T10:00:00Z',
    updated_at: '2030-01-01T10:00:00Z',
  };
  const members = [
    {
      user: { id: 'user-1', name: 'Alice', email: 'alice@example.com' },
      user_id: 'user-1',
      role: 'admin',
    },
    {
      user: { id: 'support-1', name: 'Sam Support', email: 'sam@network.com' },
      user_id: 'support-1',
      role: 'manager',
      expires_at: expiresAt,
      support: true,
      support_grant_id: 'grant-1',
    },
  ];
  const overview = (
    permissions = { extend: true, end: true, convert: true }
  ) => ({
    active: [grant],
    history: [],
    limits: { default_days: 14, max_days: 30 },
    permissions,
  });

  beforeEach(() => {
    setPermissions({});
    mockStore.network = { isAdmin: false, role: undefined };
    vi.mocked(getUser).mockReturnValue({
      id: 'user-1',
      name: 'Alice',
      email: 'alice@example.com',
    });
    vi.mocked(OrganizationsService.fetchMembers).mockResolvedValue({
      count: 2,
      data: members,
    });
    supportService.get.mockResolvedValue(overview());
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  const renderView = () =>
    render(() => (
      <I18nProvider>
        <OrganizationMembersView
          organizationId="org-1"
          organizationName="Test Organization"
          onRemove={vi.fn()}
        />
      </I18nProvider>
    ));

  const findModal = async () => {
    const overlays = await screen.findAllByTestId('modal-overlay');
    const modal = overlays[overlays.length - 1];
    await waitFor(() => expect(modal.className).toMatch(/active/));
    return modal;
  };

  it('marks support members and offers extend, make permanent and end', async () => {
    renderView();

    expect(await screen.findByText(/^Support until /)).toBeInTheDocument();
    // The support member's role is fixed by the grant.
    expect(document.getElementById('member-role-support-1')).toBeNull();
    expect(
      await screen.findByRole('button', { name: 'Extend' })
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Make permanent' })
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'End access' })
    ).toBeInTheDocument();
    // Removing a support member happens through "End access".
    expect(screen.getAllByRole('button', { name: 'Remove' })).toHaveLength(1);
  });

  it('extends support access by the chosen days', async () => {
    supportService.extend.mockResolvedValue(grant);
    renderView();

    fireEvent.click(await screen.findByRole('button', { name: 'Extend' }));
    const modal = await findModal();
    const days = within(modal).getByLabelText('Extend by') as HTMLSelectElement;
    // Up to the network's maximum.
    expect(Array.from(days.options).map((o) => o.value)).toEqual([
      '1',
      '3',
      '7',
      '14',
      '30',
    ]);
    expect(days.value).toBe('14');
    fireEvent.change(days, { target: { value: '7' } });
    fireEvent.click(within(modal).getByRole('button', { name: 'Extend' }));

    await waitFor(() =>
      expect(supportService.extend).toHaveBeenCalledWith('org-1', 'grant-1', 7)
    );
    await waitFor(() =>
      expect(toastSpies.success).toHaveBeenCalledWith(
        'Support access of Sam Support extended'
      )
    );
    // The members and grants reload after the change.
    await waitFor(() => expect(supportService.get).toHaveBeenCalledTimes(2));
  });

  it('makes a support member permanent with the chosen role', async () => {
    supportService.convert.mockResolvedValue(grant);
    renderView();

    fireEvent.click(
      await screen.findByRole('button', { name: 'Make permanent' })
    );
    const modal = await findModal();
    fireEvent.change(within(modal).getByLabelText('Role'), {
      target: { value: 'admin' },
    });
    fireEvent.click(
      within(modal).getByRole('button', { name: 'Make permanent' })
    );

    await waitFor(() =>
      expect(supportService.convert).toHaveBeenCalledWith(
        'org-1',
        'grant-1',
        'admin'
      )
    );
  });

  it('keeps a dialog opened since when an earlier change finishes', async () => {
    let finishExtend: (value: unknown) => void = () => {};
    supportService.extend.mockReturnValueOnce(
      new Promise((resolve) => {
        finishExtend = resolve;
      })
    );
    renderView();

    fireEvent.click(await screen.findByRole('button', { name: 'Extend' }));
    let modal = await findModal();
    fireEvent.click(within(modal).getByRole('button', { name: 'Extend' }));
    await waitFor(() => expect(supportService.extend).toHaveBeenCalled());
    // Dismiss while it saves, and start making the member permanent.
    fireEvent.click(within(modal).getByRole('button', { name: 'Cancel' }));
    fireEvent.click(
      await screen.findByRole('button', { name: 'Make permanent' })
    );
    modal = await findModal();
    fireEvent.change(within(modal).getByLabelText('Role'), {
      target: { value: 'admin' },
    });

    finishExtend(grant);
    await waitFor(() =>
      expect(toastSpies.success).toHaveBeenCalledWith(
        'Support access of Sam Support extended'
      )
    );
    const role = screen.getByLabelText('Role') as HTMLSelectElement;
    expect(role).toBeInTheDocument();
    expect(role.value).toBe('admin');
  });

  it('ends support access after confirming and explains failures', async () => {
    supportService.end.mockRejectedValue(new HttpError('not_active', 409));
    renderView();

    fireEvent.click(await screen.findByRole('button', { name: 'End access' }));
    const modal = await findModal();
    fireEvent.click(within(modal).getByRole('button', { name: 'End access' }));

    await waitFor(() =>
      expect(supportService.end).toHaveBeenCalledWith('org-1', 'grant-1')
    );
    await waitFor(() =>
      expect(toastSpies.error).toHaveBeenCalledWith(
        'This support access has already ended.'
      )
    );
  });

  it('hides the support actions the user may not use', async () => {
    supportService.get.mockResolvedValue(
      overview({ extend: false, end: true, convert: false })
    );
    renderView();

    expect(
      await screen.findByRole('button', { name: 'End access' })
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Extend' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Make permanent' })).toBeNull();
  });

  it('lets the support person leave their last organization without the account warning', async () => {
    mockStore.network = { isAdmin: false, role: 'manager' };
    vi.mocked(getUser).mockReturnValue({
      id: 'support-1',
      name: 'Sam Support',
      email: 'sam@network.com',
    });
    vi.mocked(OrganizationsService.getAll).mockResolvedValue([]);
    vi.mocked(
      OrganizationsService.removeMemberFromOrganization
    ).mockResolvedValue(undefined);
    renderView();

    fireEvent.click(
      await screen.findByRole('button', { name: /leave organization/i })
    );

    await waitFor(() =>
      expect(
        OrganizationsService.removeMemberFromOrganization
      ).toHaveBeenCalledWith('org-1', 'support-1')
    );
    expect(screen.queryByText(/leave your last organization/i)).toBeNull();
    // The support person ends their own access with Leave, not End access.
    expect(screen.queryByRole('button', { name: 'End access' })).toBeNull();
    await waitFor(() =>
      expect(mockNavigate).toHaveBeenCalledWith('/network/organizations', {
        replace: true,
      })
    );
  });

  describe('when the selected organization changes while a confirmation is open', () => {
    // A membership notification or reconnect refresh selects another
    // organization, which the page passes down as new props.
    const renderSwitchable = () => {
      const [organization, setOrganization] = createSignal({
        id: 'org-1',
        name: 'Test Organization',
      });
      render(() => (
        <I18nProvider>
          <OrganizationMembersView
            organizationId={organization().id}
            organizationName={organization().name}
            onRemove={vi.fn()}
          />
        </I18nProvider>
      ));
      return () => setOrganization({ id: 'org-2', name: 'Other Org' });
    };

    beforeEach(() => {
      mockStore.organizations.data = [
        { id: 'org-1', name: 'Test Organization' },
        { id: 'org-2', name: 'Other Org' },
      ] as any;
      vi.mocked(
        OrganizationsService.removeMemberFromOrganization
      ).mockResolvedValue(undefined);
    });

    afterEach(() => {
      mockStore.organizations.data = [
        { id: 'org-1', name: 'Test Organization' },
      ] as any;
    });

    it('removes the member from the organization it was opened for', async () => {
      mockStore.network = { isAdmin: false, role: undefined };
      const switchOrganization = renderSwitchable();

      fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
      const modal = await findModal();
      switchOrganization();
      fireEvent.click(within(modal).getByLabelText(/confirm/i));

      await waitFor(() =>
        expect(
          OrganizationsService.removeMemberFromOrganization
        ).toHaveBeenCalledWith('org-1', 'user-1')
      );
      expect(
        OrganizationsService.removeMemberFromOrganization
      ).toHaveBeenCalledTimes(1);
    });

    it('ends the grant in the organization it was opened for', async () => {
      supportService.end.mockResolvedValue({});
      const switchOrganization = renderSwitchable();

      fireEvent.click(
        await screen.findByRole('button', { name: 'End access' })
      );
      const modal = await findModal();
      switchOrganization();
      fireEvent.click(
        within(modal).getByRole('button', { name: 'End access' })
      );

      await waitFor(() =>
        expect(supportService.end).toHaveBeenCalledWith('org-1', 'grant-1')
      );
    });

    it('extends the grant in the organization it was opened for', async () => {
      supportService.extend.mockResolvedValue(grant);
      const switchOrganization = renderSwitchable();

      fireEvent.click(await screen.findByRole('button', { name: 'Extend' }));
      const modal = await findModal();
      // The new organization's grants are not loaded yet.
      supportService.get.mockReturnValue(new Promise(() => {}));
      switchOrganization();
      // Still the limits of the organization it was opened for.
      const days = within(modal).getByLabelText(
        'Extend by'
      ) as HTMLSelectElement;
      expect(days.value).toBe('14');
      fireEvent.click(within(modal).getByRole('button', { name: 'Extend' }));

      await waitFor(() =>
        expect(supportService.extend).toHaveBeenCalledWith(
          'org-1',
          'grant-1',
          14
        )
      );
      expect(supportService.extend).toHaveBeenCalledTimes(1);
    });

    it('makes the member permanent in the organization it was opened for', async () => {
      supportService.convert.mockResolvedValue(grant);
      const switchOrganization = renderSwitchable();

      fireEvent.click(
        await screen.findByRole('button', { name: 'Make permanent' })
      );
      const modal = await findModal();
      switchOrganization();
      fireEvent.click(
        within(modal).getByRole('button', { name: 'Make permanent' })
      );

      await waitFor(() =>
        expect(supportService.convert).toHaveBeenCalledWith(
          'org-1',
          'grant-1',
          'member'
        )
      );
      expect(supportService.convert).toHaveBeenCalledTimes(1);
    });

    it('invites to the organization the dialog was opened for', async () => {
      vi.mocked(OrganizationsService.inviteUser).mockResolvedValue({ id: 1 });
      const switchOrganization = renderSwitchable();

      fireEvent.click(
        (await screen.findAllByRole('button', { name: /invite member/i })).at(
          -1
        )!
      );
      await findModal();
      switchOrganization();
      mockStore.organizations.selectedId = 'org-2';
      try {
        fireEvent.input(screen.getByLabelText('Email'), {
          target: { value: 'new@example.com' },
        });
        fireEvent.click(screen.getByText('Add'));

        await waitFor(() =>
          expect(OrganizationsService.inviteUser).toHaveBeenCalledWith(
            'org-1',
            'new@example.com',
            'member',
            null
          )
        );
      } finally {
        mockStore.organizations.selectedId = 'org-1';
      }
    });

    it('leaves the organization the warning was opened for', async () => {
      mockStore.organizations.data = [
        { id: 'org-1', name: 'Test Organization' },
      ] as any;
      vi.mocked(OrganizationsService.getAll).mockResolvedValue([]);
      vi.mocked(OrganizationsService.fetchMembers).mockResolvedValue({
        count: 2,
        data: [
          members[0],
          {
            user: { id: 'user-2', name: 'Bob', email: 'bob@example.com' },
            user_id: 'user-2',
            role: 'admin',
          },
        ],
      });
      const switchOrganization = renderSwitchable();

      // Bob, a permanent admin, lets Alice leave.
      await screen.findByText('Bob');
      fireEvent.click(
        screen.getByRole('button', { name: /leave organization/i })
      );
      const modal = await findModal();
      expect(modal).toHaveTextContent(/leave your last organization/i);
      switchOrganization();
      fireEvent.click(within(modal).getByLabelText(/confirm/i));

      await waitFor(() =>
        expect(
          OrganizationsService.removeMemberFromOrganization
        ).toHaveBeenCalledWith('org-1', 'user-1')
      );
      await waitFor(() =>
        expect(toastSpies.success).toHaveBeenCalledWith(
          expect.stringContaining('Test Organization')
        )
      );
    });
  });

  it('shows the current organization’s quota and grants when an earlier organization answers late', async () => {
    const grant2 = {
      ...grant,
      id: 'grant-2',
      organization_id: 'org-2',
      user_id: 'support-2',
    };
    const members2 = [
      members[0],
      {
        ...members[1],
        user: { id: 'support-2', name: 'Pat Support', email: 'pat@n.com' },
        user_id: 'support-2',
        support_grant_id: 'grant-2',
      },
    ];
    const late = {
      support: deferred<any>(),
      quota: deferred<any>(),
      members: deferred<any>(),
    };
    supportService.get.mockImplementation((orgId: string) =>
      orgId === 'org-1'
        ? late.support.promise
        : Promise.resolve({ ...overview(), active: [grant2] })
    );
    vi.mocked(QuotasService.getQuotaUsage).mockImplementation((orgId: string) =>
      orgId === 'org-1'
        ? late.quota.promise
        : Promise.resolve({ users: { used: 2, total: 2 } } as any)
    );
    vi.mocked(OrganizationsService.fetchMembers).mockImplementation(
      (orgId: string) =>
        orgId === 'org-1'
          ? late.members.promise
          : Promise.resolve({ count: 2, data: members2 })
    );

    const [organizationId, setOrganizationId] = createSignal('org-1');
    render(() => (
      <I18nProvider>
        <OrganizationMembersView
          organizationId={organizationId()}
          organizationName="Org"
          onRemove={vi.fn()}
        />
      </I18nProvider>
    ));
    await waitFor(() =>
      expect(supportService.get).toHaveBeenCalledWith('org-1')
    );
    setOrganizationId('org-2');

    expect(await screen.findByText('Pat Support')).toBeInTheDocument();
    expect(
      await screen.findByRole('button', { name: 'Extend' })
    ).toBeInTheDocument();

    // org-1 answers after org-2.
    late.support.resolve(overview());
    late.quota.resolve({ users: { used: 0, total: 5 } });
    late.members.resolve({ count: 2, data: members });
    await late.members.promise;
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(screen.getByRole('button', { name: 'Extend' })).toBeInTheDocument();
    const invite = screen
      .getAllByRole('button', { name: /invite member/i })
      .at(-1)!;
    expect(invite).toBeDisabled();
    vi.mocked(QuotasService.getQuotaUsage).mockResolvedValue({} as any);
  });

  it('shows the support badge on phone cards', async () => {
    const OriginalResizeObserver = globalThis.ResizeObserver;
    const originalRect = Element.prototype.getBoundingClientRect;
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

    try {
      const { container } = renderView();
      expect(await screen.findByText(/^Support until /)).toBeInTheDocument();
      expect(container.querySelector('table')).toBeNull();
    } finally {
      Element.prototype.getBoundingClientRect = originalRect;
      globalThis.ResizeObserver = OriginalResizeObserver;
    }
  });
});

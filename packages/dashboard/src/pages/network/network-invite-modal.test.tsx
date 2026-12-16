import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@solidjs/testing-library';
import { createSignal, Show } from 'solid-js';
import { I18nProvider } from '../../i18n';
import { NetworkInviteModal } from './network-invite-modal';
import { NetworkService } from '../../services/network.service';

const toastSpies = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));

vi.mock('@castmill/ui-common', async () => ({
  ...(await vi.importActual('@castmill/ui-common')),
  useToast: () => toastSpies,
}));

vi.mock('../../services/network.service', () => ({
  NetworkService: {
    listOrganizations: vi.fn(),
    listRoles: vi.fn(),
    inviteUserToOrganization: vi.fn(),
  },
}));

const organization = {
  id: 'org-1',
  name: 'Acme',
  inserted_at: '2024-01-01T00:00:00Z',
  updated_at: '2024-01-01T00:00:00Z',
};

const renderModal = (
  props: Partial<Parameters<typeof NetworkInviteModal>[0]> = {}
) => {
  const onClose = vi.fn();
  const onInvited = vi.fn();
  render(() => (
    <I18nProvider>
      <NetworkInviteModal onClose={onClose} onInvited={onInvited} {...props} />
    </I18nProvider>
  ));
  return { onClose, onInvited };
};

const modal = async () => {
  const overlay = await screen.findByTestId('modal-overlay');
  await waitFor(() => expect(overlay.className).toMatch(/active/));
  return within(overlay);
};

describe('NetworkInviteModal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(NetworkService.listOrganizations).mockResolvedValue({
      data: [organization],
      pagination: { page: 1, page_size: 10, total_count: 1, total_pages: 1 },
    });
    vi.mocked(NetworkService.listRoles).mockResolvedValue({
      core_roles: ['admin'],
      addon_roles: [],
    });
  });

  it('offers addon roles from the network without organization permissions', async () => {
    vi.mocked(NetworkService.listRoles).mockResolvedValue({
      core_roles: ['admin'],
      addon_roles: [{ id: 'reviewer', name: 'Reviewer', name_key: null }],
    });
    vi.mocked(NetworkService.inviteUserToOrganization).mockResolvedValue({
      success: true,
      message: 'ok',
    });
    const { onInvited } = renderModal({ organization });
    const view = await modal();
    await waitFor(() => expect(NetworkService.listRoles).toHaveBeenCalled());

    fireEvent.input(view.getByLabelText('Email Address'), {
      target: { value: 'owner@customer.com' },
    });
    await view.findByRole('option', { name: 'Reviewer' });
    fireEvent.change(view.getByLabelText('Role'), {
      target: { value: 'reviewer' },
    });
    fireEvent.click(view.getByRole('button', { name: 'Send Invitation' }));

    await waitFor(() => expect(onInvited).toHaveBeenCalled());
    expect(NetworkService.inviteUserToOrganization).toHaveBeenCalledWith(
      'org-1',
      'owner@customer.com',
      'reviewer'
    );
  });

  it('still offers the core roles when the roles cannot be loaded', async () => {
    vi.mocked(NetworkService.listRoles).mockRejectedValue(new Error('down'));
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    renderModal({ organization });
    const view = await modal();
    await waitFor(() => expect(NetworkService.listRoles).toHaveBeenCalled());

    expect(view.getByRole('option', { name: 'Manager' })).toBeInTheDocument();
    expect(view.queryByRole('option', { name: 'Reviewer' })).toBeNull();
    consoleError.mockRestore();
  });

  it('lets network admins pick the organization', async () => {
    renderModal();
    const view = await modal();

    expect(view.getByText('Organization')).toBeInTheDocument();
    // Nothing to send before an organization and email are chosen.
    expect(
      view.getByRole('button', { name: 'Send Invitation' })
    ).toBeDisabled();
  });

  it('rejects an invalid email address', async () => {
    renderModal({ organization });
    const view = await modal();

    fireEvent.input(view.getByLabelText('Email Address'), {
      target: { value: 'not-an-email' },
    });
    fireEvent.click(view.getByRole('button', { name: 'Send Invitation' }));

    expect(
      await view.findByText('Please enter a valid email address')
    ).toBeInTheDocument();
    expect(NetworkService.inviteUserToOrganization).not.toHaveBeenCalled();
  });

  it('shows the server error and stays open', async () => {
    vi.mocked(NetworkService.inviteUserToOrganization).mockRejectedValue(
      new Error('You can only invite to organizations you onboard')
    );
    const { onClose, onInvited } = renderModal({ organization });
    const view = await modal();

    fireEvent.input(view.getByLabelText('Email Address'), {
      target: { value: 'owner@customer.com' },
    });
    fireEvent.click(view.getByRole('button', { name: 'Send Invitation' }));

    expect(
      await view.findByText('You can only invite to organizations you onboard')
    ).toBeInTheDocument();
    expect(toastSpies.error).toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(onInvited).not.toHaveBeenCalled();
  });

  it('invites as admin by default and reports success', async () => {
    vi.mocked(NetworkService.inviteUserToOrganization).mockResolvedValue({
      success: true,
      message: 'ok',
    });
    const { onClose, onInvited } = renderModal({ organization });
    const view = await modal();

    fireEvent.input(view.getByLabelText('Email Address'), {
      target: { value: 'owner@customer.com' },
    });
    fireEvent.click(view.getByRole('button', { name: 'Send Invitation' }));

    await waitFor(() => expect(onInvited).toHaveBeenCalled());
    expect(NetworkService.inviteUserToOrganization).toHaveBeenCalledWith(
      'org-1',
      'owner@customer.com',
      'admin'
    );
    expect(onClose).toHaveBeenCalled();
  });

  it('closes with Cancel', async () => {
    const { onClose } = renderModal({ organization });
    const view = await modal();
    fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('leaves the modal opened since alone when an earlier invite finishes', async () => {
    let finishFirst: (value: {
      success: boolean;
      message: string;
    }) => void = () => {};
    vi.mocked(NetworkService.inviteUserToOrganization).mockReturnValueOnce(
      new Promise((resolve) => {
        finishFirst = resolve;
      })
    );
    const [org, setOrg] = createSignal<typeof organization | null>(
      organization
    );
    const onClose = vi.fn(() => setOrg(null));
    render(() => (
      <I18nProvider>
        <Show when={org()}>
          {(current) => (
            <NetworkInviteModal organization={current()} onClose={onClose} />
          )}
        </Show>
      </I18nProvider>
    ));

    let view = await modal();
    fireEvent.input(view.getByLabelText('Email Address'), {
      target: { value: 'owner@customer.com' },
    });
    fireEvent.click(view.getByRole('button', { name: 'Send Invitation' }));
    await waitFor(() =>
      expect(NetworkService.inviteUserToOrganization).toHaveBeenCalled()
    );

    // Dismiss while it sends, then invite to another organization.
    setOrg(null);
    setOrg({ ...organization, id: 'org-2', name: 'Beta' });
    view = await modal();
    fireEvent.input(view.getByLabelText('Email Address'), {
      target: { value: 'second@customer.com' },
    });

    finishFirst({ success: true, message: 'ok' });
    await waitFor(() => expect(toastSpies.success).toHaveBeenCalled());
    expect(onClose).not.toHaveBeenCalled();
    expect(
      (screen.getByLabelText('Email Address') as HTMLInputElement).value
    ).toBe('second@customer.com');
  });
});

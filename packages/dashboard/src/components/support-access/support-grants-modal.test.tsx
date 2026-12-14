import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@solidjs/testing-library';
import { HttpError } from '@castmill/ui-common';
import { I18nProvider } from '../../i18n';
import { SupportGrantsModal } from './support-grants-modal';

const toastSpies = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));
const service = vi.hoisted(() => ({
  get: vi.fn(),
  extend: vi.fn(),
  end: vi.fn(),
}));

vi.mock('@castmill/ui-common', async () => ({
  ...(await vi.importActual('@castmill/ui-common')),
  useToast: () => toastSpies,
}));
vi.mock('../../services/support-access.service', () => ({
  SupportAccessService: service,
}));

const grant = {
  id: 'grant-1',
  organization_id: 'org-1',
  user_name: 'Sam Support',
  user_email: 'sam@example.com',
  expires_at: '2030-01-15T10:00:00Z',
};

const overview = (permissions: { extend: boolean; end: boolean }) => ({
  active: [grant],
  history: [],
  limits: { default_days: 14, max_days: 30 },
  permissions: { ...permissions, convert: false },
});

const renderModal = (onClose = vi.fn(), onChange = vi.fn()) => {
  render(() => (
    <I18nProvider>
      <SupportGrantsModal
        organization={{ id: 'org-1', name: 'Acme' }}
        onClose={onClose}
        onChange={onChange}
      />
    </I18nProvider>
  ));
  return { onClose, onChange };
};

describe('SupportGrantsModal', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('lists active grants and extends one', async () => {
    service.get.mockResolvedValue(overview({ extend: true, end: true }));
    service.extend.mockResolvedValue(grant);
    const { onChange } = renderModal();

    expect(await screen.findAllByText('sam@example.com')).not.toHaveLength(0);
    fireEvent.click(screen.getAllByLabelText('Extend')[0]);
    // The extend form replaces the list
    fireEvent.click(await screen.findByRole('button', { name: 'Extend' }));

    await waitFor(() =>
      expect(service.extend).toHaveBeenCalledWith('org-1', 'grant-1', 14)
    );
    await waitFor(() =>
      expect(toastSpies.success).toHaveBeenCalledWith(
        'Support access of Sam Support extended'
      )
    );
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(service.get).toHaveBeenCalledTimes(2);
  });

  it('ends a grant after a confirm', async () => {
    service.get.mockResolvedValue(overview({ extend: false, end: true }));
    service.end.mockResolvedValue(grant);
    renderModal();

    await screen.findAllByText('sam@example.com');
    expect(screen.queryByLabelText('Extend')).toBeNull();
    fireEvent.click(screen.getAllByLabelText('End access')[0]);
    // The confirm dialog opens above the modal
    await waitFor(() =>
      expect(screen.getAllByTestId('modal-overlay')).toHaveLength(2)
    );
    const overlays = screen.getAllByTestId('modal-overlay');
    const dialog = overlays[overlays.length - 1];
    await waitFor(() => expect(dialog.className).toMatch(/active/));
    fireEvent.click(within(dialog).getByRole('button', { name: 'End access' }));

    await waitFor(() =>
      expect(service.end).toHaveBeenCalledWith('org-1', 'grant-1')
    );
  });

  it('shows an empty state and errors', async () => {
    service.get.mockResolvedValue({
      ...overview({ extend: true, end: true }),
      active: [],
    });
    renderModal();
    expect(
      await screen.findByText('No one has support access to this organization.')
    ).toBeInTheDocument();
  });

  it('closes when the grants cannot be loaded', async () => {
    service.get.mockRejectedValue(new HttpError('forbidden', 403));
    const { onClose } = renderModal();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(toastSpies.error).toHaveBeenCalledWith(
      "You don't have permission to change this support access."
    );
  });
});

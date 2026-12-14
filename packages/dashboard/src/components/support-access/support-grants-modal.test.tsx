import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@solidjs/testing-library';
import { createSignal, Show } from 'solid-js';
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

  it('ignores a late failure from a modal closed since', async () => {
    let failFirst: (error: unknown) => void = () => {};
    service.get
      .mockReturnValueOnce(
        new Promise((_, reject) => {
          failFirst = reject;
        })
      )
      .mockResolvedValue(overview({ extend: true, end: true }));
    const [org, setOrg] = createSignal<{ id: string; name: string } | null>({
      id: 'org-1',
      name: 'Acme',
    });
    const onClose = vi.fn(() => setOrg(null));
    render(() => (
      <I18nProvider>
        <Show when={org()}>
          {(current) => (
            <SupportGrantsModal organization={current()} onClose={onClose} />
          )}
        </Show>
      </I18nProvider>
    ));

    // Dismiss the first modal while it loads, then open another one.
    setOrg(null);
    setOrg({ id: 'org-2', name: 'Beta' });
    expect(await screen.findAllByText('sam@example.com')).not.toHaveLength(0);
    failFirst(new HttpError('forbidden', 403));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(onClose).not.toHaveBeenCalled();
    expect(toastSpies.error).not.toHaveBeenCalled();
    expect(screen.getByText('Support access to Beta')).toBeInTheDocument();
  });

  it('keeps another grant open when an earlier extend finishes', async () => {
    const other = { ...grant, id: 'grant-2', user_name: 'Kim Support' };
    service.get.mockResolvedValue({
      ...overview({ extend: true, end: true }),
      active: [grant, other],
    });
    let finishFirst: (value: unknown) => void = () => {};
    service.extend.mockReturnValueOnce(
      new Promise((resolve) => {
        finishFirst = resolve;
      })
    );
    renderModal();

    await screen.findAllByText('Kim Support');
    fireEvent.click(screen.getAllByLabelText('Extend')[0]);
    fireEvent.click(await screen.findByRole('button', { name: 'Extend' }));
    await waitFor(() => expect(service.extend).toHaveBeenCalled());
    // Cancel while it saves, and open the form for another grant.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    const extendActions = await screen.findAllByLabelText('Extend');
    fireEvent.click(extendActions[extendActions.length - 1]);
    await screen.findByLabelText('Extend by');

    finishFirst(grant);
    await waitFor(() => expect(toastSpies.success).toHaveBeenCalled());
    expect(screen.getByLabelText('Extend by')).toBeInTheDocument();
  });

  it('does not reload or close a modal opened since when an extend finishes', async () => {
    service.get
      .mockResolvedValueOnce(overview({ extend: true, end: true }))
      .mockResolvedValueOnce(overview({ extend: true, end: true }))
      .mockRejectedValue(new HttpError('forbidden', 403));
    let finishExtend: (value: unknown) => void = () => {};
    service.extend.mockReturnValueOnce(
      new Promise((resolve) => {
        finishExtend = resolve;
      })
    );
    const [org, setOrg] = createSignal<{ id: string; name: string } | null>({
      id: 'org-1',
      name: 'Acme',
    });
    const onClose = vi.fn(() => setOrg(null));
    render(() => (
      <I18nProvider>
        <Show when={org()}>
          {(current) => (
            <SupportGrantsModal organization={current()} onClose={onClose} />
          )}
        </Show>
      </I18nProvider>
    ));

    expect(await screen.findAllByText('sam@example.com')).not.toHaveLength(0);
    fireEvent.click(screen.getAllByLabelText('Extend')[0]);
    fireEvent.click(await screen.findByRole('button', { name: 'Extend' }));
    await waitFor(() => expect(service.extend).toHaveBeenCalled());
    // Dismiss the modal while the extend saves, then open another one.
    setOrg(null);
    setOrg({ id: 'org-2', name: 'Beta' });
    expect(await screen.findAllByText('sam@example.com')).not.toHaveLength(0);

    finishExtend(grant);
    await waitFor(() => expect(toastSpies.success).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(service.get.mock.calls.map(([id]) => id)).toEqual([
      'org-1',
      'org-2',
    ]);
    expect(onClose).not.toHaveBeenCalled();
    expect(toastSpies.error).not.toHaveBeenCalled();
    expect(screen.getByText('Support access to Beta')).toBeInTheDocument();
  });
});

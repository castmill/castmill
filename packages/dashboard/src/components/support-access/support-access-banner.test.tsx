import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@solidjs/testing-library';
import { batch } from 'solid-js';
import { I18nProvider } from '../../i18n';
import { SupportAccessBanner } from './support-access-banner';

const toastSpies = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));
const params = vi.hoisted(() => ({ orgId: 'org-1' as string | undefined }));
const end = vi.hoisted(() => vi.fn());
const dropOrganization = vi.hoisted(() => vi.fn());

vi.mock('@castmill/ui-common', async () => ({
  ...(await vi.importActual('@castmill/ui-common')),
  useToast: () => toastSpies,
}));
vi.mock('@solidjs/router', () => ({ useParams: () => params }));
vi.mock('../../services/support-access.service', () => ({
  SupportAccessService: { end },
}));
vi.mock('../../utils/organization-membership', () => ({ dropOrganization }));

const storeRef = vi.hoisted(() => ({ set: (..._args: any[]) => {} }));
vi.mock('../../store/store', async () => {
  const { createStore } = await import('solid-js/store');
  const [store, setStore] = createStore<any>({
    organizations: { selectedId: 'org-1', selectedName: 'Acme' },
    permissions: { loaded: true, supportAccess: null },
  });
  storeRef.set = setStore as any;
  return { store, setStore };
});
const setStore = (...args: any[]) => storeRef.set(...args);

const access = {
  grant_id: 'grant-1',
  expires_at: '2030-01-15T10:00:00Z',
  origin: 'onboarding',
};

const renderBanner = () =>
  render(() => (
    <I18nProvider>
      <SupportAccessBanner />
    </I18nProvider>
  ));

describe('SupportAccessBanner', () => {
  beforeEach(() => {
    params.orgId = 'org-1';
    setStore('permissions', { loaded: true, supportAccess: access });
    setStore('organizations', {
      loaded: true,
      data: [
        { id: 'org-1', name: 'Acme' },
        { id: 'org-2', name: 'Beta' },
      ],
      selectedId: 'org-1',
      selectedName: 'Acme',
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('shows until when the user has support access', () => {
    renderBanner();
    expect(screen.getByTestId('support-access-banner')).toHaveTextContent(
      /You have support access to Acme until Jan 15, 2030/
    );
  });

  it('is hidden without support access or outside organization pages', () => {
    setStore('permissions', { supportAccess: null });
    const { unmount } = renderBanner();
    expect(screen.queryByTestId('support-access-banner')).toBeNull();
    unmount();

    setStore('permissions', { supportAccess: access });
    params.orgId = undefined;
    renderBanner();
    expect(screen.queryByTestId('support-access-banner')).toBeNull();
  });

  it('ends the access after confirming and leaves the organization', async () => {
    end.mockResolvedValue({});
    renderBanner();

    fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
    const overlays = await screen.findAllByTestId('modal-overlay');
    await waitFor(() => expect(overlays[0].className).toMatch(/active/));
    const confirm = Array.from(overlays[0].querySelectorAll('button')).find(
      (button) => button.textContent === 'Leave'
    )!;
    fireEvent.click(confirm);

    await waitFor(() => expect(end).toHaveBeenCalledWith('org-1', 'grant-1'));
    await waitFor(() => expect(dropOrganization).toHaveBeenCalledWith('org-1'));
    expect(toastSpies.success).toHaveBeenCalled();
  });

  it('explains why leaving failed', async () => {
    const { HttpError } = await import('@castmill/ui-common');
    end.mockRejectedValue(new HttpError('forbidden', 403));
    renderBanner();

    fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
    const overlays = await screen.findAllByTestId('modal-overlay');
    await waitFor(() => expect(overlays[0].className).toMatch(/active/));
    fireEvent.click(
      Array.from(overlays[0].querySelectorAll('button')).find(
        (button) => button.textContent === 'Leave'
      )!
    );

    await waitFor(() =>
      expect(toastSpies.error).toHaveBeenCalledWith(
        "You don't have permission to change this support access."
      )
    );
    expect(dropOrganization).not.toHaveBeenCalled();
  });

  describe('when a membership change selects another organization', () => {
    const openConfirmation = async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
      const overlays = await screen.findAllByTestId('modal-overlay');
      await waitFor(() => expect(overlays[0].className).toMatch(/active/));
      return overlays[0];
    };
    // A membership notification or reconnect refresh switches to Beta,
    // where the user also has support access.
    const selectBeta = (data?: { id: string; name: string }[]) =>
      batch(() => {
        params.orgId = 'org-2';
        setStore('permissions', {
          supportAccess: { ...access, grant_id: 'grant-2' },
        });
        setStore('organizations', {
          ...(data ? { data } : {}),
          selectedId: 'org-2',
          selectedName: 'Beta',
        });
      });

    it('keeps naming and leaving the organization it was opened for', async () => {
      end.mockResolvedValue({});
      renderBanner();
      const dialog = await openConfirmation();

      selectBeta();

      expect(dialog).toHaveTextContent(/Acme/);
      expect(dialog).not.toHaveTextContent(/Beta/);
      fireEvent.click(
        Array.from(dialog.querySelectorAll('button')).find(
          (button) => button.textContent === 'Leave'
        )!
      );

      await waitFor(() => expect(end).toHaveBeenCalledWith('org-1', 'grant-1'));
      await waitFor(() =>
        expect(dropOrganization).toHaveBeenCalledWith('org-1')
      );
      expect(toastSpies.success).toHaveBeenCalledWith(
        expect.stringContaining('Acme')
      );
    });

    it('closes when the organization it was opened for is gone', async () => {
      renderBanner();
      const dialog = await openConfirmation();

      selectBeta([{ id: 'org-2', name: 'Beta' }]);

      await waitFor(() => expect(dialog).not.toBeInTheDocument());
      expect(end).not.toHaveBeenCalled();
    });
  });
});

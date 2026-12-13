import {
  cleanup,
  render,
  screen,
  fireEvent,
  waitFor,
} from '@solidjs/testing-library';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Suspense } from 'solid-js';
import { MemoryRouter, Route, createMemoryHistory } from '@solidjs/router';
import SettingsPage, { settingsAddons } from './settings-page';
import { setStore } from '../../store/store';
import type { AddOn } from '../../interfaces/addon.interface';
import { I18nProvider } from '../../i18n';
import { ToastProvider } from '@castmill/ui-common';
import { resetPasskeyRpId } from '../../services/passkey-rp-id';

// Mock the auth module
vi.mock('../../components/auth', () => ({
  getUser: vi.fn(() => ({
    id: '1',
    name: 'John Doe',
    email: 'john@example.com',
  })),
  updateUser: vi.fn(),
  authFetch: vi.fn(),
}));

// Mock the user service (its error classes stay real)
vi.mock('../../services/user.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/user.service')>()),
  UserService: {
    updateProfile: vi.fn(),
    deleteAccount: vi.fn(),
    getCurrentUser: vi.fn(),
    checkOrganizationOwnership: vi.fn(),
    getUserCredentials: vi.fn(() =>
      Promise.resolve({
        credentials: [
          {
            id: 'cred1',
            name: 'My Laptop',
            inserted_at: '2024-01-01T00:00:00Z',
          },
        ],
      })
    ),
    deleteCredential: vi.fn(),
    updateCredentialName: vi.fn(),
    sendEmailVerification: vi.fn(),
    verifyEmail: vi.fn(),
    registerCredential: vi.fn(),
    beginCredentialRegistration: vi.fn(),
  },
}));

// Add-on components are loaded from the server; render a stand-in instead,
// unless a test opts into the real wrapper (lazy import + error boundary).
const addonWrapper = vi.hoisted(() => ({ real: false }));
vi.mock(
  '../../components/addon-component/addon-component',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('../../components/addon-component/addon-component')
      >();
    return {
      wrapLazyComponent: (addon: { id: string; name: string; path: string }) =>
        addonWrapper.real
          ? actual.wrapLazyComponent(addon)
          : () => (
              <p data-testid={`addon-${addon.id}`}>{addon.name} component</p>
            ),
    };
  }
);

// Modules served for the real wrapper (see `addonWrapper`).
const addonModules = vi.hoisted(() => ({
  slow: { release: () => {} },
}));
vi.mock('http://localhost:4000/assets/addons/healthy/index.js', () => ({
  default: () => <p data-testid="addon-healthy">Healthy add-on</p>,
}));
vi.mock('http://localhost:4000/assets/addons/slow/index.js', async () => {
  await new Promise<void>((resolve) => {
    addonModules.slow.release = resolve;
  });
  return { default: () => <p data-testid="addon-slow">Slow add-on</p> };
});
vi.mock('http://localhost:4000/assets/addons/broken/index.js', () => {
  throw new Error('module not found');
});
vi.mock('http://localhost:4000/assets/addons/throws/index.js', () => ({
  default: () => {
    throw new Error('render failed');
  },
}));

// Mock WebAuthn API
const mockNavigatorCredentials = {
  create: vi.fn(),
  get: vi.fn(),
};

Object.defineProperty(navigator, 'credentials', {
  value: mockNavigatorCredentials,
  writable: true,
});

describe('SettingsPage', () => {
  let UserService: any;

  // Helper function to render with I18nProvider and ToastProvider
  const renderWithProviders = (component: () => any) => {
    return render(() => (
      <I18nProvider>
        <ToastProvider>{component()}</ToastProvider>
      </I18nProvider>
    ));
  };

  beforeEach(async () => {
    const module = await import('../../services/user.service');
    UserService = module.UserService;
    vi.clearAllMocks();
    resetPasskeyRpId();

    // Reset default mock implementation
    (UserService.getUserCredentials as any).mockResolvedValue({
      credentials: [
        { id: 'cred1', name: 'My Laptop', inserted_at: '2024-01-01T00:00:00Z' },
      ],
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('Basic Rendering', () => {
    it('renders the settings page with all sections', () => {
      renderWithProviders(() => <SettingsPage />);

      expect(screen.getByText('Settings')).toBeInTheDocument();
      expect(
        screen.getByText('Manage your account information and preferences')
      ).toBeInTheDocument();

      expect(screen.getByText('Profile Information')).toBeInTheDocument();
      expect(screen.getByLabelText('Full Name')).toBeInTheDocument();
      expect(screen.getByLabelText('Email Address')).toBeInTheDocument();

      expect(screen.getByText('Security & Authentication')).toBeInTheDocument();
      expect(screen.getByText('Account Management')).toBeInTheDocument();
    });

    it('pre-populates form fields with user data', () => {
      renderWithProviders(() => <SettingsPage />);

      const nameInput = screen.getByLabelText('Full Name') as HTMLInputElement;
      const emailInput = screen.getByLabelText(
        'Email Address'
      ) as HTMLInputElement;

      expect(nameInput.value).toBe('John Doe');
      expect(emailInput.value).toBe('john@example.com');
    });
  });

  describe('Form Dirty State', () => {
    it('disables Save Changes button when form is not dirty', async () => {
      renderWithProviders(() => <SettingsPage />);

      await waitFor(() => {
        const saveButton = screen.getByRole('button', { name: 'Save Changes' });
        expect(saveButton).toBeDisabled();
      });
    });

    it('enables Save Changes button when name is changed', async () => {
      renderWithProviders(() => <SettingsPage />);

      const nameInput = screen.getByLabelText('Full Name') as HTMLInputElement;
      fireEvent.input(nameInput, { target: { value: 'Jane Doe' } });

      await waitFor(() => {
        const saveButton = screen.getByRole('button', { name: 'Save Changes' });
        expect(saveButton).not.toBeDisabled();
      });
    });

    it('enables Save Changes button when email is changed', async () => {
      renderWithProviders(() => <SettingsPage />);

      const emailInput = screen.getByLabelText(
        'Email Address'
      ) as HTMLInputElement;
      fireEvent.input(emailInput, { target: { value: 'jane@example.com' } });

      await waitFor(() => {
        const saveButton = screen.getByRole('button', { name: 'Save Changes' });
        expect(saveButton).not.toBeDisabled();
      });
    });

    it('disables Save Changes button after successful save', async () => {
      (UserService.updateProfile as any).mockResolvedValue({ status: 'ok' });

      renderWithProviders(() => <SettingsPage />);

      const nameInput = screen.getByLabelText('Full Name') as HTMLInputElement;
      fireEvent.input(nameInput, { target: { value: 'Jane Doe' } });

      const saveButton = screen.getByRole('button', { name: 'Save Changes' });
      fireEvent.click(saveButton);

      await waitFor(() => {
        expect(UserService.updateProfile).toHaveBeenCalledWith('1', {
          name: 'Jane Doe',
        });
      });

      await waitFor(() => {
        expect(saveButton).toBeDisabled();
      });
    });
  });

  describe('Profile Updates', () => {
    it('calls updateProfile with name changes only', async () => {
      (UserService.updateProfile as any).mockResolvedValue({ status: 'ok' });

      renderWithProviders(() => <SettingsPage />);

      const nameInput = screen.getByLabelText('Full Name') as HTMLInputElement;
      fireEvent.input(nameInput, { target: { value: 'Jane Doe' } });

      const saveButton = screen.getByRole('button', { name: 'Save Changes' });
      fireEvent.click(saveButton);

      await waitFor(() => {
        expect(UserService.updateProfile).toHaveBeenCalledWith('1', {
          name: 'Jane Doe',
        });
      });
    });

    it('shows success message after profile update', async () => {
      (UserService.updateProfile as any).mockResolvedValue({ status: 'ok' });

      renderWithProviders(() => <SettingsPage />);

      const nameInput = screen.getByLabelText('Full Name') as HTMLInputElement;
      fireEvent.input(nameInput, { target: { value: 'Jane Doe' } });

      const saveButton = screen.getByRole('button', { name: 'Save Changes' });
      fireEvent.click(saveButton);

      await waitFor(() => {
        expect(
          screen.getByText('Profile updated successfully!')
        ).toBeInTheDocument();
      });
    });

    it('handles email verification flow', async () => {
      (UserService.sendEmailVerification as any).mockResolvedValue({
        status: 'ok',
      });

      renderWithProviders(() => <SettingsPage />);

      const emailInput = screen.getByLabelText(
        'Email Address'
      ) as HTMLInputElement;
      fireEvent.input(emailInput, {
        target: { value: 'newemail@example.com' },
      });

      const saveButton = screen.getByRole('button', { name: 'Save Changes' });
      fireEvent.click(saveButton);

      await waitFor(() => {
        expect(UserService.sendEmailVerification).toHaveBeenCalledWith(
          '1',
          'newemail@example.com'
        );
      });

      await waitFor(() => {
        expect(
          screen.getByText(/Email verification required/)
        ).toBeInTheDocument();
      });
    });

    it('updates global user state when name is changed', async () => {
      const { updateUser } = await import('../../components/auth');
      (UserService.updateProfile as any).mockResolvedValue({ status: 'ok' });

      renderWithProviders(() => <SettingsPage />);

      const nameInput = screen.getByLabelText('Full Name') as HTMLInputElement;
      fireEvent.input(nameInput, { target: { value: 'Jane Doe' } });

      const saveButton = screen.getByRole('button', { name: 'Save Changes' });
      fireEvent.click(saveButton);

      await waitFor(() => {
        expect(updateUser).toHaveBeenCalledWith({
          name: 'Jane Doe',
        });
      });
    });
  });

  describe('Passkey Management', () => {
    it('displays list of passkeys', async () => {
      renderWithProviders(() => <SettingsPage />);

      await waitFor(() => {
        expect(screen.getByText('My Laptop')).toBeInTheDocument();
      });
    });

    it('shows Add New Passkey button', async () => {
      renderWithProviders(() => <SettingsPage />);

      await waitFor(() => {
        expect(
          screen.getByRole('button', { name: 'Add New Passkey' })
        ).toBeInTheDocument();
      });
    });

    it('allows renaming a passkey', async () => {
      (UserService.updateCredentialName as any).mockResolvedValue({
        status: 'ok',
      });

      renderWithProviders(() => <SettingsPage />);

      await waitFor(() => {
        expect(screen.getByText('My Laptop')).toBeInTheDocument();
      });

      const renameButton = screen.getByRole('button', { name: 'Rename' });
      fireEvent.click(renameButton);

      await waitFor(() => {
        const input = screen.getByDisplayValue('My Laptop') as HTMLInputElement;
        expect(input).toBeInTheDocument();
      });

      const input = screen.getByDisplayValue('My Laptop') as HTMLInputElement;
      fireEvent.input(input, { target: { value: 'Work Laptop' } });

      const saveButton = screen.getByRole('button', { name: 'Save' });
      fireEvent.click(saveButton);

      await waitFor(() => {
        expect(UserService.updateCredentialName).toHaveBeenCalledWith(
          '1',
          'cred1',
          'Work Laptop'
        );
      });
    });

    it('disables Remove button when only one passkey exists', async () => {
      renderWithProviders(() => <SettingsPage />);

      await waitFor(() => {
        const removeButton = screen.getByRole('button', { name: 'Remove' });
        expect(removeButton).toBeDisabled();
      });
    });

    it('enables Remove button when multiple passkeys exist', async () => {
      (UserService.getUserCredentials as any).mockResolvedValue({
        credentials: [
          {
            id: 'cred1',
            name: 'My Laptop',
            inserted_at: '2024-01-01T00:00:00Z',
          },
          {
            id: 'cred2',
            name: 'My Phone',
            inserted_at: '2024-01-02T00:00:00Z',
          },
        ],
      });

      renderWithProviders(() => <SettingsPage />);

      await waitFor(() => {
        const removeButtons = screen.getAllByRole('button', { name: 'Remove' });
        expect(removeButtons).toHaveLength(2);
        removeButtons.forEach((button) => {
          expect(button).not.toBeDisabled();
        });
      });
    });

    it('shows confirmation dialog before deleting passkey', async () => {
      (UserService.getUserCredentials as any).mockResolvedValue({
        credentials: [
          {
            id: 'cred1',
            name: 'My Laptop',
            inserted_at: '2024-01-01T00:00:00Z',
          },
          {
            id: 'cred2',
            name: 'My Phone',
            inserted_at: '2024-01-02T00:00:00Z',
          },
        ],
      });

      const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);

      renderWithProviders(() => <SettingsPage />);

      await waitFor(() => {
        expect(screen.getByText('My Laptop')).toBeInTheDocument();
      });

      const removeButtons = screen.getAllByRole('button', { name: 'Remove' });
      fireEvent.click(removeButtons[0]);

      expect(confirmSpy).toHaveBeenCalled();
      expect(UserService.deleteCredential).not.toHaveBeenCalled();

      confirmSpy.mockRestore();
    });

    it('deletes passkey after confirmation', async () => {
      (UserService.getUserCredentials as any).mockResolvedValue({
        credentials: [
          {
            id: 'cred1',
            name: 'My Laptop',
            inserted_at: '2024-01-01T00:00:00Z',
          },
          {
            id: 'cred2',
            name: 'My Phone',
            inserted_at: '2024-01-02T00:00:00Z',
          },
        ],
      });
      (UserService.deleteCredential as any).mockResolvedValue({ status: 'ok' });

      const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);

      renderWithProviders(() => <SettingsPage />);

      await waitFor(() => {
        expect(screen.getByText('My Laptop')).toBeInTheDocument();
      });

      const removeButtons = screen.getAllByRole('button', { name: 'Remove' });
      fireEvent.click(removeButtons[0]);

      await waitFor(() => {
        expect(UserService.deleteCredential).toHaveBeenCalledWith('1', 'cred1');
      });

      confirmSpy.mockRestore();
    });
  });

  describe('Delete Account', () => {
    // A successful deletion navigates to /login, also when the page unmounts
    // during cleanup, which jsdom cannot do.
    const originalLocation = window.location;
    let location: { href: string; hostname: string };

    beforeEach(() => {
      location = { href: '', hostname: originalLocation.hostname };
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: location,
      });
    });

    afterEach(() => {
      cleanup();
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      });
    });

    it('shows delete account confirmation when delete button is clicked', async () => {
      renderWithProviders(() => <SettingsPage />);

      const deleteButton = screen.getByRole('button', {
        name: 'Delete Account',
      });
      fireEvent.click(deleteButton);

      await waitFor(() => {
        expect(screen.getByText('Are you sure?')).toBeInTheDocument();
        expect(
          screen.getByRole('button', { name: 'Yes, Delete Account' })
        ).toBeInTheDocument();
        expect(
          screen.getByRole('button', { name: 'Cancel' })
        ).toBeInTheDocument();
      });
    });

    it('displays passkey cleanup warning in delete confirmation', async () => {
      renderWithProviders(() => <SettingsPage />);

      const deleteButton = screen.getByRole('button', {
        name: 'Delete Account',
      });
      fireEvent.click(deleteButton);

      await waitFor(() => {
        expect(
          screen.getByText(/passkeys stored on your devices/i)
        ).toBeInTheDocument();
        expect(
          screen.getByText(/manually remove this account's passkeys/i)
        ).toBeInTheDocument();
      });
    });

    it('displays automatic deletion warning when Signal API is supported', async () => {
      // Mock Signal API support
      const mockSignalUnknownCredential = vi.fn().mockResolvedValue(undefined);
      (global as any).PublicKeyCredential = {
        signalUnknownCredential: mockSignalUnknownCredential,
      };

      renderWithProviders(() => <SettingsPage />);

      const deleteButton = screen.getByRole('button', {
        name: 'Delete Account',
      });
      fireEvent.click(deleteButton);

      await waitFor(() => {
        expect(
          screen.getByText(/supports automatic passkey removal/i)
        ).toBeInTheDocument();
        expect(
          screen.getByText(/automatically removed from your device/i)
        ).toBeInTheDocument();
      });

      // Cleanup
      delete (global as any).PublicKeyCredential;
    });

    describe('redirect after deletion', () => {
      const confirmDeletion = async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Delete Account' }));
        fireEvent.click(
          await screen.findByRole('button', { name: 'Yes, Delete Account' })
        );
      };

      it('redirects to login after a short delay', async () => {
        (UserService.deleteAccount as any).mockResolvedValue({ status: 'ok' });
        renderWithProviders(() => <SettingsPage />);

        await confirmDeletion();

        await waitFor(() => {
          expect(UserService.deleteAccount).toHaveBeenCalledWith('1');
          expect(
            screen.getByText('Account deleted successfully. Redirecting...')
          ).toBeInTheDocument();
        });
        expect(location.href).toBe('');

        await waitFor(() => expect(location.href).toBe('/login'), {
          timeout: 3000,
        });
      });

      it('redirects at once when the page is left during the delay', async () => {
        (UserService.deleteAccount as any).mockResolvedValue({ status: 'ok' });
        const { unmount } = renderWithProviders(() => <SettingsPage />);

        await confirmDeletion();
        await waitFor(() =>
          expect(
            screen.getByText('Account deleted successfully. Redirecting...')
          ).toBeInTheDocument()
        );

        unmount();

        expect(location.href).toBe('/login');
      });

      it('redirects when deletion completes after the page was left', async () => {
        let resolveDeletion!: (value: { status: string }) => void;
        (UserService.deleteAccount as any).mockReturnValue(
          new Promise((resolve) => {
            resolveDeletion = resolve;
          })
        );
        const { unmount } = renderWithProviders(() => <SettingsPage />);

        await confirmDeletion();
        await waitFor(() =>
          expect(UserService.deleteAccount).toHaveBeenCalledWith('1')
        );

        unmount();
        expect(location.href).toBe('');

        resolveDeletion({ status: 'ok' });

        await waitFor(() => expect(location.href).toBe('/login'));
      });
    });

    it('explains that an organization with child organizations blocks the deletion', async () => {
      const { ChildOrganizationsError } =
        await import('../../services/user.service');
      (UserService.deleteAccount as any).mockRejectedValue(
        new ChildOrganizationsError('Parent Org')
      );

      renderWithProviders(() => <SettingsPage />);

      fireEvent.click(screen.getByRole('button', { name: 'Delete Account' }));
      fireEvent.click(
        await screen.findByRole('button', { name: 'Yes, Delete Account' })
      );

      expect(
        await screen.findByText(
          "Cannot delete account. You are the only member of 'Parent Org', which has child organizations. Delete its child organizations first."
        )
      ).toBeInTheDocument();
    });

    it('explains that the last network admin cannot delete their account', async () => {
      const { AccountDeletionRefusedError } =
        await import('../../services/user.service');
      (UserService.deleteAccount as any).mockRejectedValue(
        new AccountDeletionRefusedError('last_network_admin', 'Castmill')
      );

      renderWithProviders(() => <SettingsPage />);

      fireEvent.click(screen.getByRole('button', { name: 'Delete Account' }));
      fireEvent.click(
        await screen.findByRole('button', { name: 'Yes, Delete Account' })
      );

      expect(
        await screen.findByText(
          "Cannot delete account. You are the last administrator of the network 'Castmill'. Make another user a network administrator first."
        )
      ).toBeInTheDocument();
    });

    it('uses Signal API to delete passkeys when supported', async () => {
      // Mock Signal API support
      const mockSignalUnknownCredential = vi.fn().mockResolvedValue(undefined);
      (global as any).PublicKeyCredential = {
        signalUnknownCredential: mockSignalUnknownCredential,
      };

      (UserService.getUserCredentials as any).mockResolvedValue({
        credentials: [
          {
            id: 'cred1',
            name: 'My Laptop',
            inserted_at: '2024-01-01T00:00:00Z',
          },
          {
            id: 'cred2',
            name: 'My Phone',
            inserted_at: '2024-01-02T00:00:00Z',
          },
        ],
      });
      (UserService.deleteAccount as any).mockResolvedValue({ status: 'ok' });

      renderWithProviders(() => <SettingsPage />);

      await waitFor(() => {
        expect(screen.getByText('My Laptop')).toBeInTheDocument();
      });

      const deleteButton = screen.getByRole('button', {
        name: 'Delete Account',
      });
      fireEvent.click(deleteButton);

      await waitFor(() => {
        expect(
          screen.getByRole('button', { name: 'Yes, Delete Account' })
        ).toBeInTheDocument();
      });

      const confirmButton = screen.getByRole('button', {
        name: 'Yes, Delete Account',
      });
      fireEvent.click(confirmButton);

      await waitFor(() => {
        expect(mockSignalUnknownCredential).toHaveBeenCalledTimes(2);
        expect(UserService.deleteAccount).toHaveBeenCalledWith('1');
      });

      // Cleanup
      delete (global as any).PublicKeyCredential;
    });

    it('signals both network and current-domain passkeys independently', async () => {
      const consoleWarn = vi
        .spyOn(console, 'warn')
        .mockImplementation(() => {});
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          json: () => Promise.resolve({ passkey_rp_id: 'network.example' }),
        })
      );
      const mockSignalUnknownCredential = vi
        .fn()
        .mockRejectedValueOnce(new Error('Network RP signal failed'))
        .mockResolvedValue(undefined);
      (global as any).PublicKeyCredential = {
        signalUnknownCredential: mockSignalUnknownCredential,
      };
      (UserService.deleteAccount as any).mockResolvedValue({ status: 'ok' });

      renderWithProviders(() => <SettingsPage />);

      await waitFor(() => {
        expect(screen.getByText('My Laptop')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: 'Delete Account' }));
      fireEvent.click(
        await screen.findByRole('button', { name: 'Yes, Delete Account' })
      );

      await waitFor(() => {
        expect(mockSignalUnknownCredential).toHaveBeenCalledTimes(2);
        expect(mockSignalUnknownCredential).toHaveBeenNthCalledWith(1, {
          credentialId: 'cred1',
          rpId: 'network.example',
        });
        expect(mockSignalUnknownCredential).toHaveBeenNthCalledWith(2, {
          credentialId: 'cred1',
          rpId: window.location.hostname,
        });
        expect(UserService.deleteAccount).toHaveBeenCalledWith('1');
      });

      delete (global as any).PublicKeyCredential;
      vi.unstubAllGlobals();
      consoleWarn.mockRestore();
    });
  });

  describe('Add-on sections', () => {
    const addon = (overrides: Partial<AddOn>): AddOn =>
      ({
        id: 'addon',
        name: 'Addon',
        description: '',
        version: '1.0.0',
        author: '',
        license: '',
        path: '/addon/index.js',
        mount_point: 'settings.addon',
        icon: '',
        component: '',
        ...overrides,
      }) as AddOn;

    afterEach(() => {
      setStore('addons', []);
    });

    it('renders add-ons mounted at settings.* as sections of the page', async () => {
      setStore('addons', [
        addon({
          id: 'newsletter',
          name: 'Newsletter',
          name_key: 'settings.languageSettings',
          mount_point: 'settings.newsletter',
        }),
        addon({ id: 'other', name: 'Email digest', name_key: 'missing.key' }),
        addon({
          id: 'billing',
          name: 'Billing',
          mount_point: 'sidepanel.bottom.billing',
        }),
        addon({
          id: 'network',
          name: 'Domains',
          mount_point: 'network.settings',
        }),
      ]);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      renderWithProviders(() => <SettingsPage />);

      // Titled with the translated name, or the name without a translation.
      const newsletter = await screen.findByRole('region', {
        name: 'Language Settings',
      });
      expect(newsletter).toHaveAttribute('data-section-card');
      expect(newsletter).toHaveClass('settings-section');
      expect(newsletter).toContainElement(
        screen.getByTestId('addon-newsletter')
      );

      const other = screen.getByRole('region', { name: 'Email digest' });
      expect(other).toContainElement(screen.getByTestId('addon-other'));

      expect(screen.queryByTestId('addon-billing')).not.toBeInTheDocument();
      expect(screen.queryByTestId('addon-network')).not.toBeInTheDocument();

      // Account management (the danger zone) stays last.
      const sections = document.querySelectorAll('.settings-section');
      expect(sections[sections.length - 1]).toHaveClass('danger-zone');
      expect(sections[sections.length - 2]).toBe(other);
      warn.mockRestore();
    });

    describe('with the real add-on loader', () => {
      beforeEach(() => {
        addonWrapper.real = true;
      });
      afterEach(() => {
        addonWrapper.real = false;
      });

      const renderInRouter = () => {
        const history = createMemoryHistory();
        history.set({ value: '/settings' });
        return render(() => (
          <I18nProvider>
            <ToastProvider>
              {/* Like the app, routes render inside a page-level Suspense. */}
              <Suspense fallback={<p>Loading page</p>}>
                <MemoryRouter history={history}>
                  <Route path="/settings" component={SettingsPage} />
                </MemoryRouter>
              </Suspense>
            </ToastProvider>
          </I18nProvider>
        ));
      };

      const withSibling = (failing: Partial<AddOn>) =>
        setStore('addons', [
          addon({ id: 'failing', name: 'Failing', ...failing }),
          addon({
            id: 'healthy',
            name: 'Healthy',
            path: '/healthy/index.js',
          }),
        ]);

      const expectCoreSettingsAndSibling = async () => {
        expect(screen.getByText('Profile Information')).toBeInTheDocument();
        expect(screen.getByLabelText('Full Name')).toBeInTheDocument();
        expect(screen.getByText('Account Management')).toBeInTheDocument();
        const healthy = await screen.findByRole('region', { name: 'Healthy' });
        expect(healthy).toContainElement(
          await screen.findByTestId('addon-healthy')
        );
      };

      it('keeps the page visible while an add-on is still loading', async () => {
        withSibling({ path: '/slow/index.js' });

        renderInRouter();

        await expectCoreSettingsAndSibling();
        const slow = screen.getByRole('region', { name: 'Failing' });
        expect(screen.queryByTestId('addon-slow')).not.toBeInTheDocument();

        addonModules.slow.release();

        expect(slow).toContainElement(await screen.findByTestId('addon-slow'));
      });

      it('shows an error for an add-on that fails to load', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        withSibling({ path: '/broken/index.js' });

        renderInRouter();

        await expectCoreSettingsAndSibling();
        const failing = screen.getByRole('region', { name: 'Failing' });
        await waitFor(() =>
          expect(failing.querySelector('.addon-error')).not.toBeNull()
        );
        expect(error).toHaveBeenCalledWith(
          'Failed to load addon module: Failing',
          expect.any(Error)
        );
      });

      it('shows an error for an add-on that throws while rendering', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        withSibling({ path: '/throws/index.js' });

        renderInRouter();

        await expectCoreSettingsAndSibling();
        const failing = screen.getByRole('region', { name: 'Failing' });
        await waitFor(() =>
          expect(failing.querySelector('.addon-error')).not.toBeNull()
        );
        expect(error).toHaveBeenCalledWith(
          'Addon component error:',
          expect.any(Error)
        );
      });
    });

    it('renders no extra sections without settings add-ons', () => {
      renderWithProviders(() => <SettingsPage />);

      expect(document.querySelectorAll('[data-section-card]')).toHaveLength(0);
    });

    it('selects add-ons by mount point', () => {
      const addons = [
        addon({ id: 'a', mount_point: 'settings.a' }),
        addon({ id: 'b', mount_point: 'settingsx' }),
        addon({ id: 'c', mount_point: 'sidepanel.settings' }),
        addon({ id: 'd', mount_point: undefined as unknown as string }),
      ];

      expect(settingsAddons(addons).map((a) => a.id)).toEqual(['a']);
      expect(settingsAddons()).toEqual([]);
    });
  });
});

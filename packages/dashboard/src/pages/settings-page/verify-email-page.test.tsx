import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@solidjs/testing-library';
import VerifyEmailPage from './verify-email-page';
import { I18nProvider } from '../../i18n';
import { UserService } from '../../services/user.service';
import { updateUser } from '../../components/auth';

vi.mock('../../services/user.service', () => ({
  UserService: { verifyEmail: vi.fn() },
}));

vi.mock('../../components/auth', () => ({
  updateUser: vi.fn(),
  getUser: vi.fn(() => ({ id: 'user-1' })),
}));

const session = vi.hoisted(() => ({ current: true }));

vi.mock('../../components/auth-session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../components/auth-session')>()),
  pinAuthSession: () => () => session.current,
}));

const search = vi.hoisted(() => ({ params: {} as Record<string, string> }));

vi.mock('@solidjs/router', async () => {
  const actual =
    await vi.importActual<typeof import('@solidjs/router')>('@solidjs/router');
  return {
    ...actual,
    A: (props: { href: string; children: unknown }) => (
      <a href={props.href}>{props.children as any}</a>
    ),
    useSearchParams: () => [search.params, vi.fn()],
  };
});

const renderPage = () =>
  render(() => (
    <I18nProvider>
      <VerifyEmailPage />
    </I18nProvider>
  ));

describe('VerifyEmailPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    search.params = { token: 'change-token' };
    session.current = true;
  });

  it('verifies the token and shows the new email', async () => {
    vi.mocked(UserService.verifyEmail).mockResolvedValue({
      status: 'ok',
      user: { id: 'user-1', email: 'new@example.com' } as any,
    });

    renderPage();

    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toContain(
        'new@example.com'
      )
    );
    expect(UserService.verifyEmail).toHaveBeenCalledWith('change-token');
    expect(updateUser).toHaveBeenCalledWith({ email: 'new@example.com' });
    expect(screen.getByRole('link').getAttribute('href')).toBe('/settings');
  });

  it("does not change the signed-in profile for another account's link", async () => {
    vi.mocked(UserService.verifyEmail).mockResolvedValue({
      status: 'ok',
      user: { id: 'user-2', email: 'other@example.com' } as any,
    });

    renderPage();

    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toContain(
        'other@example.com'
      )
    );
    expect(updateUser).not.toHaveBeenCalled();
  });

  it('does not change the profile when the session changed meanwhile', async () => {
    vi.mocked(UserService.verifyEmail).mockImplementation(async () => {
      session.current = false;
      return {
        status: 'ok',
        user: { id: 'user-1', email: 'new@example.com' } as any,
      };
    });

    renderPage();

    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toContain(
        'new@example.com'
      )
    );
    expect(updateUser).not.toHaveBeenCalled();
  });

  it('shows an error when the link is invalid or expired', async () => {
    vi.mocked(UserService.verifyEmail).mockRejectedValue(new Error('invalid'));

    renderPage();

    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toMatch(/invalid/i)
    );
    expect(updateUser).not.toHaveBeenCalled();
  });

  it('does not call the server without a token', async () => {
    search.params = {};

    renderPage();

    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toMatch(/invalid/i)
    );
    expect(UserService.verifyEmail).not.toHaveBeenCalled();
  });
});

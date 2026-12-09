import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@solidjs/testing-library';
import { authFetch } from '../auth';
import Login from './login';

vi.mock('@solidjs/router', () => ({ useNavigate: () => vi.fn() }));
vi.mock('../auth', () => ({
  authFetch: vi.fn(),
  loginUser: vi.fn(),
  resetSession: vi.fn(),
}));
vi.mock('../../i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, setLocale: vi.fn() }),
}));
vi.mock('../../env', () => ({
  baseUrl: 'http://localhost:4000',
  domain: 'localhost',
}));

describe('signup email', () => {
  beforeEach(() => {
    window.history.replaceState({}, '', '/');
    vi.mocked(authFetch).mockReset();
    vi.mocked(authFetch).mockResolvedValue({
      ok: true,
      json: async () => ({ invitation_only: false }),
    } as Response);
  });

  afterEach(() => {
    cleanup();
    window.history.replaceState({}, '', '/');
  });

  const renderSignup = async () => {
    render(() => <Login />);
    const input = await screen.findByPlaceholderText('Email');
    const button = screen.getByRole('button', { name: 'Continue' });
    return { input, button, form: input.closest('form')! };
  };

  it('enables immediately for valid input and disables again for invalid input', async () => {
    const { input, button } = await renderSignup();
    expect(button).toBeDisabled();
    fireEvent.input(input, { target: { value: 'person@example.com' } });
    expect(button).toBeEnabled();
    fireEvent.input(input, { target: { value: 'person@' } });
    expect(button).toBeDisabled();
  });

  it.each([
    ['person@example.com', true],
    ['not-an-email', false],
  ])('validates prefilled email %s', async (email, valid) => {
    window.history.replaceState({}, '', `/?email=${encodeURIComponent(email)}`);
    const { input, button } = await renderSignup();
    expect(input).toHaveValue(email);
    expect(button).toHaveProperty('disabled', !valid);
  });

  it('submits the form with the current email and prevents duplicate submissions', async () => {
    let resolveSignup!: (response: Response) => void;
    vi.mocked(authFetch).mockImplementation((url) =>
      String(url).endsWith('/signups')
        ? new Promise((resolve) => (resolveSignup = resolve))
        : Promise.resolve({
            ok: true,
            json: async () => ({ invitation_only: false }),
          } as Response)
    );
    const { input, button, form } = await renderSignup();
    fireEvent.submit(form);
    expect(authFetch).toHaveBeenCalledTimes(1);

    fireEvent.input(input, { target: { value: 'person@example.com' } });
    fireEvent.submit(form);
    expect(authFetch).toHaveBeenCalledWith(
      'http://localhost:4000/signups',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ email: 'person@example.com' }),
      })
    );
    expect(button).toBeDisabled();
    fireEvent.submit(form);
    expect(authFetch).toHaveBeenCalledTimes(2);
    resolveSignup({ ok: true } as Response);
    await screen.findByText('signup.checkYourEmail');
  });

  it('submits on button click and allows retry after a network error', async () => {
    const { input, button } = await renderSignup();
    vi.mocked(authFetch).mockRejectedValueOnce(new Error('Network error'));
    fireEvent.input(input, { target: { value: 'person@example.com' } });
    fireEvent.click(button);
    await screen.findByText('login.errors.signupFailed');
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await screen.findByText('signup.checkYourEmail');
  });
});

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@solidjs/testing-library';
import { I18nProvider } from '../../i18n';
import { OnboardingTour } from './onboarding-tour';
import { OnboardingStep } from '../../interfaces/onboarding-progress.interface';
import { setStore } from '../../store/store';

const navigate = vi.fn();

vi.mock('@solidjs/router', () => ({
  useNavigate: () => navigate,
}));

vi.mock('@castmill/ui-common', () => ({
  ConfirmDialog: () => null,
  useToast: () => ({ success: vi.fn(), error: vi.fn() }),
}));

vi.mock('../../services/onboarding.service', () => ({
  OnboardingService: { completeStep: vi.fn() },
}));

const renderTour = (completed: OnboardingStep[]) =>
  render(() => (
    <I18nProvider>
      <OnboardingTour
        userId="user-1"
        initialProgress={{
          completed_steps: completed,
          is_completed: false,
          dismissed: false,
        }}
        onClose={vi.fn()}
        onComplete={vi.fn()}
      />
    </I18nProvider>
  ));

describe('OnboardingTour', () => {
  beforeEach(() => {
    navigate.mockReset();
    setStore('organizations', 'selectedId', 'org-1');
    // Open on the "Create playlist" step.
    setStore('onboarding', 'lastStepIndex', 3);
  });

  it('shows the step action and Mark as Complete for an incomplete step', () => {
    renderTour([]);

    const action = screen.getByRole('button', { name: 'Go to Playlists' });
    expect(action.className).toContain('primary');
    expect(
      screen.getByRole('button', { name: 'Mark as Complete' })
    ).toBeInTheDocument();
  });

  it('keeps a discreet step action available after the step is completed', () => {
    renderTour([OnboardingStep.CreatePlaylist]);

    expect(screen.getByText(/Completed/)).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Mark as Complete' })
    ).not.toBeInTheDocument();

    const action = screen.getByRole('button', { name: 'Go to Playlists' });
    expect(action.className).toContain('ghost');
    expect(action.className).not.toContain('primary');

    action.click();
    expect(navigate).toHaveBeenCalledWith(
      expect.stringMatching(/^\/org\/org-1\/content\/playlists\?highlight=/)
    );
  });
});

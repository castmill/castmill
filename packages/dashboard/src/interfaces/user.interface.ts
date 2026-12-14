import { OnboardingProgress } from './onboarding-progress.interface';

export interface User {
  id: string;
  name: string;
  email: string;
  insertedAt: string;
  updatedAt: string;
  onboarding_progress?: OnboardingProgress;
}

export interface UserPreferences {
  theme?: 'light' | 'dark';
  /** Dashboard language, one of the supported locales. */
  locale?: string;
}

import { Component, createSignal, onMount, Switch, Match } from 'solid-js';
import { A, useSearchParams } from '@solidjs/router';
import { SectionCard } from '@castmill/ui-common';
import { UserService } from '../../services/user.service';
import { getUser, updateUser } from '../../components/auth';
import { pinAuthSession } from '../../components/auth-session';
import { useI18n } from '../../i18n';
import './settings-page.scss';

type VerifyState = 'verifying' | 'verified' | 'failed';

/**
 * Opened from the link in an email change verification email
 * (`/settings/verify-email?token=...`). The token holds the new address, so
 * the page only sends it back and shows the result.
 */
const VerifyEmailPage: Component = () => {
  const { t } = useI18n();
  const [params] = useSearchParams();
  const [state, setState] = createSignal<VerifyState>('verifying');
  const [email, setEmail] = createSignal('');

  onMount(async () => {
    const token = typeof params.token === 'string' ? params.token : '';

    if (!token) {
      setState('failed');
      return;
    }

    // The link may belong to another account than the one signed in here,
    // or the session may change while the request runs: only the signed-in
    // user's own change updates the profile shown in the dashboard.
    const sessionCurrent = pinAuthSession();

    try {
      const { user } = await UserService.verifyEmail(token);
      if (sessionCurrent() && user.id === getUser()?.id) {
        updateUser({ email: user.email });
      }
      setEmail(user.email);
      setState('verified');
    } catch {
      setState('failed');
    }
  });

  return (
    <div class="castmill-settings">
      <SectionCard
        class="settings-section"
        title={t('settings.verifyEmailTitle')}
      >
        <p role="status">
          <Switch>
            <Match when={state() === 'verifying'}>
              {t('settings.verifyEmailVerifying')}
            </Match>
            <Match when={state() === 'verified'}>
              {t('settings.verifyEmailVerified', { email: email() })}
            </Match>
            <Match when={state() === 'failed'}>
              {t('settings.verifyEmailFailed')}
            </Match>
          </Switch>
        </p>
        <A href="/settings">{t('settings.verifyEmailBackToSettings')}</A>
      </SectionCard>
    </div>
  );
};

export default VerifyEmailPage;

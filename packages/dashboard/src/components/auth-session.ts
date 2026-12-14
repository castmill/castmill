import { createSignal } from 'solid-js';

// Identity of the current sign-in, replaced on every sign-in and sign-out so
// requests started in one session are never reused by the next one. Kept apart
// from auth.ts so modules that only follow the session do not load the auth
// client (and keep working where tests mock it).
const [authSession, setAuthSession] = createSignal<object>({});

/**
 * The current sign-in session; a new object after each sign-in or sign-out.
 * Reactive, so tracking scopes rerun on every sign-in, even of the same user.
 */
export function getAuthSession(): object {
  return authSession();
}

/** Starts a new sign-in session; called by auth.ts on sign-in and sign-out. */
export function startAuthSession(): void {
  setAuthSession({});
}

/**
 * Pins the current session: the returned check tells whether it is still
 * current. Take it before a request so its outcome is ignored once the user
 * signed out or another sign-in started.
 */
export function pinAuthSession(): () => boolean {
  const session = authSession();
  return () => authSession() === session;
}

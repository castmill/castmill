import { Accessor, createMemo } from 'solid-js';

/** One sign-in of one user; a new object starts on every user change. */
export interface PreferenceSession {
  readonly userId?: string;
}

/**
 * Ties preference loads and saves to the sign-in session that started them.
 *
 * Saves of a session run one at a time in order, so the last choice wins. A save that is
 * still queued when the user signs out or changes is dropped, and callers use
 * `isCurrent` to ignore results that arrive after the session ended. Signing
 * out and back in as the same user also starts a new session.
 */
export function createPreferenceSession(userId?: Accessor<string | undefined>) {
  // Compare ids by value so updating other user fields keeps the session.
  const currentUserId = createMemo(() => userId?.());
  const session = createMemo<PreferenceSession>(() => ({
    userId: currentUserId(),
  }));
  // Each session has its own chain, so a request still in flight from an
  // earlier session never delays the saves of the next one.
  const queues = new WeakMap<PreferenceSession, Promise<unknown>>();

  const isCurrent = (started: PreferenceSession) => session() === started;

  const enqueueSave = (
    save: (userId: string) => Promise<unknown>,
    onError: (error: unknown) => void
  ) => {
    const started = session();
    const id = started.userId;
    if (!id) {
      return;
    }
    const queue = (queues.get(started) ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => (isCurrent(started) ? save(id) : undefined))
      .catch(onError);
    queues.set(started, queue);
  };

  return { session, isCurrent, enqueueSave };
}

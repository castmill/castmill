import { Accessor, createMemo } from 'solid-js';

/** One sign-in of one user; a new object starts on every user change. */
export interface PreferenceSession {
  readonly userId?: string;
}

/**
 * Ties preference loads and saves to the sign-in session that started them.
 *
 * Saves of a user run one at a time in order, so the last choice wins, even
 * across sessions: a request still in flight from an earlier sign-in of the
 * same user finishes before the next one starts, so it cannot overwrite a newer
 * choice. Different users have independent chains. A save that is still queued
 * when the user signs out or changes is dropped, and callers use `isCurrent`
 * to ignore results that arrive after the session ended. Signing out and back
 * in as the same user also starts a new session.
 */
// userId -> tail of that user's save chain; removed when the chain drains.
const userQueues = new Map<string, Promise<void>>();

export function createPreferenceSession(userId?: Accessor<string | undefined>) {
  // Compare ids by value so updating other user fields keeps the session.
  const currentUserId = createMemo(() => userId?.());
  const session = createMemo<PreferenceSession>(() => ({
    userId: currentUserId(),
  }));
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
    const queue: Promise<void> = (userQueues.get(id) ?? Promise.resolve())
      .then(() => (isCurrent(started) ? save(id) : undefined))
      .catch(onError)
      .catch(() => undefined)
      .then(() => {
        if (userQueues.get(id) === queue) {
          userQueues.delete(id);
        }
      });
    userQueues.set(id, queue);
  };

  return { session, isCurrent, enqueueSave };
}

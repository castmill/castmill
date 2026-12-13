import { Accessor, createMemo } from 'solid-js';
import { getAuthSession } from '../components/auth-session';

/** One sign-in of one user; a new object starts on every sign-in or user change. */
export interface PreferenceSession {
  readonly userId?: string;
}

/**
 * Ties preference loads and saves to the sign-in session that started them.
 *
 * Saves of a user run one at a time in order, so the last choice wins, even
 * across sessions: a request still in flight from an earlier sign-in of the
 * same user finishes before the next one starts, so it cannot overwrite a newer
 * choice. Loads wait for the saves already queued for that user, so a new
 * session reads what an earlier session's save stored, but saves do not wait
 * for loads. Different users have independent chains. A request that is still
 * queued when the user signs out or changes is dropped, and callers use
 * `isCurrent` to ignore results that arrive after the session ended. Every
 * sign-in starts a new session, even when the same user signs in again: the
 * session follows the auth session identity, not only the user id.
 */
// userId -> tail of that user's save chain; removed when the chain drains.
const userQueues = new Map<string, Promise<void>>();

export function createPreferenceSession(
  userId?: Accessor<string | undefined>,
  authSession: Accessor<object> = getAuthSession
) {
  // Compare ids by value so updating other user fields keeps the session.
  const currentUserId = createMemo(() => userId?.());
  const session = createMemo<PreferenceSession>(() => {
    authSession();
    return { userId: currentUserId() };
  });
  const isCurrent = (started: PreferenceSession) => session() === started;

  /**
   * Runs `request` for the session's user once their queued saves settle (at
   * once when none are queued); nothing runs when nobody is signed in.
   * `chain` makes later requests wait for this one.
   */
  const enqueue = (
    request: (userId: string) => Promise<unknown>,
    onError: (error: unknown) => void,
    chain: boolean
  ) => {
    const started = session();
    const id = started.userId;
    if (!id) {
      return;
    }
    const run = () => (isCurrent(started) ? request(id) : undefined);
    const previous = userQueues.get(id);
    const queue: Promise<void> = (
      previous ? previous.then(run) : new Promise((resolve) => resolve(run()))
    )
      .catch(onError)
      .catch(() => undefined)
      .then(() => {
        if (userQueues.get(id) === queue) {
          userQueues.delete(id);
        }
      });
    if (chain) {
      userQueues.set(id, queue);
    }
  };

  const enqueueSave = (
    save: (userId: string) => Promise<unknown>,
    onError: (error: unknown) => void
  ) => enqueue(save, onError, true);

  const enqueueLoad = (
    load: (userId: string) => Promise<unknown>,
    onError: (error: unknown) => void
  ) => enqueue(load, onError, false);

  return { session, isCurrent, enqueueSave, enqueueLoad };
}

import { describe, it, expect, vi } from 'vitest';
import { batch, createEffect, createRoot, createSignal, on } from 'solid-js';
import { createPreferenceSession } from './preference-session';
import { getUser, loginUser, resetSession } from '../components/auth';

vi.mock('phoenix', () => {
  const push = { receive: () => push };
  return {
    Socket: class {
      connect() {}
      channel() {
        return { join: () => push };
      }
    },
  };
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const setup = (initialUser: { id?: string; name?: string }) =>
  createRoot((dispose) => {
    const [user, setUser] = createSignal(initialUser);
    const session = createPreferenceSession(() => user().id);
    return { ...session, setUser, dispose };
  });

describe('createPreferenceSession', () => {
  it('runs saves in order for the signed-in user', async () => {
    const { enqueueSave, dispose } = setup({ id: 'user-1' });
    const calls: string[] = [];
    const save = (label: string) => (userId: string) => {
      calls.push(`${userId}:${label}`);
      return Promise.resolve();
    };
    enqueueSave(save('a'), vi.fn());
    enqueueSave(save('b'), vi.fn());
    await flush();
    expect(calls).toEqual(['user-1:a', 'user-1:b']);
    dispose();
  });

  it('does not save without a signed-in user', async () => {
    const { enqueueSave, dispose } = setup({});
    const save = vi.fn().mockResolvedValue({});
    enqueueSave(save, vi.fn());
    await flush();
    expect(save).not.toHaveBeenCalled();
    dispose();
  });

  it.each([
    ['signs out', {}],
    ['changes', { id: 'user-2' }],
  ])(
    'drops queued saves when the user %s',
    async (_label, nextUser: { id?: string }) => {
      const { enqueueSave, setUser, dispose } = setup({ id: 'user-1' });
      let finishFirst: () => void = () => {};
      const first = vi.fn(
        () => new Promise<void>((resolve) => (finishFirst = resolve))
      );
      const queued = vi.fn().mockResolvedValue({});
      enqueueSave(first, vi.fn());
      enqueueSave(queued, vi.fn());
      await flush();
      expect(first).toHaveBeenCalledWith('user-1');

      setUser(nextUser);
      finishFirst();
      await flush();
      expect(queued).not.toHaveBeenCalled();
      dispose();
    }
  );

  it("does not wait for another user's save", async () => {
    const { enqueueSave, setUser, dispose } = setup({ id: 'user-1' });
    let finishStale: () => void = () => {};
    const stale = vi.fn(
      () => new Promise<void>((resolve) => (finishStale = resolve))
    );
    enqueueSave(stale, vi.fn());
    await flush();
    expect(stale).toHaveBeenCalledWith('user-1');

    setUser({});
    setUser({ id: 'user-2' });
    const next = vi.fn().mockResolvedValue({});
    enqueueSave(next, vi.fn());
    await flush();
    expect(next).toHaveBeenCalledWith('user-2');
    finishStale();
    await flush();
    dispose();
  });

  it('keeps the newest choice when the same user signs in again during a save', async () => {
    const { enqueueSave, setUser, dispose } = setup({ id: 'user-1' });
    let stored: string | undefined;
    let finishStale: () => void = () => {};
    enqueueSave(
      () =>
        new Promise<void>(
          (resolve) =>
            (finishStale = () => {
              stored = 'old';
              resolve();
            })
        ),
      vi.fn()
    );
    await flush();

    setUser({});
    setUser({ id: 'user-1' });
    enqueueSave(async () => {
      stored = 'new';
    }, vi.fn());
    await flush();
    finishStale();
    await flush();
    expect(stored).toBe('new');
    dispose();
  });

  it("loads after the user's queued saves without blocking later saves", async () => {
    const { enqueueSave, enqueueLoad, setUser, dispose } = setup({
      id: 'user-1',
    });
    let stored = 'old';
    let finishSave: () => void = () => {};
    enqueueSave(
      () =>
        new Promise<void>(
          (resolve) =>
            (finishSave = () => {
              stored = 'new';
              resolve();
            })
        ),
      vi.fn()
    );
    await flush();

    setUser({});
    setUser({ id: 'user-1' });
    const loaded: string[] = [];
    enqueueLoad(() => new Promise<void>(() => loaded.push(stored)), vi.fn());
    await flush();
    expect(loaded).toEqual([]);

    finishSave();
    await flush();
    expect(loaded).toEqual(['new']);
    // The load above never settles, yet the next save still runs.
    const next = vi.fn().mockResolvedValue({});
    enqueueSave(next, vi.fn());
    await flush();
    expect(next).toHaveBeenCalledWith('user-1');
    dispose();
  });

  it('starts a new session when the same user signs in again', () => {
    const { session, isCurrent, setUser, dispose } = setup({ id: 'user-1' });
    const started = session();
    setUser({});
    setUser({ id: 'user-1' });
    expect(isCurrent(started)).toBe(false);
    expect(session().userId).toBe('user-1');
    dispose();
  });

  it('keeps the session when other user fields change', async () => {
    const { session, isCurrent, setUser, enqueueSave, dispose } = setup({
      id: 'user-1',
    });
    const started = session();
    let finishFirst: () => void = () => {};
    enqueueSave(
      () => new Promise<void>((resolve) => (finishFirst = resolve)),
      vi.fn()
    );
    const queued = vi.fn().mockResolvedValue({});
    enqueueSave(queued, vi.fn());
    await flush();

    setUser({ id: 'user-1', name: 'Renamed' });
    finishFirst();
    await flush();
    expect(isCurrent(started)).toBe(true);
    expect(queued).toHaveBeenCalledWith('user-1');
    dispose();
  });

  it.each([
    [
      'signs out and back in within one update',
      () =>
        batch(() => {
          resetSession();
          void loginUser({ user: { id: 'user-1' }, token: 't2' });
        }),
    ],
    [
      'signs in again without signing out',
      () => void loginUser({ user: { id: 'user-1' }, token: 't2' }),
    ],
  ])(
    'ignores a load from an earlier sign-in when the same user %s',
    async (_label, signInAgain) => {
      await loginUser({ user: { id: 'user-1' }, token: 't1' });
      const pending: Array<(value: string) => void> = [];
      const applied: string[] = [];
      const dispose = createRoot((dispose) => {
        const { session, isCurrent, enqueueLoad } = createPreferenceSession(
          () => getUser().id
        );
        createEffect(
          on(session, (started) =>
            enqueueLoad(
              () =>
                new Promise<string>((resolve) => pending.push(resolve)).then(
                  (value) => {
                    if (isCurrent(started)) applied.push(value);
                  }
                ),
              vi.fn()
            )
          )
        );
        return dispose;
      });
      await flush();
      expect(pending).toHaveLength(1);

      signInAgain();
      await flush();
      expect(pending).toHaveLength(2);
      pending[0]('old');
      pending[1]('new');
      await flush();
      expect(applied).toEqual(['new']);
      dispose();
      resetSession();
    }
  );
});

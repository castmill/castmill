import { describe, expect, it } from 'vitest';
import { createRoot, createSignal } from 'solid-js';
import { useDialogSession } from './useDialogSession';

describe('useDialogSession', () => {
  it('keeps a request current until the owner is disposed', () => {
    createRoot((dispose) => {
      const session = useDialogSession();
      const isCurrent = session.begin();
      expect(isCurrent()).toBe(true);
      dispose();
      expect(isCurrent()).toBe(false);
    });
  });

  it('never treats a request begun after disposal as current', () => {
    createRoot((dispose) => {
      const session = useDialogSession();
      dispose();
      expect(session.begin()()).toBe(false);
    });
  });

  it('ends the session on end()', () => {
    createRoot((dispose) => {
      const session = useDialogSession();
      const first = session.begin();
      session.end();
      const second = session.begin();
      expect(first()).toBe(false);
      expect(second()).toBe(true);
      dispose();
    });
  });

  it('ends the session when the dialog closes or switches item', () => {
    createRoot((dispose) => {
      const [item, setItem] = createSignal<string | null>('a');
      const session = useDialogSession(item);

      const forA = session.begin();
      setItem(null);
      expect(forA()).toBe(false);

      setItem('b');
      const forB = session.begin();
      expect(forB()).toBe(true);
      setItem('c');
      expect(forB()).toBe(false);
      dispose();
    });
  });
});

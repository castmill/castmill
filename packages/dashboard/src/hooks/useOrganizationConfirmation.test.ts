import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, createSignal } from 'solid-js';
import { useOrganizationConfirmation } from './useOrganizationConfirmation';

const storeRef = vi.hoisted(() => ({ set: (..._args: any[]) => {} }));
vi.mock('../store/store', async () => {
  const { createStore } = await import('solid-js/store');
  const [store, setStore] = createStore<any>({
    organizations: { loaded: true, data: [] },
  });
  storeRef.set = setStore as any;
  return { store, setStore };
});
const setStore = (...args: any[]) => storeRef.set(...args);

const acme = { id: 'org-1', name: 'Acme' };
const beta = { id: 'org-2', name: 'Beta' };

describe('useOrganizationConfirmation', () => {
  beforeEach(() => {
    setStore('organizations', { loaded: true, data: [acme, beta] });
  });

  it('pins the organization that is current when it opens', () => {
    createRoot((dispose) => {
      const [current, setCurrent] = createSignal(acme);
      const confirmation = useOrganizationConfirmation<string>(current);
      expect(confirmation.target()).toBeNull();

      confirmation.open('member-1');
      setCurrent(beta);

      expect(confirmation.target()).toEqual({
        organization: acme,
        item: 'member-1',
      });
      confirmation.close();
      expect(confirmation.target()).toBeNull();
      dispose();
    });
  });

  it('closes when the pinned organization leaves the list', () => {
    createRoot((dispose) => {
      const confirmation = useOrganizationConfirmation(() => acme);
      confirmation.open(true);

      setStore('organizations', 'data', [beta]);

      expect(confirmation.target()).toBeNull();
      dispose();
    });
  });

  it('stays open while the organizations are not loaded', () => {
    createRoot((dispose) => {
      setStore('organizations', { loaded: false, data: [] });
      const confirmation = useOrganizationConfirmation(() => acme);
      confirmation.open(true);

      expect(confirmation.target()?.organization).toEqual(acme);
      dispose();
    });
  });
});

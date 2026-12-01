import { describe, expect, it, vi } from 'vitest';
import { render } from '@solidjs/testing-library';
import { createStore } from 'solid-js/store';
import { GlobalShortcuts } from './global-shortcuts';

const registered = new Set<string>();

vi.mock('../../hooks', () => ({
  useKeyboardShortcuts: () => ({
    registerShortcut: (id: string) => registered.add(id),
    unregisterShortcut: (id: string) => registered.delete(id),
  }),
}));

vi.mock('@solidjs/router', () => ({
  useNavigate: () => vi.fn(),
  useParams: () => ({ orgId: 'org-1' }),
}));

vi.mock('../../i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

const [mockStore, setMockStore] = createStore({
  loadedAddons: true,
  addons: [
    {
      id: 'billing',
      mount_path: '/billing',
      keyboard_shortcut: { key: 'B', description_key: 'shortcuts.gotoBilling' },
      organization_roles: ['admin'],
    },
    {
      id: 'devices',
      mount_path: '/devices',
      keyboard_shortcut: { key: 'D', description_key: 'shortcuts.gotoDevices' },
    },
  ],
  permissions: { role: 'member' as string | undefined },
});

vi.mock('../../store/store', () => ({
  get store() {
    return mockStore;
  },
}));

describe('GlobalShortcuts', () => {
  it("registers role-limited add-on shortcuts only for the member's role", () => {
    render(() => <GlobalShortcuts onShowShortcuts={() => {}} />);

    expect(registered.has('goto-devices')).toBe(true);
    expect(registered.has('goto-billing')).toBe(false);

    setMockStore('permissions', 'role', 'admin');
    expect(registered.has('goto-billing')).toBe(true);

    setMockStore('permissions', 'role', 'member');
    expect(registered.has('goto-billing')).toBe(false);
    expect(registered.has('goto-devices')).toBe(true);
  });
});

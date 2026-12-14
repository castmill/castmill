import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@solidjs/testing-library';
import { createSignal } from 'solid-js';
import SidePanel from './sidepanel';
import { AddOnTree } from '../../classes/addon-tree';
import { setStore } from '../../store/store';
import { navDrawer, navModeFor } from './nav-drawer';
import {
  DESKTOP,
  PHONE,
  TABLET_LANDSCAPE,
  TABLET_PORTRAIT,
  mockViewport,
} from './viewport.test-utils';

const [pathname, setPathname] = createSignal('/org/org-1/channels');
const navigate = vi.hoisted(() => vi.fn());

vi.mock('@solidjs/router', () => ({
  useNavigate: () => navigate,
  useLocation: () => ({
    get pathname() {
      return pathname();
    },
  }),
  A: (props: { href: string; title?: string; children?: any }) => (
    <a href={props.href} title={props.title}>
      {props.children}
    </a>
  ),
}));

vi.mock('../../i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock('../../services/permissions.service', () => ({
  canPerformAction: () => true,
}));

vi.mock('solid-js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('solid-js')>()),
  lazy: () => () => null,
}));

vi.mock('../../store/store', () => {
  const store = {
    organizations: {
      data: [
        {
          id: 'org-1',
          name: 'Org One',
          created_at: '2024-01-01T00:00:00Z',
          updated_at: '2024-01-01T00:00:00Z',
        },
      ],
      selectedId: 'org-1',
      selectedName: 'Org One',
    },
    permissions: { role: 'admin', matrix: undefined },
    network: { isAdmin: false },
  };
  return {
    store,
    setStore: (key: string, value: unknown) =>
      Object.assign(store, { [key]: value }),
  };
});

const addon = (name: string, mount_point: string, mount_path: string) => ({
  id: name,
  name,
  description: '',
  version: '1.0.0',
  author: '',
  license: '',
  path: '',
  mount_point,
  mount_path,
  icon: `/${name}.svg`,
  component: '',
});

const addons = [
  addon('Devices', 'sidepanel.devices', '/devices/*'),
  addon('Help', 'sidepanel.bottom.help', '/help'),
  addon('Billing', 'network.billing', '/billing'),
];

const originalMatchMedia = window.matchMedia;

const renderPanel = (tree = new AddOnTree([])) =>
  render(() => (
    <>
      <button type="button" data-testid="opener">
        menu
      </button>
      <SidePanel addons={tree} />
    </>
  ));

const panel = () => document.getElementById('castmill-sidepanel')!;

describe('SidePanel responsive navigation', () => {
  beforeEach(() => {
    setPathname('/org/org-1/channels');
    setStore('organizations', {
      data: [
        {
          id: 'org-1',
          name: 'Org One',
          created_at: '2024-01-01T00:00:00Z',
          updated_at: '2024-01-01T00:00:00Z',
        },
      ],
      selectedId: 'org-1',
      selectedName: 'Org One',
    });
    setStore('permissions', { role: 'admin', matrix: undefined });
    setStore('network', { isAdmin: false });
    navDrawer.close();
    navigate.mockReset();
  });

  afterEach(() => {
    cleanup();
    navDrawer.close();
    window.matchMedia = originalMatchMedia;
    document.body.style.overflow = '';
  });

  it('provides an organization-scoped home link', () => {
    mockViewport(PHONE);
    renderPanel();
    expect(
      screen.getByRole('link', { name: 'dashboard.home.title', hidden: true })
    ).toHaveAttribute('href', '/org/org-1');
  });

  it('searches and switches organizations from the selector', async () => {
    mockViewport(DESKTOP);
    setStore('organizations', {
      data: [
        { id: 'org-1', name: 'Org One' },
        { id: 'org-2', name: 'Acme Signage' },
        { id: 'org-3', name: 'Other Corp' },
      ].map((org) => ({
        ...org,
        created_at: '2024-01-01T00:00:00Z',
        updated_at: '2024-01-01T00:00:00Z',
      })),
      selectedId: 'org-1',
      selectedName: 'Org One',
    });
    renderPanel();

    fireEvent.click(document.getElementById('organization-selector-trigger')!);
    await screen.findByRole('option', { name: 'Acme Signage' });
    expect(screen.getAllByRole('option')).toHaveLength(3);

    fireEvent.input(document.getElementById('organization-selector')!, {
      target: { value: 'acme' },
    });
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(1));

    fireEvent.click(screen.getByRole('option', { name: 'Acme Signage' }));
    expect(navigate).toHaveBeenCalledWith('/org/org-2/channels');
  });

  it('maps viewport queries to layout modes', () => {
    expect(navModeFor(true, true)).toBe('drawer');
    expect(navModeFor(false, true)).toBe('rail');
    expect(navModeFor(false, false)).toBe('static');
  });

  it('is a static panel on desktop and ignores the drawer state', () => {
    mockViewport(DESKTOP);
    renderPanel();
    expect(panel()).toHaveAttribute('data-mode', 'static');
    expect(panel()).toHaveAttribute('aria-label', 'sidebar.navigation');

    navDrawer.open();
    expect(navDrawer.isOpen()).toBe(false);
    expect(panel()).not.toHaveAttribute('role');
    expect(screen.queryByTestId('sidepanel-backdrop')).toBeNull();
  });

  it('is an icon rail on landscape tablets that expands into a drawer', () => {
    mockViewport(TABLET_LANDSCAPE);
    renderPanel();
    expect(panel()).toHaveAttribute('data-mode', 'rail');
    expect(panel()).not.toHaveClass('is-open');
    // Rail items keep their label as tooltip.
    expect(screen.getByText('sidebar.channels').closest('a')).toHaveAttribute(
      'title',
      'sidebar.channels'
    );

    navDrawer.open();
    expect(panel()).toHaveClass('is-open');
    expect(panel()).toHaveAttribute('role', 'dialog');
  });

  it.each([
    ['phone', PHONE],
    ['portrait tablet', TABLET_PORTRAIT],
  ])('is an off-canvas drawer on a %s', (_, viewport) => {
    mockViewport(viewport);
    renderPanel();
    expect(panel()).toHaveAttribute('data-mode', 'drawer');
    expect(panel()).not.toHaveClass('is-open');
    expect(screen.queryByTestId('sidepanel-backdrop')).toBeNull();
  });

  it('opens as a modal dialog, locks scrolling and focuses the drawer', () => {
    mockViewport(PHONE);
    renderPanel();
    const opener = screen.getByTestId('opener');
    opener.focus();

    navDrawer.open();
    expect(panel()).toHaveClass('is-open');
    expect(panel()).toHaveAttribute('role', 'dialog');
    expect(panel()).toHaveAttribute('aria-modal', 'true');
    expect(screen.getByTestId('sidepanel-backdrop')).toBeInTheDocument();
    expect(document.body.style.overflow).toBe('hidden');
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'common.close' })
    );

    navDrawer.close();
    expect(document.body.style.overflow).toBe('');
    // Focus returns to the element that opened the drawer.
    expect(document.activeElement).toBe(opener);
  });

  it('closes on Escape, backdrop tap and the close button', () => {
    mockViewport(PHONE);
    renderPanel();

    navDrawer.open();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(navDrawer.isOpen()).toBe(false);

    navDrawer.open();
    fireEvent.click(screen.getByTestId('sidepanel-backdrop'));
    expect(navDrawer.isOpen()).toBe(false);

    navDrawer.open();
    fireEvent.click(screen.getByRole('button', { name: 'common.close' }));
    expect(navDrawer.isOpen()).toBe(false);
  });

  it('keeps the drawer open when a nested control handles Escape', () => {
    mockViewport(PHONE);
    renderPanel();
    navDrawer.open();

    const nestedControl = document.createElement('button');
    nestedControl.addEventListener('keydown', (event) =>
      event.preventDefault()
    );
    panel().append(nestedControl);
    fireEvent.keyDown(nestedControl, { key: 'Escape' });

    expect(navDrawer.isOpen()).toBe(true);
    nestedControl.remove();
  });

  it('closes on navigation', () => {
    mockViewport(PHONE);
    renderPanel();
    navDrawer.open();
    setPathname('/org/org-1/teams');
    expect(navDrawer.isOpen()).toBe(false);
    expect(panel()).not.toHaveClass('is-open');
  });

  it('closes when the viewport grows to the desktop layout', () => {
    const viewport = mockViewport(PHONE);
    renderPanel();
    navDrawer.open();
    viewport.resize(DESKTOP);
    expect(panel()).toHaveAttribute('data-mode', 'static');
    expect(navDrawer.isOpen()).toBe(false);
  });

  it('traps focus inside the open drawer', () => {
    mockViewport(PHONE);
    renderPanel();
    navDrawer.open();

    const focusables = Array.from(
      panel().querySelectorAll<HTMLElement>('a[href], button:not([disabled])')
    );
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    expect(first).toBe(screen.getByRole('button', { name: 'common.close' }));

    last.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(first);

    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last);

    // Focus that escaped the drawer is pulled back in.
    screen.getByTestId('opener').focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(first);

    // Tabbing between inner items is left to the browser.
    first.focus();
    const event = new KeyboardEvent('keydown', {
      key: 'Tab',
      cancelable: true,
    });
    document.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });

  it('suspends the drawer focus trap while a modal is present', () => {
    mockViewport(PHONE);
    renderPanel();
    navDrawer.open();

    const overlay = document.createElement('div');
    overlay.dataset.modalOverlay = '';
    const modalClose = document.createElement('button');
    overlay.append(modalClose);
    document.body.append(overlay);
    modalClose.focus();

    const event = new KeyboardEvent('keydown', {
      key: 'Tab',
      cancelable: true,
    });
    document.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(modalClose);
    overlay.remove();
  });

  it('keeps focus in the organization picker sheet inside the drawer', async () => {
    mockViewport(PHONE);
    renderPanel();
    navDrawer.open();

    fireEvent.click(document.getElementById('organization-selector-trigger')!);
    const sheet = await waitFor(() => {
      const element = document.querySelector<HTMLElement>(
        '[data-combobox-sheet]'
      );
      expect(element).not.toBeNull();
      return element!;
    });
    expect(panel().contains(sheet)).toBe(false);

    const search = sheet.querySelector<HTMLInputElement>(
      '#organization-selector'
    )!;
    search.focus();
    fireEvent.keyDown(search, { key: 'Tab', shiftKey: true });

    expect(sheet.contains(document.activeElement)).toBe(true);
    expect(panel().contains(document.activeElement)).toBe(false);
  });

  it('preserves the original opener when the viewport changes while open', () => {
    const viewport = mockViewport(PHONE);
    renderPanel();
    const opener = screen.getByTestId('opener');
    opener.focus();
    navDrawer.open();

    viewport.resize(TABLET_LANDSCAPE);
    expect(panel()).toHaveAttribute('data-mode', 'rail');
    expect(panel()).toHaveClass('is-open');
    navDrawer.close();

    expect(document.activeElement).toBe(opener);
  });

  it('registers itself so the top bar can show the menu button', () => {
    mockViewport(PHONE);
    expect(navDrawer.isAvailable()).toBe(false);
    const { unmount } = renderPanel();
    expect(navDrawer.isAvailable()).toBe(true);
    navDrawer.open();
    unmount();
    expect(navDrawer.isAvailable()).toBe(false);
    expect(navDrawer.isOpen()).toBe(false);
  });

  it('keeps organization-scoped links', () => {
    mockViewport(PHONE);
    renderPanel();
    expect(screen.getByText('sidebar.teams').closest('a')).toHaveAttribute(
      'href',
      '/org/org-1/teams'
    );
  });

  it('disables organization links when no organization is selected', () => {
    mockViewport(PHONE);
    setStore('organizations', {
      data: [],
      selectedId: undefined,
      selectedName: undefined,
    });
    setStore('network', { isAdmin: true });
    renderPanel(new AddOnTree(addons));

    for (const text of [
      'sidebar.organization',
      'sidebar.channels',
      'sidebar.teams',
      'Devices',
      'Help',
    ]) {
      expect(
        screen.getByText(text).closest('[aria-disabled="true"]')
      ).toHaveAttribute('title', 'sidebar.requiresOrganization');
      expect(screen.getByText(text).closest('a')).toBeNull();
    }

    expect(screen.getByText('common.settings').closest('a')).toHaveAttribute(
      'href',
      '/settings'
    );
    expect(
      screen.getByText('sidebar.networkOrganizations').closest('a')
    ).toHaveAttribute('href', '/network/organizations');
    expect(screen.getByText('Billing').closest('a')).toHaveAttribute(
      'href',
      '/network/billing'
    );
    expect(document.querySelector('#organization-selector')).toBeNull();
  });

  it('shows network managers only the network organizations', () => {
    setStore('network', { isAdmin: false, role: 'manager' });
    renderPanel(new AddOnTree(addons));

    expect(screen.getByText('sidebar.network').closest('a')).toHaveAttribute(
      'href',
      '/network/organizations'
    );
    for (const text of [
      'sidebar.networkSettings',
      'sidebar.networkUsers',
      'sidebar.networkWidgets',
      'Billing',
    ]) {
      expect(screen.queryByText(text)).toBeNull();
    }
  });

  it('hides the network section from network members', () => {
    setStore('network', { isAdmin: false, role: 'member' });
    renderPanel(new AddOnTree(addons));

    expect(screen.queryByText('sidebar.network')).toBeNull();
  });

  it('shows role-restricted add-ons only to the roles they list', () => {
    mockViewport(DESKTOP);
    const invoices = {
      ...addon('Invoices', 'sidepanel.bottom.invoices', '/invoices'),
      organization_roles: ['admin', 'accountant'],
    };
    const tree = () => new AddOnTree([...addons, invoices]);

    setStore('permissions', { role: 'member', matrix: undefined });
    renderPanel(tree());
    expect(screen.queryByText('Invoices')).toBeNull();
    expect(screen.getByText('Help')).toBeInTheDocument();
    cleanup();

    setStore('permissions', { role: 'accountant', matrix: undefined });
    renderPanel(tree());
    expect(screen.getByText('Invoices').closest('a')).toHaveAttribute(
      'href',
      '/org/org-1/invoices'
    );
  });

  it('does not filter network add-ons by the organization role', () => {
    mockViewport(DESKTOP);
    const networkBilling = {
      ...addon('Network billing', 'network.billing', '/billing'),
      organization_roles: ['admin'],
    };
    setStore('network', { isAdmin: true });
    setStore('permissions', { role: undefined, matrix: undefined });
    renderPanel(new AddOnTree([networkBilling]));

    expect(screen.getByText('Network billing').closest('a')).toHaveAttribute(
      'href',
      '/network/billing'
    );
  });
});

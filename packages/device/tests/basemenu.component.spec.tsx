/* oxlint-disable no-unused-expressions */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, fireEvent } from '@solidjs/testing-library';
import '@testing-library/jest-dom';
import { createSignal } from 'solid-js';
import { BaseMenu, MenuEntry } from '../src/components/basemenu.component';

describe('BaseMenu component', () => {
  let mockEntries: MenuEntry[] = [];
  beforeEach(() => {
    mockEntries = [
      { name: 'Action Item', id: 'action1', type: 'action', action: vi.fn() },
      {
        name: 'Checkbox Item',
        id: 'checkbox1',
        type: 'checkbox',
        state: false,
        action: vi.fn(),
      },
      {
        name: 'Submenu Item',
        id: 'submenu1',
        type: 'submenu',
        action: vi.fn(),
        children: [
          {
            name: 'Sub Action',
            id: 'subaction1',
            type: 'action',
            action: vi.fn(),
          },
          {
            name: 'Sub Checkbox',
            id: 'checkbox2',
            type: 'checkbox',
            state: true,
            action: vi.fn(),
          },
        ],
      },
    ];
  });

  it('draws submenu arrows without font glyphs', () => {
    const { getByText } = render(() => (
      <BaseMenu header={<div>Menu Header</div>} entries={mockEntries} />
    ));
    fireEvent.click(window);

    // Rows are rebuilt when a submenu opens: look the header up each time.
    const arrow = () => getByText('Submenu Item').querySelector('svg')!;
    // Some players' fonts have no "▶" and showed an empty box.
    expect(getByText('Submenu Item').textContent).not.toMatch(/[▶▼]/);
    expect(arrow().getAttribute('data-expanded')).toBe('false');

    fireEvent.click(getByText('Submenu Item'));
    expect(getByText('Sub Action')).toBeInTheDocument();
    expect(arrow().getAttribute('data-expanded')).toBe('true');
  });

  it('shows menu on click', () => {
    const { queryByRole } = render(() => (
      <BaseMenu header={<div>Menu Header</div>} entries={mockEntries} />
    ));
    const menu = queryByRole('menu');

    // Initially, the menu should be hidden
    expect(menu).not.toBeInTheDocument();

    // Simulate an event that shows the menu
    fireEvent.click(window);
    expect(queryByRole('menu')).toBeVisible();
  });

  it('shows menu on touch', () => {
    const { queryByRole } = render(() => (
      <BaseMenu header={<div>Menu Header</div>} entries={mockEntries} />
    ));
    const menu = queryByRole('menu');

    // Initially, the menu should be hidden
    expect(menu).not.toBeInTheDocument();

    // Simulate an event that shows the menu
    fireEvent.touchStart(window);
    expect(queryByRole('menu')).toBeVisible();
  });

  it('shows menu on key press', () => {
    const { queryByRole } = render(() => (
      <BaseMenu header={<div>Menu Header</div>} entries={mockEntries} />
    ));
    const menu = queryByRole('menu');

    // Initially, the menu should be hidden
    expect(menu).not.toBeInTheDocument();

    // Simulate an event that shows the menu
    fireEvent.keyDown(window, {
      key: 'Enter',
      code: 'Enter',
      charCode: 13,
      keyCode: 13,
    });
    expect(queryByRole('menu')).toBeVisible();

    // Simulate an event that hides the menu
    fireEvent.keyDown(window, {
      key: 'Escape',
      code: 'Escape',
      charCode: 27,
      keyCode: 27,
    });
    expect(queryByRole('menu')).not.toBeInTheDocument();
  });

  it('hides the menu with the LG webOS remote Back key', () => {
    const { queryByRole } = render(() => (
      <BaseMenu header={<div>Menu Header</div>} entries={mockEntries} />
    ));

    fireEvent.keyDown(window, { keyCode: 13 });
    expect(queryByRole('menu')).toBeVisible();

    fireEvent.keyDown(window, { keyCode: 461 });
    expect(queryByRole('menu')).not.toBeInTheDocument();
  });

  it('hides the menu with the Samsung Tizen remote Return key', () => {
    const { queryByRole } = render(() => (
      <BaseMenu header={<div>Menu Header</div>} entries={mockEntries} />
    ));

    fireEvent.keyDown(window, { keyCode: 13 });
    expect(queryByRole('menu')).toBeVisible();

    fireEvent.keyDown(window, { keyCode: 10009 });
    expect(queryByRole('menu')).not.toBeInTheDocument();
  });

  it('renders with provided header and entries', () => {
    const { queryByText } = render(() => (
      <BaseMenu header={<div>Menu Header</div>} entries={mockEntries} />
    ));

    // Simulate an event that shows the menu
    fireEvent.click(window);

    expect(queryByText('Menu Header')).to.exist;
    expect(queryByText('Action Item')).to.exist;
    expect(queryByText('Sub Action')).to.not.exist;
  });

  it('responds to keyboard interactions', () => {
    const { queryByRole, queryByText } = render(() => (
      <BaseMenu header={<div>Menu Header</div>} entries={mockEntries} />
    ));
    const menu = queryByRole('menu');

    // Simulate an event that shows the menu
    fireEvent.keyDown(window, {
      key: 'Enter',
      code: 'Enter',
      charCode: 13,
      keyCode: 13,
    });
    expect(queryByRole('menu')).toBeVisible();

    // Simulate keyboard interactions
    fireEvent.keyDown(window, {
      key: 'ArrowDown',
      code: 'ArrowDown',
      keyCode: 40,
      charCode: 40,
    });
    fireEvent.keyDown(window, {
      key: 'Enter',
      code: 'Enter',
      charCode: 13,
      keyCode: 13,
    });

    // First checkbox should have been toggled from false to true
    expect(mockEntries[1].action).toHaveBeenCalledWith(true);

    fireEvent.keyDown(window, {
      key: 'ArrowDown',
      code: 'ArrowDown',
      keyCode: 40,
      charCode: 40,
    });
    fireEvent.keyDown(window, {
      key: 'Enter',
      code: 'Enter',
      charCode: 13,
      keyCode: 13,
    });

    // Submenu should have been opened
    expect(mockEntries[2].action).toHaveBeenCalled();
    expect(queryByText('Sub Action')).to.exist;

    // Simulate keyboard interactions within submenu
    fireEvent.keyDown(window, {
      key: 'ArrowDown',
      code: 'ArrowDown',
      keyCode: 40,
      charCode: 40,
    });
    fireEvent.keyDown(window, {
      key: 'Enter',
      code: 'Enter',
      charCode: 13,
      keyCode: 13,
    });

    // Submenu action should have been called
    expect(mockEntries[2].children[0].action).toHaveBeenCalled();

    fireEvent.keyDown(window, {
      key: 'ArrowDown',
      code: 'ArrowDown',
      keyCode: 40,
      charCode: 40,
    });
    fireEvent.keyDown(window, {
      key: 'Enter',
      code: 'Enter',
      charCode: 13,
      keyCode: 13,
    });

    // Submenu checkbox should have been toggled from true to false
    expect(mockEntries[2].children[1].action).toHaveBeenCalledWith(false);
  });

  it('responds to mouse interactions', () => {
    const { queryByRole, queryByText } = render(() => (
      <BaseMenu header={<div>Menu Header</div>} entries={mockEntries} />
    ));
    const menu = queryByRole('menu');

    // Simulate an event that shows the menu
    fireEvent.click(window);
    expect(queryByRole('menu')).toBeVisible();

    // Simulate mouse interactions
    fireEvent.click(queryByText(/Submenu Item/));
    expect(mockEntries[2].action).toHaveBeenCalled();
    expect(queryByText('Sub Action')).to.exist;
    expect(mockEntries[2].children[0].action).not.toHaveBeenCalled();
    fireEvent.click(queryByText('Sub Action'));
    expect(mockEntries[2].children[0].action).toHaveBeenCalled();
  });

  it('hides menu after timeout', () => {
    vi.useFakeTimers();
    const { queryByRole } = render(() => (
      <BaseMenu header={<div>Menu Header</div>} entries={mockEntries} />
    ));
    const menu = queryByRole('menu');

    // Simulate an event that shows the menu
    fireEvent.click(window);
    expect(queryByRole('menu')).toBeVisible();

    // Advance timers by the timeout duration
    vi.runAllTimers();

    // Assert the menu is no longer visible
    expect(queryByRole('menu')).not.toBeInTheDocument();
  });

  describe('rows that change while the menu is open', () => {
    const key = (keyCode: number) => fireEvent.keyDown(window, { keyCode });
    const action = (id: string, fn = vi.fn()) =>
      ({ id, name: id, type: 'action', action: fn }) as MenuEntry;

    it('keeps the selection on its row when rows are reordered', () => {
      const a = vi.fn();
      const b = vi.fn();
      const [entries, setEntries] = createSignal<MenuEntry[]>([
        action('A', a),
        action('B', b),
      ]);
      render(() => <BaseMenu header={<div />} entries={entries()} />);
      fireEvent.click(window);
      key(40); // select B

      setEntries([action('B', b), action('New'), action('A', a)]);
      key(13);
      expect(b).toHaveBeenCalledTimes(1);
      expect(a).not.toHaveBeenCalled();
    });

    it('falls back to the nearest row when the selected one disappears', () => {
      const last = vi.fn();
      const [entries, setEntries] = createSignal<MenuEntry[]>([
        action('A'),
        action('B'),
        action('C'),
      ]);
      render(() => <BaseMenu header={<div />} entries={entries()} />);
      fireEvent.click(window);
      key(40);
      key(40); // select C

      setEntries([action('A'), action('Last', last)]);
      expect(() => key(13)).not.toThrow();
      expect(last).toHaveBeenCalledTimes(1);

      setEntries([]);
      expect(() => {
        key(40);
        key(13);
      }).not.toThrow();
    });

    it('scrolls the selected row into view', () => {
      const scrollIntoView = vi.fn();
      Element.prototype.scrollIntoView = scrollIntoView;
      render(() => (
        <BaseMenu header={<div />} entries={[action('A'), action('B')]} />
      ));
      fireEvent.click(window);
      scrollIntoView.mockClear();
      key(40);
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
      expect(document.querySelector('li[data-selected]')).toHaveTextContent(
        'B'
      );
    });
  });

  it('stays open longer once a field has focus or input', () => {
    vi.useFakeTimers();
    const { getByRole, queryByRole } = render(() => (
      <BaseMenu
        header={<div />}
        entries={[{ id: 'name', type: 'input', name: 'Name', action: vi.fn() }]}
      />
    ));
    fireEvent.click(window);
    const input = getByRole('menu').querySelector('input')!;

    // Focus alone (no key press yet) starts the longer timeout.
    input.focus();
    vi.advanceTimersByTime(30_000);
    expect(queryByRole('menu')).toBeInTheDocument();

    // So does input without keydown (pasting, on-screen keyboards).
    vi.advanceTimersByTime(25_000);
    fireEvent.input(input, { target: { value: 'pasted' } });
    vi.advanceTimersByTime(30_000);
    expect(queryByRole('menu')).toBeInTheDocument();

    vi.advanceTimersByTime(31_000);
    expect(queryByRole('menu')).not.toBeInTheDocument();
    vi.useRealTimers();
  });

  describe('radio buttons', () => {
    let radioEntries: MenuEntry[];

    beforeEach(() => {
      radioEntries = [
        {
          name: 'Settings',
          id: 'settings',
          type: 'submenu',
          children: [
            {
              name: 'Server',
              id: 'server',
              type: 'submenu',
              children: [
                {
                  name: 'Production',
                  description: 'https://api.castmill.io',
                  groupId: 'base-url-group',
                  id: 'https://api.castmill.io',
                  type: 'radiobutton',
                  state: true,
                  action: vi.fn(),
                },
                {
                  name: 'Dev',
                  description: 'https://api.castmill.dev',
                  groupId: 'base-url-group',
                  id: 'https://api.castmill.dev',
                  type: 'radiobutton',
                  state: false,
                  action: vi.fn(),
                },
                {
                  name: 'Local',
                  description: 'http://localhost:4000',
                  groupId: 'base-url-group',
                  id: 'http://localhost:4000',
                  type: 'radiobutton',
                  state: false,
                  action: vi.fn(),
                },
              ],
            },
          ],
        },
      ];
    });

    it('renders radio button description when provided', () => {
      const { queryByText } = render(() => (
        <BaseMenu
          header={<div>Menu Header</div>}
          entries={radioEntries}
          footer={<div />}
        />
      ));

      // Show menu and expand submenus
      fireEvent.click(window);
      fireEvent.click(queryByText(/Settings/)!);
      fireEvent.click(queryByText(/Server/)!);

      // Check that server names are rendered
      expect(queryByText('Production')).to.exist;
      expect(queryByText('Dev')).to.exist;
      expect(queryByText('Local')).to.exist;

      // Check that descriptions (URLs) are rendered
      expect(queryByText('https://api.castmill.io')).to.exist;
      expect(queryByText('https://api.castmill.dev')).to.exist;
      expect(queryByText('http://localhost:4000')).to.exist;
    });

    it('does not render description when not provided', () => {
      const entriesWithoutDescription: MenuEntry[] = [
        {
          name: 'Option A',
          groupId: 'test-group',
          id: 'option-a',
          type: 'radiobutton',
          state: true,
          action: vi.fn(),
        },
        {
          name: 'Option B',
          groupId: 'test-group',
          id: 'option-b',
          type: 'radiobutton',
          state: false,
          action: vi.fn(),
        },
      ];

      const { queryByText, container } = render(() => (
        <BaseMenu
          header={<div>Menu Header</div>}
          entries={entriesWithoutDescription}
          footer={<div />}
        />
      ));

      fireEvent.click(window);

      expect(queryByText('Option A')).to.exist;
      expect(queryByText('Option B')).to.exist;

      // No description spans should be rendered
      const descriptionSpans = container.querySelectorAll(
        '[class*="radiobuttonDescription"]'
      );
      expect(descriptionSpans.length).toBe(0);
    });

    it('selects radio button and calls action with correct id', () => {
      const { queryByText } = render(() => (
        <BaseMenu
          header={<div>Menu Header</div>}
          entries={radioEntries}
          footer={<div />}
        />
      ));

      // Show menu and expand submenus
      fireEvent.click(window);
      fireEvent.click(queryByText(/Settings/)!);
      fireEvent.click(queryByText(/Server/)!);

      // Click the Dev radio button
      fireEvent.click(queryByText('Dev')!);

      const devEntry = (radioEntries[0] as any).children[0].children[1];
      expect(devEntry.action).toHaveBeenCalledWith('https://api.castmill.dev');
    });
  });
});

/** @jsxImportSource solid-js */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, fireEvent, screen, cleanup } from '@solidjs/testing-library';
import { ToolBar } from './toolbar';
import { FaSolidMagnifyingGlass } from 'solid-icons/fa';
import { createSignal } from 'solid-js';

// Mock Button component for mainAction
function MockButton({
  label,
  onClick,
}: {
  label: string;
  onClick: () => void;
}) {
  return (
    <button data-testid="main-action" onClick={onClick}>
      {label}
    </button>
  );
}

const initialFilters = [
  { key: 'active', name: 'Active', isActive: true },
  { key: 'inactive', name: 'Inactive', isActive: false },
];

describe('ToolBar Component', () => {
  afterEach(() => cleanup());

  it('renders title correctly', () => {
    render(() => <ToolBar title="Test Toolbar" />);
    expect(screen.getByText('Test Toolbar')).toBeInTheDocument();
  });

  it('renders the description under the title', () => {
    render(() => (
      <ToolBar title="Automations" description="Make displays react." />
    ));
    expect(screen.getByText('Make displays react.').tagName).toBe('P');
  });

  it('renders no description element without one', () => {
    const { container } = render(() => <ToolBar title="Devices" />);
    expect(container.querySelector('.toolbar-description')).toBeNull();
  });

  it('updates a reactive description', () => {
    const [description, setDescription] = createSignal('First description');
    render(() => <ToolBar title="Devices" description={description} />);
    expect(screen.getByText('First description')).toBeInTheDocument();
    setDescription('Updated description');
    expect(screen.getByText('Updated description')).toBeInTheDocument();
  });

  it('renders the search input correctly when onSearch is provided', () => {
    render(() => <ToolBar onSearch={() => {}} />);
    const searchInputs = screen.getAllByPlaceholderText('Search...');
    expect(searchInputs.length).toBe(1);
  });

  it('does not render the search input when onSearch is not provided', () => {
    render(() => <ToolBar />);
    expect(screen.queryByPlaceholderText('Search...')).not.toBeInTheDocument();
  });

  it('does not render the search input when hideSearch is true', () => {
    render(() => <ToolBar onSearch={() => {}} hideSearch={true} />);
    expect(screen.queryByPlaceholderText('Search...')).not.toBeInTheDocument();
  });

  it('triggers the onSearch callback with search text', async () => {
    const mockSearch = vi.fn();
    render(() => <ToolBar onSearch={mockSearch} />);
    const searchInput = screen.getByPlaceholderText('Search...');
    expect(searchInput).toBeInTheDocument();
    expect(searchInput).toHaveValue('');
    fireEvent.input(searchInput, { target: { value: 'Test Search' } });
    expect(searchInput).toHaveValue('Test Search');
    // We have a 300ms debounce on the search input, so we need to wait for it to trigger
    expect(mockSearch).not.toHaveBeenCalled();

    // wait for debounce
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(mockSearch).toHaveBeenCalled();
    expect(mockSearch).toHaveBeenCalledWith('Test Search');
  });

  it('renders a custom search placeholder when provided', () => {
    render(() => (
      <ToolBar onSearch={() => {}} searchPlaceholder="Find items" />
    ));
    expect(screen.getByPlaceholderText('Find items')).toBeInTheDocument();
  });

  it('uses empty string search placeholder when explicitly provided', () => {
    render(() => <ToolBar onSearch={() => {}} searchPlaceholder="" />);
    const searchInput = screen.getByRole('textbox');
    expect(searchInput).toHaveAttribute('placeholder', '');
  });

  it('renders action buttons and triggers them correctly', () => {
    const mockAction = vi.fn();
    render(() => (
      <ToolBar actions={<button onClick={mockAction}>Remove</button>} />
    ));

    const removeButton = screen.getByText('Remove');
    fireEvent.click(removeButton);
    expect(mockAction).toHaveBeenCalled();
  });

  it('renders and triggers the main action button', () => {
    const mockMainAction = vi.fn();
    render(() => (
      <ToolBar
        mainAction={<MockButton label="Add Device" onClick={mockMainAction} />}
      />
    ));
    const mainActionButton = screen.getByTestId('main-action');
    fireEvent.click(mainActionButton);
    expect(mockMainAction).toHaveBeenCalled();
  });
});

let mockOnFilterChange: any;
describe('ToolBar Filter Functionality', () => {
  beforeEach(() => {
    mockOnFilterChange = vi.fn();
    render(() => (
      <ToolBar filters={initialFilters} onFilterChange={mockOnFilterChange} />
    ));
  });

  afterEach(() => cleanup());

  it('renders all filters correctly', () => {
    expect(screen.getByText('Active')).toBeInTheDocument();
    expect(screen.getByText('Inactive')).toBeInTheDocument();
  });

  it('renders filter chips and toggles them correctly', async () => {
    const activeFilterCheckbox = screen.getByLabelText('Active', {
      selector: 'input',
    });
    expect(activeFilterCheckbox).toBeChecked();
    // The only active filter can't be turned off.
    await fireEvent.click(activeFilterCheckbox);
    expect(activeFilterCheckbox).toBeChecked();

    const inactiveFilterCheckbox = screen.getByLabelText('Inactive', {
      selector: 'input',
    });
    expect(inactiveFilterCheckbox).not.toBeChecked();
    await fireEvent.click(inactiveFilterCheckbox);
    expect(inactiveFilterCheckbox).toBeChecked();
  });

  it('should toggle filter state when clicked', async () => {
    const inactiveFilterCheckbox = screen.getByLabelText('Inactive');
    expect(inactiveFilterCheckbox).not.toBeChecked();
    await fireEvent.click(inactiveFilterCheckbox);
    expect(inactiveFilterCheckbox).toBeChecked();
  });

  it('should not allow all filters to be disabled', async () => {
    const activeFilterCheckbox = screen.getByLabelText('Active');
    expect(activeFilterCheckbox).toBeChecked();
    await fireEvent.click(activeFilterCheckbox); // Attempt to disable the only active filter

    expect(mockOnFilterChange).not.toHaveBeenCalled();
  });

  it('should allow all filters to be disabled when requireOneActiveFilter is false', async () => {
    cleanup();
    const mockOnFilterChange = vi.fn();
    render(() => (
      <ToolBar
        filters={initialFilters}
        onFilterChange={mockOnFilterChange}
        requireOneActiveFilter={false}
      />
    ));

    const activeFilterCheckbox = screen.getByLabelText('Active');
    expect(activeFilterCheckbox).toBeChecked();
    await fireEvent.click(activeFilterCheckbox); // Should now be allowed

    expect(mockOnFilterChange).toHaveBeenCalled();
    expect(mockOnFilterChange).toHaveBeenCalledWith(
      expect.arrayContaining([
        { key: 'active', name: 'Active', isActive: false },
        { key: 'inactive', name: 'Inactive', isActive: false },
      ])
    );
  });
});

describe('ToolBar Filter Change Functionality', () => {
  afterEach(() => cleanup());

  it('should call onFilterChange callback when a filter is toggled', async () => {
    const mockOnFilterChange = vi.fn();
    render(() => (
      <ToolBar filters={initialFilters} onFilterChange={mockOnFilterChange} />
    ));

    const inactiveFilterCheckbox = screen.getByLabelText('Inactive');
    await fireEvent.click(inactiveFilterCheckbox);

    expect(mockOnFilterChange).toHaveBeenCalled();
    expect(mockOnFilterChange).toHaveBeenCalledWith(
      expect.arrayContaining([
        { key: 'active', name: 'Active', isActive: true },
        { key: 'inactive', name: 'Inactive', isActive: true }, // Check that the state has changed
      ])
    );
  });
});

describe('ToolBar responsive layout', () => {
  const stubMatchMedia = (matches: boolean) =>
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({
        matches,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }))
    );

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('shows filters inline without a toggle on wide screens', () => {
    stubMatchMedia(false);
    render(() => (
      <ToolBar
        filters={initialFilters}
        actions={<span>Team filter</span>}
        mainAction={<MockButton label="Add" onClick={() => {}} />}
      />
    ));
    expect(screen.queryByRole('button', { name: 'Filters' })).toBeNull();
    expect(screen.getByTestId('toolbar-filters').className).not.toContain(
      'collapsed'
    );
  });

  it('collapses filters and actions behind a toggle on phones', async () => {
    stubMatchMedia(true);
    const { container } = render(() => (
      <ToolBar
        onSearch={() => {}}
        filters={initialFilters}
        actions={<span>Team filter</span>}
        mainAction={<MockButton label="Add" onClick={() => {}} />}
        filtersLabel={() => 'Filtres'}
      />
    ));

    expect(container.querySelector('.toolbar-row')).toHaveClass('compact');
    // The primary action stays visible.
    expect(screen.getByTestId('main-action')).toBeInTheDocument();

    const toggle = screen.getByRole('button', { name: 'Filtres' });
    const panel = screen.getByTestId('toolbar-filters');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveAttribute('aria-controls', panel.id);
    expect(panel).toHaveClass('collapsed');
    // Filters stay mounted so their state is preserved.
    expect(screen.getByText('Team filter')).toBeInTheDocument();

    await fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(panel).not.toHaveClass('collapsed');

    await fireEvent.click(toggle);
    expect(panel).toHaveClass('collapsed');
  });

  it('uses the default label and skips the toggle when nothing can collapse', () => {
    stubMatchMedia(true);
    render(() => <ToolBar filters={initialFilters} />);
    expect(screen.getByRole('button', { name: 'Filters' })).toBeInTheDocument();
    cleanup();

    render(() => (
      <ToolBar
        onSearch={() => {}}
        mainAction={<MockButton label="Add" onClick={() => {}} />}
      />
    ));
    expect(screen.queryByRole('button', { name: 'Filters' })).toBeNull();
    expect(screen.queryByTestId('toolbar-filters')).toBeNull();
  });
});

describe('ToolBar filter chips', () => {
  afterEach(() => cleanup());

  it('groups the filters as chips under the filters label', () => {
    render(() => (
      <ToolBar
        filters={initialFilters}
        onFilterChange={() => {}}
        filtersLabel="Filtros"
      />
    ));
    const group = screen.getByRole('group', { name: 'Filtros' });
    const chips = group.querySelectorAll('.castmill-filter-chip');
    expect(chips).toHaveLength(2);
    expect(chips[0]).toHaveClass('active');
    expect(chips[1]).not.toHaveClass('active');
  });

  it('disables only the last active chip', () => {
    render(() => (
      <ToolBar filters={initialFilters} onFilterChange={() => {}} />
    ));
    expect(screen.getByRole('checkbox', { name: 'Active' })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: 'Inactive' })).toBeEnabled();
  });
});

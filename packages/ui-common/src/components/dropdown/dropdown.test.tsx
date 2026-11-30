/** @jsxImportSource solid-js */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@solidjs/testing-library';
import { createSignal } from 'solid-js';
import { Dropdown } from './dropdown';

afterEach(() => {
  cleanup();
});

// Define a sample props to use in tests
const sampleProps = {
  label: 'Test Dropdown',
  items: [
    { value: '1', name: 'Option 1' },
    { value: '2', name: 'Option 2' },
    { value: '3', name: 'Option 3' },
  ],
  onSelectChange: vi.fn(),
};

describe('Dropdown Component', () => {
  it('renders correctly with props', async () => {
    render(() => <Dropdown {...sampleProps} />);

    // Check if the label is rendered correctly
    expect(screen.getByText(sampleProps.label)).toBeInTheDocument();

    // Check if all options are rendered
    const options = screen.getAllByRole('option');
    expect(options).toHaveLength(sampleProps.items.length);

    // Check if options contain correct values and names
    sampleProps.items.forEach((item, index) => {
      expect(options[index]).toHaveTextContent(item.name);
      expect(options[index]).toHaveValue(item.value);
    });
  });

  it('supports placeholder state and emits null selection', async () => {
    const handleChange = vi.fn();
    const { container } = render(() => (
      <Dropdown
        {...sampleProps}
        placeholder="Select"
        defaultValue={null}
        onSelectChange={handleChange}
      />
    ));

    const select = container.querySelector('select') as HTMLSelectElement;
    expect(select).toHaveClass('is-placeholder');
    expect(select).toHaveValue('');

    fireEvent.change(select, { target: { value: '2' } });
    expect(handleChange).toHaveBeenCalledWith('2', 'Option 2');
  });

  it('keeps showing the selected value when the items are reloaded', () => {
    const [items, setItems] = createSignal(sampleProps.items);

    render(() => (
      <Dropdown
        label="Organizations"
        items={items()}
        value="2"
        onSelectChange={vi.fn()}
      />
    ));

    const select = screen.getByRole('combobox') as HTMLSelectElement;
    expect(select.value).toBe('2');

    // E.g. the organizations are fetched again: same values, new objects.
    setItems(sampleProps.items.map((item) => ({ ...item })));

    expect(select.value).toBe('2');
  });

  it('follows a new value after the items are reloaded', () => {
    const [items, setItems] = createSignal(sampleProps.items);
    const [value, setValue] = createSignal('1');

    render(() => (
      <Dropdown
        label="Organizations"
        items={items()}
        value={value()}
        onSelectChange={vi.fn()}
      />
    ));

    const select = screen.getByRole('combobox') as HTMLSelectElement;
    setItems(sampleProps.items.map((item) => ({ ...item })));
    setValue('3');

    expect(select.value).toBe('3');
  });

  it('opens the list when the label or padding of the box is clicked', () => {
    const showPicker = vi.fn();
    const proto = HTMLSelectElement.prototype as { showPicker?: () => void };
    const original = proto.showPicker;
    proto.showPicker = showPicker;
    try {
      const { container, unmount } = render(() => (
        <Dropdown {...sampleProps} />
      ));
      const select = screen.getByRole('combobox');
      fireEvent.click(screen.getByText(sampleProps.label));
      expect(showPicker).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(select);

      fireEvent.click(container.querySelector('.castmill-dropdown')!);
      expect(showPicker).toHaveBeenCalledTimes(2);

      // The select opens natively; don't open it a second time.
      fireEvent.click(select);
      expect(showPicker).toHaveBeenCalledTimes(2);
      unmount();

      render(() => <Dropdown {...sampleProps} disabled />);
      fireEvent.click(screen.getByText(sampleProps.label));
      expect(showPicker).toHaveBeenCalledTimes(2);
    } finally {
      proto.showPicker = original;
    }
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@solidjs/testing-library';
import { compile } from 'sass';

import { UnitInput } from './unit-input';
import { THEMES, colorLiterals, setTheme } from '../../testing/theme';
import { mockMatchMedia } from '../../testing/match-media';

const renderInput = (props: Partial<Parameters<typeof UnitInput>[0]> = {}) => {
  const onChange = vi.fn();
  render(() => (
    <UnitInput
      label="Width"
      value={2}
      unit="em"
      onChange={onChange}
      {...props}
    />
  ));
  return {
    onChange,
    input: screen.getByLabelText('Width') as HTMLInputElement,
  };
};

describe('UnitInput', () => {
  afterEach(() => cleanup());

  it('commits a typed value on Enter and blur, clamped and rounded', () => {
    const { onChange, input } = renderInput({ max: 10, precision: 1 });
    expect(input.value).toBe('2');

    fireEvent.input(input, { target: { value: '3,25' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenLastCalledWith(3.3, 'em');

    input.value = '40';
    fireEvent.blur(input);
    expect(onChange).toHaveBeenLastCalledWith(10, 'em');
    expect(input.value).toBe('10');
  });

  it('restores the value for invalid text or Escape', () => {
    const { onChange, input } = renderInput();
    input.value = 'wide';
    fireEvent.blur(input);
    expect(input.value).toBe('2');
    input.value = '5';
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input.value).toBe('2');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('steps with the arrow keys (×10 with Shift)', () => {
    const { onChange, input } = renderInput({ step: 0.5, min: 0 });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(onChange).toHaveBeenLastCalledWith(2.5, 'em');
    fireEvent.keyDown(input, { key: 'ArrowDown', shiftKey: true });
    expect(onChange).toHaveBeenLastCalledWith(0, 'em');
  });

  it('converts the value when the unit changes', () => {
    const { onChange } = renderInput({
      units: ['em', '%'],
      unitLabel: 'Unit',
      context: { fontSize: 10, percentBase: 400 },
    });
    fireEvent.change(screen.getByLabelText('Unit'), {
      target: { value: '%' },
    });
    expect(onChange).toHaveBeenLastCalledWith(5, '%');
  });

  it('keeps the number for units that do not convert', () => {
    const { onChange } = renderInput({ units: ['em', '%'], unitLabel: 'Unit' });
    fireEvent.change(screen.getByLabelText('Unit'), {
      target: { value: '%' },
    });
    expect(onChange).toHaveBeenLastCalledWith(2, '%');
  });

  it('shows a single unit as text, with a custom label', () => {
    renderInput({ unit: 's', value: 1.5, unitText: () => 'sec' });
    expect(screen.getByText('sec')).toBeInTheDocument();
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('follows value changes while not focused', async () => {
    const { createSignal } = await import('solid-js');
    const [value, setValue] = createSignal<number | undefined>(1);
    render(() => (
      <UnitInput label="Size" value={value()} unit="em" onChange={() => {}} />
    ));
    const input = screen.getByLabelText('Size') as HTMLInputElement;
    setValue(4.5);
    expect(input.value).toBe('4.5');
    setValue(undefined);
    expect(input.value).toBe('');
  });

  it.each(THEMES)('renders on phones with touch in the %s theme', (theme) => {
    setTheme(theme);
    const media = mockMatchMedia((query) =>
      /pointer: coarse|max-width/.test(query)
    );
    try {
      const { input } = renderInput({ units: ['em', '%'], unitLabel: 'Unit' });
      expect(input.getAttribute('inputmode')).toBe('decimal');
    } finally {
      media.restore();
    }
  });

  it('takes every colour from theme tokens', () => {
    // Paths are relative to the package (the test runner's directory).
    const css = compile('src/components/unit-input/unit-input.module.scss').css;
    expect(colorLiterals(css)).toEqual([]);
    // Touch targets on coarse pointers.
    expect(css).toMatch(/pointer: coarse[^}]*min-height: 2\.75em/);
  });
});

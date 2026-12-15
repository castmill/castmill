/** @jsxImportSource solid-js */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, fireEvent, cleanup, screen } from '@solidjs/testing-library';

import { StyledInput } from './styled-input'; // Ensure correct import path

describe('StyledInput Component', () => {
  afterEach(() => cleanup()); // Clean up after each test

  it('renders correctly with default props', () => {
    const mockOnInput = vi.fn();
    render(() => (
      <StyledInput id="test-input" value="" onInput={mockOnInput} />
    ));
    const input = screen.getByRole('textbox') as HTMLInputElement;
    expect(input).toHaveAttribute('type', 'text');
    expect(input).toHaveAttribute('id', 'test-input');
    expect(input.value).toBe('');
  });

  it('updates on user input', () => {
    const mockOnInput = vi.fn();
    render(() => (
      <StyledInput id="test-input" value="Hello" onInput={mockOnInput} />
    ));
    const input = screen.getByRole('textbox');
    fireEvent.input(input, { target: { value: 'Hello World' } });
    expect(mockOnInput).toHaveBeenCalledWith('Hello World');
  });

  it('is disabled when the disabled prop is true', () => {
    const mockOnInput = vi.fn();
    render(() => (
      <StyledInput
        id="test-input"
        value="Hello"
        onInput={mockOnInput}
        disabled={true}
      />
    ));
    const input = screen.getByRole('textbox');
    expect(input).toBeDisabled();
  });

  it('renders with the specified placeholder and type', () => {
    const mockOnInput = vi.fn();
    render(() => (
      <StyledInput
        id="test-input"
        type="email"
        placeholder="Enter your email"
        value=""
        onInput={mockOnInput}
      />
    ));
    const input = screen.getByPlaceholderText('Enter your email');
    expect(input).toHaveAttribute('type', 'email');
  });

  it('renders a serialized false boolean value as unchecked', () => {
    const mockOnInput = vi.fn();
    render(() => (
      <StyledInput
        id="test-input"
        type="boolean"
        value="false"
        onInput={mockOnInput}
      />
    ));

    expect(screen.getByRole('checkbox')).not.toBeChecked();
  });

  it('renders a serialized true boolean value as checked', () => {
    const mockOnInput = vi.fn();
    render(() => (
      <StyledInput
        id="test-input"
        type="boolean"
        value="true"
        onInput={mockOnInput}
      />
    ));

    expect(screen.getByRole('checkbox')).toBeChecked();
  });

  it('renders and updates a multiline input', () => {
    const onInput = vi.fn();
    render(() => (
      <StyledInput
        id="notes"
        type="textarea"
        value="one"
        rows={3}
        placeholder="Notes"
        onInput={onInput}
      />
    ));

    const input = screen.getByPlaceholderText('Notes') as HTMLTextAreaElement;
    expect(input.tagName).toBe('TEXTAREA');
    expect(input.rows).toBe(3);
    fireEvent.input(input, { target: { value: 'one\ntwo' } });
    expect(onInput).toHaveBeenCalledWith('one\ntwo');
  });

  it('preserves numeric input as text when requested and keeps the default numeric behavior', () => {
    const rawInput = vi.fn();
    const numericInput = vi.fn();
    render(() => (
      <>
        <StyledInput
          id="raw"
          type="number"
          value=""
          step="any"
          parseNumber={false}
          onInput={rawInput}
        />
        <StyledInput
          id="number"
          type="number"
          value={0}
          onInput={numericInput}
        />
      </>
    ));

    const [raw, number] = screen.getAllByRole('spinbutton');
    expect(raw).toHaveAttribute('step', 'any');
    fireEvent.input(raw, { target: { value: '2.5' } });
    expect(rawInput).toHaveBeenCalledWith('2.5');
    fireEvent.input(raw, { target: { value: '' } });
    expect(rawInput).toHaveBeenCalledWith('');
    fireEvent.input(number, { target: { value: '2.5' } });
    expect(numericInput).toHaveBeenCalledWith(2.5);
  });

  describe('transform', () => {
    const upcase = (v: string) => v.toUpperCase();
    const pincode = (v: string) => v.replace(/\s/g, '').toUpperCase();

    // Types into the field the way a browser does: the value and the caret
    // change first, then the input event fires.
    const type = (input: HTMLInputElement, value: string, caret: number) => {
      input.value = value;
      input.setSelectionRange(caret, caret);
      fireEvent.input(input);
    };

    it('shows the transformed text and keeps the caret in place', () => {
      const onInput = vi.fn();
      render(() => (
        <StyledInput id="code" value="" onInput={onInput} transform={upcase} />
      ));
      const input = screen.getByRole('textbox') as HTMLInputElement;

      type(input, 'abxcd', 3);

      expect(input.value).toBe('ABXCD');
      expect(input.selectionStart).toBe(3);
      expect(onInput).toHaveBeenCalledWith('ABXCD');
    });

    it('removes text the transform drops, even if the value is unchanged', () => {
      const onInput = vi.fn();
      render(() => (
        <StyledInput
          id="code"
          value="ABCD"
          onInput={onInput}
          transform={pincode}
        />
      ));
      const input = screen.getByRole('textbox') as HTMLInputElement;

      type(input, 'AB CD', 3);

      expect(input.value).toBe('ABCD');
      expect(input.selectionStart).toBe(2);
      expect(onInput).toHaveBeenCalledWith('ABCD');
    });

    it('waits for an IME composition to end before transforming', () => {
      const onInput = vi.fn();
      render(() => (
        <StyledInput id="code" value="" onInput={onInput} transform={upcase} />
      ));
      const input = screen.getByRole('textbox') as HTMLInputElement;

      fireEvent.compositionStart(input);
      input.value = 'ab';
      input.setSelectionRange(2, 2);
      fireEvent.input(input, { isComposing: true });

      // Untouched while composing.
      expect(input.value).toBe('ab');
      expect(onInput).toHaveBeenLastCalledWith('ab');

      fireEvent.compositionEnd(input);

      expect(input.value).toBe('AB');
      expect(input.selectionStart).toBe(2);
      expect(onInput).toHaveBeenLastCalledWith('AB');
    });

    it('leaves the text as typed without a transform', () => {
      const onInput = vi.fn();
      render(() => <StyledInput id="code" value="" onInput={onInput} />);
      const input = screen.getByRole('textbox') as HTMLInputElement;

      type(input, 'ab cd', 2);

      expect(input.value).toBe('ab cd');
      expect(input.selectionStart).toBe(2);
      expect(onInput).toHaveBeenCalledWith('ab cd');
    });
  });

  it('passes keyboard hints to text inputs', () => {
    render(() => (
      <StyledInput
        id="code"
        value=""
        onInput={vi.fn()}
        autocapitalize="characters"
        spellcheck={false}
        inputMode="text"
      />
    ));
    const input = screen.getByRole('textbox');

    expect(input).toHaveAttribute('autocapitalize', 'characters');
    expect(input).toHaveAttribute('autocorrect', 'off');
    expect(input).toHaveAttribute('spellcheck', 'false');
    expect(input).toHaveAttribute('inputmode', 'text');
  });

  it('sets no keyboard hints by default', () => {
    render(() => <StyledInput id="code" value="" onInput={vi.fn()} />);
    const input = screen.getByRole('textbox');

    expect(input).not.toHaveAttribute('autocapitalize');
    expect(input).not.toHaveAttribute('autocorrect');
    expect(input).not.toHaveAttribute('inputmode');
  });
});

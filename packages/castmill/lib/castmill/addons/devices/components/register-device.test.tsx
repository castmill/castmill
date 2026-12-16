import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@solidjs/testing-library';
import RegisterDevice, { normalizePincode } from './register-device';

describe('RegisterDevice QR registration', () => {
  it('prefills the pincode and only requires a name before registering', () => {
    const onSubmit = vi.fn();
    render(() => (
      <RegisterDevice
        pincode="XUFUG53BKL"
        onSubmit={onSubmit}
        onCancel={vi.fn()}
      />
    ));

    expect(screen.getByLabelText('devices.pincode')).toHaveValue('XUFUG53BKL');
    expect(screen.getByLabelText('devices.pincode')).toBeDisabled();
    const register = screen.getByRole('button', { name: 'devices.register' });
    expect(register).toBeDisabled();
    expect(onSubmit).not.toHaveBeenCalled();

    fireEvent.input(screen.getByLabelText('common.name'), {
      target: { value: 'Lobby display' },
    });
    expect(register).toBeEnabled();
    fireEvent.click(register);

    expect(onSubmit).toHaveBeenCalledWith({
      name: 'Lobby display',
      pincode: 'XUFUG53BKL',
    });
  });
});

describe('RegisterDevice pincode input', () => {
  // Types into the field the way a browser does: the value and the caret
  // change first, then the input event fires.
  const type = (input: HTMLInputElement, value: string) => {
    input.value = value;
    input.setSelectionRange(value.length, value.length);
    fireEvent.input(input);
  };

  it('shows a typed pincode in uppercase, without spaces', () => {
    const onSubmit = vi.fn();
    render(() => <RegisterDevice onSubmit={onSubmit} onCancel={vi.fn()} />);
    const input = screen.getByLabelText('devices.pincode') as HTMLInputElement;

    type(input, 'abc12 def3k');
    expect(input).toHaveValue('ABC12DEF3K');

    fireEvent.input(screen.getByLabelText('common.name'), {
      target: { value: 'Lobby display' },
    });
    const register = screen.getByRole('button', { name: 'devices.register' });
    expect(register).toBeEnabled();
    fireEvent.click(register);

    expect(onSubmit).toHaveBeenCalledWith({
      name: 'Lobby display',
      pincode: 'ABC12DEF3K',
    });
  });

  it('asks phone keyboards for capitals and no corrections', () => {
    render(() => <RegisterDevice onSubmit={vi.fn()} onCancel={vi.fn()} />);
    const input = screen.getByLabelText('devices.pincode');

    expect(input).toHaveAttribute('autocapitalize', 'characters');
    expect(input).toHaveAttribute('autocorrect', 'off');
    expect(input).toHaveAttribute('spellcheck', 'false');
    expect(input).toHaveAttribute('inputmode', 'text');
  });

  it('shows a prefilled lowercase pincode in uppercase', () => {
    render(() => (
      <RegisterDevice
        pincode="xufug53bkl"
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
      />
    ));

    expect(screen.getByLabelText('devices.pincode')).toHaveValue('XUFUG53BKL');
  });

  it('normalizes pincodes', () => {
    expect(normalizePincode(' xufug-53bkl ')).toBe('XUFUG53BKL');
    expect(normalizePincode('XUFUG53BKL')).toBe('XUFUG53BKL');
  });
});

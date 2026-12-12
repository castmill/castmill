import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@solidjs/testing-library';
import { compile } from 'sass';
import { createSignal } from 'solid-js';

import { ColorField, ColorFieldProps } from './color-field';
import { THEMES, colorLiterals, setTheme } from '../../testing/theme';
import { mockMatchMedia } from '../../testing/match-media';

const labels = {
  picker: 'Pick colour',
  opacity: 'Opacity',
  value: 'CSS colour',
  swatch: (color: string) => `Use ${color}`,
};

const renderField = (props: Partial<ColorFieldProps> = {}) => {
  const onChange = vi.fn();
  render(() => (
    <ColorField
      label="Text colour"
      value="#336699"
      onChange={onChange}
      labels={labels}
      {...props}
    />
  ));
  return {
    onChange,
    text: screen.getByLabelText('CSS colour') as HTMLInputElement,
  };
};

describe('ColorField', () => {
  afterEach(() => cleanup());

  it('keeps the opacity when the picker changes the colour', () => {
    const { onChange } = renderField({ value: 'rgba(51, 102, 153, 0.5)' });
    expect(
      (screen.getByLabelText('Pick colour') as HTMLInputElement).value
    ).toBe('#336699');
    fireEvent.input(screen.getByLabelText('Pick colour'), {
      target: { value: '#ff0000' },
    });
    expect(onChange).toHaveBeenLastCalledWith('rgba(255, 0, 0, 0.5)');
  });

  it('writes rgba() for translucent colours, never #rrggbbaa', () => {
    const [value, setValue] = createSignal('#336699');
    const onChange = vi.fn(setValue);
    render(() => (
      <ColorField
        label="Colour"
        value={value()}
        onChange={onChange}
        labels={labels}
      />
    ));
    const slider = screen.getByLabelText('Opacity') as HTMLInputElement;
    expect(slider.value).toBe('100');
    fireEvent.input(slider, { target: { value: '40' } });
    expect(onChange).toHaveBeenLastCalledWith('rgba(51, 102, 153, 0.4)');
    fireEvent.input(slider, { target: { value: '100' } });
    expect(onChange).toHaveBeenLastCalledWith('#336699');
  });

  it('accepts typed CSS colours and normalizes them', () => {
    const { onChange, text } = renderField();
    text.value = '#33669980';
    fireEvent.keyDown(text, { key: 'Enter' });
    expect(onChange).toHaveBeenLastCalledWith('rgba(51, 102, 153, 0.5)');
    expect(text.value).toBe('rgba(51, 102, 153, 0.5)');
  });

  it('restores text it cannot read', () => {
    const { onChange, text } = renderField();
    text.value = 'not a colour';
    fireEvent.blur(text);
    expect(text.value).toBe('#336699');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('drops opacity without the alpha slider', () => {
    const { onChange, text } = renderField({ alpha: false });
    expect(screen.queryByLabelText('Opacity')).toBeNull();
    text.value = 'rgba(0, 0, 0, 0.2)';
    fireEvent.blur(text);
    expect(onChange).toHaveBeenLastCalledWith('#000000');
  });

  it('picks swatches', () => {
    const { onChange } = renderField({ swatches: ['#ffffff', 'transparent'] });
    fireEvent.click(screen.getByLabelText('Use transparent'));
    expect(onChange).toHaveBeenLastCalledWith('rgba(0, 0, 0, 0)');
  });

  it('shows values it cannot parse (e.g. bindings) as text', () => {
    const { text } = renderField({ value: 'var(--brand)' });
    expect(text.value).toBe('var(--brand)');
  });

  it.each(THEMES)('renders on phones with touch in the %s theme', (theme) => {
    setTheme(theme);
    const media = mockMatchMedia((query) =>
      /pointer: coarse|max-width/.test(query)
    );
    try {
      renderField({ swatches: ['#000000'] });
      expect(screen.getByLabelText('Use #000000')).toBeInTheDocument();
    } finally {
      media.restore();
    }
  });

  it('uses theme tokens, except the transparency checkerboard', () => {
    const css = compile(
      'src/components/color-field/color-field.module.scss'
    ).css;
    expect(new Set(colorLiterals(css))).toEqual(new Set(['#bbb', '#eee']));
    expect(css).toMatch(/pointer: coarse[^}]*width: 2\.75em/);
  });
});

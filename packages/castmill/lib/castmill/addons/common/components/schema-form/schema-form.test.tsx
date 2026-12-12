import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@solidjs/testing-library';
import { createSignal } from 'solid-js';
import { readFileSync } from 'node:fs';
import { compileString } from 'sass';
import type { JsonWidget, OptionsDict } from '@castmill/player';
import {
  mockMatchMedia,
  colorLiterals,
  setTheme,
} from '@castmill/ui-common/testing';

import { SchemaForm } from './schema-form';
import {
  getSchemaFormType,
  isSchemaFormValid,
  normalizeSchemaEntries,
  schemaFieldError,
} from './schema-utils';

const t = (key: string) => key;

const widget = {
  id: 7,
  name: 'Sign',
  template: {},
  options_schema: {
    title: { type: 'string', required: true, order: 1 },
    size: { type: 'number', min: 1, max: 10, order: 2 },
    style: { type: 'string', enum: ['plain', 'bold'], order: 3 },
    caption: {
      type: 'string',
      order: 4,
      visible_when: { style: ['bold'] },
    },
  },
  translations: {
    es: {
      options: {
        title: { label: 'Título' },
        style: { label: 'Estilo', values: { bold: 'Negrita' } },
      },
    },
  },
} as unknown as JsonWidget;

const entries = normalizeSchemaEntries(widget.options_schema);

const renderForm = (initial: OptionsDict = { title: 'Hi', style: 'plain' }) => {
  const [value, setValue] = createSignal<OptionsDict>(initial);
  const [errors, setErrors] = createSignal(new Map<string, string>());
  const onChange = vi.fn(setValue);
  render(() => (
    <SchemaForm
      store={{ i18n: { t, locale: () => 'es' } } as any}
      baseUrl="http://localhost:4000"
      organizationId="org-1"
      widget={widget}
      entries={entries}
      value={value()}
      errors={errors()}
      onChange={onChange}
      onErrorsChange={setErrors}
    />
  ));
  return { onChange, value, errors };
};

describe('SchemaForm', () => {
  afterEach(() => cleanup());

  it('renders a control per visible field, in order, with translated labels', () => {
    renderForm();
    expect(screen.getByLabelText('Título')).toHaveValue('Hi');
    expect(screen.getByLabelText('size')).toBeInTheDocument();
    const style = screen.getByLabelText('Estilo') as HTMLSelectElement;
    expect([...style.options].map((o) => o.textContent)).toEqual([
      'plain',
      'Negrita',
    ]);
    expect(screen.queryByLabelText('caption')).toBeNull();
  });

  it('reports valid edits and keeps invalid ones as errors', () => {
    const { onChange, value, errors } = renderForm();
    fireEvent.input(screen.getByLabelText('size'), {
      target: { value: '20' },
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(errors().get('size')).toBe('This field must be less than 10');
    expect(screen.getByText('This field must be less than 10')).toBeVisible();

    fireEvent.input(screen.getByLabelText('size'), { target: { value: '4' } });
    expect(value()).toMatchObject({ title: 'Hi', size: 4 });
    expect(errors().get('size')).toBe('');
  });

  it('shows fields whose visible_when matches', () => {
    renderForm();
    fireEvent.change(screen.getByLabelText('Estilo'), {
      target: { value: 'bold' },
    });
    expect(screen.getByLabelText('caption')).toBeInTheDocument();
  });

  it('keeps a field mounted while typing', () => {
    renderForm();
    const title = screen.getByLabelText('Título') as HTMLInputElement;
    title.focus();
    fireEvent.input(title, { target: { value: 'Hello' } });
    expect(screen.getByLabelText('Título')).toBe(title);
    expect(document.activeElement).toBe(title);
  });

  it.each(['light', 'dark'] as const)(
    'renders on phones in the %s theme',
    (theme) => {
      setTheme(theme);
      const media = mockMatchMedia((query) => query.includes('max-width'));
      try {
        renderForm();
        expect(screen.getByLabelText('Estilo')).toBeInTheDocument();
      } finally {
        media.restore();
      }
    }
  );

  it('takes every colour from theme tokens', () => {
    const css = compileString(
      readFileSync(
        '../lib/castmill/addons/common/components/schema-form/schema-form.scss',
        'utf8'
      )
    ).css;
    expect(colorLiterals(css)).toEqual([]);
  });
});

describe('schema helpers', () => {
  it('picks the control for a field', () => {
    expect(getSchemaFormType('string')).toBe('text');
    expect(getSchemaFormType({ type: 'integer' })).toBe('number');
    expect(getSchemaFormType({ type: 'string', enum: ['a'] })).toBe('select');
    expect(getSchemaFormType({ type: 'list', choices: { list: 'x' } })).toBe(
      'choices'
    );
    expect(getSchemaFormType({ type: 'location' })).toBe('location');
  });

  it('validates field values', () => {
    expect(
      schemaFieldError('text', { type: 'string', required: true }, '', t)
    ).toBe('This field is required');
    expect(schemaFieldError('url', { type: 'url' } as any, 'nope', t)).toBe(
      'This field must be a valid URL'
    );
    expect(
      schemaFieldError('location', { type: 'location' }, { lat: 99, lng: 0 }, t)
    ).toBe('validation.invalidCoordinates');
    expect(schemaFieldError('number', { type: 'number' }, 3, t)).toBe('');
  });

  it('checks the whole form', () => {
    const none = new Map<string, string>();
    expect(isSchemaFormValid(entries, { title: 'x' }, none, t)).toBe(true);
    expect(isSchemaFormValid(entries, {}, none, t)).toBe(false);
    expect(
      isSchemaFormValid(entries, { title: 'x' }, new Map([['size', 'bad']]), t)
    ).toBe(false);
  });
});

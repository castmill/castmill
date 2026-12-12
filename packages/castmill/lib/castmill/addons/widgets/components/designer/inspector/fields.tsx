import { Component, For, JSX, Show, createUniqueId } from 'solid-js';
import {
  UnitInput,
  formatCssQuantity,
  parseCssQuantity,
} from '@castmill/ui-common';

/** Small labelled controls the inspector and widget panels share. */

export const Field: Component<{
  label: string;
  id?: string;
  hint?: string;
  children: JSX.Element;
}> = (props) => (
  <div class="designer-field">
    <label class="designer-field__label" for={props.id}>
      {props.label}
    </label>
    {props.children}
    <Show when={props.hint}>
      <p class="designer-field__hint">{props.hint}</p>
    </Show>
  </div>
);

export interface SelectOption {
  value: string;
  label: string;
}

export const SelectField: Component<{
  label: string;
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  hint?: string;
}> = (props) => {
  const id = `designer-select-${createUniqueId()}`;
  return (
    <Field label={props.label} id={id} hint={props.hint}>
      <select
        id={id}
        class="designer-field__control"
        value={props.value}
        disabled={props.disabled}
        onChange={(event) => props.onChange(event.currentTarget.value)}
      >
        <For each={props.options}>
          {(option) => (
            <option
              value={option.value}
              selected={option.value === props.value}
            >
              {option.label}
            </option>
          )}
        </For>
      </select>
    </Field>
  );
};

export const TextField: Component<{
  label: string;
  value: string;
  onInput: (value: string) => void;
  multiline?: boolean;
  placeholder?: string;
  hint?: string;
  type?: string;
}> = (props) => {
  const id = `designer-text-${createUniqueId()}`;
  return (
    <Field label={props.label} id={id} hint={props.hint}>
      <Show
        when={props.multiline}
        fallback={
          <input
            id={id}
            class="designer-field__control"
            type={props.type || 'text'}
            value={props.value}
            placeholder={props.placeholder}
            onInput={(event) => props.onInput(event.currentTarget.value)}
          />
        }
      >
        <textarea
          id={id}
          class="designer-field__control"
          rows={3}
          value={props.value}
          placeholder={props.placeholder}
          onInput={(event) => props.onInput(event.currentTarget.value)}
        />
      </Show>
    </Field>
  );
};

/**
 * A CSS length or duration in a curated unit set. Values it can't read (a
 * binding) show empty; committing replaces them with a fixed value.
 */
export const QuantityField: Component<{
  label: string;
  value: unknown;
  units: readonly string[];
  onChange: (css: string) => void;
  unitText?: (unit: string) => string;
  unitLabel?: string;
  min?: number;
  max?: number;
  step?: number;
}> = (props) => {
  const quantity = () =>
    typeof props.value === 'string' || typeof props.value === 'number'
      ? parseCssQuantity(props.value as string | number, props.units[0])
      : null;
  const unit = () => {
    const q = quantity();
    return q && props.units.indexOf(q.unit) >= 0 ? q.unit : props.units[0];
  };
  return (
    <UnitInput
      label={props.label}
      value={quantity()?.value}
      unit={unit()}
      units={props.units}
      unitText={props.unitText}
      unitLabel={props.unitLabel}
      min={props.min}
      max={props.max}
      step={props.step}
      onChange={(value, next) => props.onChange(formatCssQuantity(value, next))}
    />
  );
};

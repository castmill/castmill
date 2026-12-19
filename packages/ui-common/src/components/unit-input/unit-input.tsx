import {
  Component,
  For,
  Show,
  createEffect,
  createUniqueId,
  on,
} from 'solid-js';

import {
  UnitContext,
  convertCssQuantity,
  roundQuantity,
} from '../../utils/css-units';
import styles from './unit-input.module.scss';

export interface UnitInputProps {
  label: string;
  /** The value in `unit`; undefined shows an empty field. */
  value: number | undefined;
  unit: string;
  /** Units to choose from; with more than one, a unit picker is shown. */
  units?: readonly string[];
  /**
   * Called with a committed value (typed and confirmed, or stepped). A unit
   * change converts the value with `context` when the units convert.
   */
  onChange: (value: number, unit: string) => void;
  /** What `em` and `%` are relative to, for unit changes. */
  context?: UnitContext;
  min?: number;
  max?: number;
  /** Arrow keys step by `step` (×10 with Shift). Default 1. */
  step?: number;
  /** Decimals shown and committed. Default 2. */
  precision?: number;
  id?: string;
  placeholder?: string;
  disabled?: boolean;
  /** Accessible name of the unit picker. */
  unitLabel?: string;
  /** Shown next to the field instead of the raw unit (e.g. "sec"). */
  unitText?: (unit: string) => string;
}

/**
 * A number with a CSS unit (`em`, `%`, `s`, ...). Typing commits on Enter or
 * blur, arrow keys step, and the unit picker converts the value between
 * units (lengths through px with `context`, `s` and `ms` directly).
 */
export const UnitInput: Component<UnitInputProps> = (props) => {
  const inputId = props.id ?? `cm-unit-input-${createUniqueId()}`;
  let input!: HTMLInputElement;

  const precision = () => props.precision ?? 2;
  const step = () => props.step ?? 1;
  const units = () => props.units ?? [props.unit];
  const unitText = (unit: string) => props.unitText?.(unit) ?? unit;

  const display = () =>
    props.value === undefined || !isFinite(props.value)
      ? ''
      : String(roundQuantity(props.value, precision()));

  const clamp = (value: number) =>
    Math.min(props.max ?? Infinity, Math.max(props.min ?? -Infinity, value));

  // Keep the field in sync with the value unless it is being edited.
  createEffect(
    on(display, (text) => {
      if (document.activeElement !== input) input.value = text;
    })
  );

  const commit = (value: number) => {
    const next = roundQuantity(clamp(value), precision());
    input.value = String(next);
    if (next !== props.value) props.onChange(next, props.unit);
  };

  const commitTyped = () => {
    const text = input.value.trim().replace(',', '.');
    const value = parseFloat(text);
    if (text !== '' && isFinite(value)) commit(value);
    else input.value = display();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Enter') {
      commitTyped();
    } else if (event.key === 'Escape') {
      input.value = display();
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      const delta = step() * (event.shiftKey ? 10 : 1);
      const current = parseFloat(input.value) || props.value || 0;
      commit(current + (event.key === 'ArrowUp' ? delta : -delta));
    }
  };

  const changeUnit = (unit: string) => {
    if (unit === props.unit) return;
    const value = props.value ?? 0;
    const converted = convertCssQuantity(
      value,
      props.unit,
      unit,
      props.context
    );
    props.onChange(roundQuantity(converted ?? value, precision()), unit);
  };

  return (
    <div class={styles.unitInput} data-disabled={props.disabled || undefined}>
      <label class={styles.label} for={inputId}>
        {props.label}
      </label>
      <div class={styles.control}>
        <input
          ref={input}
          id={inputId}
          class={styles.input}
          type="text"
          inputMode="decimal"
          autocomplete="off"
          value={display()}
          placeholder={props.placeholder}
          disabled={props.disabled}
          onBlur={commitTyped}
          onKeyDown={onKeyDown}
        />
        <Show
          when={units().length > 1}
          fallback={<span class={styles.unit}>{unitText(props.unit)}</span>}
        >
          <select
            class={styles.unitSelect}
            aria-label={props.unitLabel}
            value={props.unit}
            disabled={props.disabled}
            onChange={(event) => changeUnit(event.currentTarget.value)}
          >
            <For each={units()}>
              {(unit) => (
                <option value={unit} selected={unit === props.unit}>
                  {unitText(unit)}
                </option>
              )}
            </For>
          </select>
        </Show>
      </div>
    </div>
  );
};

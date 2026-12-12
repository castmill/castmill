import {
  Component,
  For,
  Show,
  createEffect,
  createUniqueId,
  on,
} from 'solid-js';

import {
  Rgba,
  formatCssColor,
  parseCssColor,
  rgbToHex,
} from '../../utils/css-color';
import styles from './color-field.module.scss';

export interface ColorFieldLabels {
  /** Accessible name of the colour picker. */
  picker: string;
  /** Accessible name of the opacity slider. */
  opacity: string;
  /** Accessible name of the CSS text field. */
  value: string;
  /** Accessible name of a swatch: e.g. `Use ${color}`. */
  swatch?: (color: string) => string;
}

export interface ColorFieldProps {
  label: string;
  /** A CSS colour; values it can't parse (bindings, names) show as text. */
  value: string | undefined;
  /** Called with Chrome 38-safe CSS: `#rrggbb` or `rgba(r, g, b, a)`. */
  onChange: (value: string) => void;
  labels: ColorFieldLabels;
  /** Shows the opacity slider. Default true. */
  alpha?: boolean;
  /** Quick picks (CSS colours). */
  swatches?: readonly string[];
  id?: string;
  disabled?: boolean;
}

const FALLBACK: Rgba = { r: 0, g: 0, b: 0, a: 1 };

/**
 * A colour with opacity: a native colour picker for the hue, an opacity
 * slider, a text field taking any CSS colour `parseCssColor` reads, and
 * optional swatches. Output never uses `#rrggbbaa`, which legacy players
 * (Chrome 38) don't parse.
 */
export const ColorField: Component<ColorFieldProps> = (props) => {
  const inputId = props.id ?? `cm-color-field-${createUniqueId()}`;
  let text!: HTMLInputElement;

  const color = () => parseCssColor(props.value) ?? FALLBACK;
  const alpha = () => props.alpha !== false;
  const opacity = () => Math.round(color().a * 100);

  createEffect(
    on(
      () => props.value,
      (value) => {
        if (document.activeElement !== text) text.value = value ?? '';
      }
    )
  );

  const emit = (next: Rgba) => {
    const css = formatCssColor(alpha() ? next : { ...next, a: 1 });
    text.value = css;
    if (css !== props.value) props.onChange(css);
  };

  const fromHex = (hex: string) => {
    const rgb = parseCssColor(hex);
    if (rgb) emit({ ...rgb, a: color().a });
  };

  const commitText = () => {
    const parsed = parseCssColor(text.value);
    if (parsed) emit(parsed);
    else text.value = props.value ?? '';
  };

  return (
    <div class={styles.colorField} data-disabled={props.disabled || undefined}>
      <label class={styles.label} for={inputId}>
        {props.label}
      </label>
      <div class={styles.control}>
        <span class={styles.preview}>
          <span
            class={styles.previewColor}
            style={{ 'background-color': formatCssColor(color()) }}
          />
          <input
            class={styles.picker}
            type="color"
            aria-label={props.labels.picker}
            value={rgbToHex(color())}
            disabled={props.disabled}
            onInput={(event) => fromHex(event.currentTarget.value)}
          />
        </span>
        <input
          ref={text}
          id={inputId}
          class={styles.text}
          type="text"
          spellcheck={false}
          autocomplete="off"
          aria-label={props.labels.value}
          value={props.value ?? ''}
          disabled={props.disabled}
          onBlur={commitText}
          onKeyDown={(event) => {
            if (event.key === 'Enter') commitText();
            if (event.key === 'Escape') text.value = props.value ?? '';
          }}
        />
      </div>
      <Show when={alpha()}>
        <div class={styles.opacity}>
          <input
            class={styles.slider}
            type="range"
            min="0"
            max="100"
            step="1"
            aria-label={props.labels.opacity}
            value={opacity()}
            disabled={props.disabled}
            style={{
              '--cm-color-field-rgb': `${color().r}, ${color().g}, ${color().b}`,
            }}
            onInput={(event) =>
              emit({ ...color(), a: Number(event.currentTarget.value) / 100 })
            }
          />
          <span class={styles.percent}>{opacity()}%</span>
        </div>
      </Show>
      <Show when={props.swatches?.length}>
        <div class={styles.swatches}>
          <For each={props.swatches}>
            {(swatch) => (
              <button
                type="button"
                class={styles.swatch}
                style={{ 'background-color': swatch }}
                title={swatch}
                aria-label={props.labels.swatch?.(swatch) ?? swatch}
                disabled={props.disabled}
                onClick={() => {
                  const parsed = parseCssColor(swatch);
                  if (parsed) emit(parsed);
                }}
              />
            )}
          </For>
        </div>
      </Show>
    </div>
  );
};

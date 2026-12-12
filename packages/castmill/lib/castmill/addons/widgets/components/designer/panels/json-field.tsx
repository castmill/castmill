import {
  Component,
  Show,
  createEffect,
  createSignal,
  createUniqueId,
  on,
} from 'solid-js';
import { jsonEqual } from '@castmill/player/lint';

/**
 * JSON in a textarea: parsed as it is typed, committed on blur when valid
 * (and an object). Outside edits replace the text unless it has focus.
 */
export const JsonField: Component<{
  label: string;
  value: unknown;
  invalidLabel: string;
  onCommit: (value: Record<string, unknown>) => void;
  rows?: number;
}> = (props) => {
  const id = `designer-json-${createUniqueId()}`;
  const format = (value: unknown) => JSON.stringify(value ?? {}, null, 2);
  const [text, setText] = createSignal(format(props.value));
  const [error, setError] = createSignal(false);
  let focused = false;

  createEffect(
    on(
      () => props.value,
      (value) => {
        if (!focused) {
          setText(format(value));
          setError(false);
        }
      },
      { defer: true }
    )
  );

  const parse = (value: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed
        : null;
    } catch {
      return null;
    }
  };

  return (
    <div class="designer-field">
      <label class="designer-field__label" for={id}>
        {props.label}
      </label>
      <textarea
        id={id}
        class="designer-field__control designer-json"
        rows={props.rows ?? 8}
        spellcheck={false}
        dir="ltr"
        value={text()}
        aria-invalid={error()}
        aria-describedby={error() ? `${id}-error` : undefined}
        onFocus={() => (focused = true)}
        onInput={(event) => {
          setText(event.currentTarget.value);
          setError(parse(event.currentTarget.value) === null);
        }}
        onBlur={() => {
          focused = false;
          const parsed = parse(text());
          if (parsed && !jsonEqual(parsed, props.value ?? {}))
            props.onCommit(parsed);
        }}
      />
      <Show when={error()}>
        <p id={`${id}-error`} class="designer-field__error" role="alert">
          {props.invalidLabel}
        </p>
      </Show>
    </div>
  );
};

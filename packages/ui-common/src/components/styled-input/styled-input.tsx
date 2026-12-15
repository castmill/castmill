import { Component, JSX, Switch, Match, onMount } from 'solid-js';
import styles from './styled-input.module.scss';

export const StyledInput: Component<{
  value: string | boolean | number;
  onInput: (value: string | boolean | number) => void;
  placeholder?: string;
  type?: string;
  id: string;
  disabled?: boolean;
  autofocus?: boolean;
  onFocus?: () => void;
  onBlur?: () => void;
  rows?: number;
  step?: string | number;
  parseNumber?: boolean;
  /** Text inputs: rewrites what is typed, e.g. to uppercase. */
  transform?: (value: string) => string;
  autocapitalize?: JSX.HTMLAttributes<HTMLInputElement>['autocapitalize'];
  spellcheck?: boolean;
  inputMode?: JSX.HTMLAttributes<HTMLInputElement>['inputmode'];
}> = (props) => {
  let inputRef: HTMLInputElement | undefined;
  let textareaRef: HTMLTextAreaElement | undefined;

  // Writes the transformed text into the field directly, keeping the caret
  // where it was: a value binding alone would move it to the end, and would
  // not update the field when the transformed text equals the current value.
  // Not while an IME composes (Android keyboards compose plain Latin typing
  // too): rewriting the field then duplicates or drops letters. The text is
  // transformed when the composition ends.
  const handleTextInput = (el: HTMLInputElement, composing = false) => {
    const raw = el.value;
    const transform = props.transform;
    if (!transform || composing) return props.onInput(raw);
    const next = transform(raw);
    if (next !== raw) {
      const caret = transform(
        raw.slice(0, el.selectionStart ?? raw.length)
      ).length;
      el.value = next;
      el.setSelectionRange(caret, caret);
    }
    props.onInput(next);
  };

  onMount(() => {
    if (props.autofocus) {
      // Use setTimeout to ensure the modal/dialog animation is complete
      setTimeout(() => {
        if (props.type === 'textarea') {
          textareaRef?.focus();
        } else {
          inputRef?.focus();
        }
      }, 100);
    }
  });

  return (
    <Switch
      fallback={
        <input
          ref={(el) => (inputRef = el)}
          id={props.id}
          type="text"
          class={styles['input-text']}
          value={String(props.value)}
          onInput={(e) =>
            handleTextInput(e.currentTarget, (e as InputEvent).isComposing)
          }
          onCompositionEnd={(e) => {
            if (props.transform) handleTextInput(e.currentTarget);
          }}
          placeholder={props.placeholder}
          disabled={props.disabled}
          onFocus={props.onFocus}
          onBlur={props.onBlur}
          autocomplete="off"
          autocapitalize={props.autocapitalize}
          autocorrect={props.autocapitalize ? 'off' : undefined}
          spellcheck={props.spellcheck}
          inputmode={props.inputMode}
        />
      }
    >
      <Match when={props.type === 'textarea'}>
        <textarea
          ref={(el) => (textareaRef = el)}
          id={props.id}
          class={styles['input-textarea']}
          value={String(props.value)}
          onInput={(e) => props.onInput(e.currentTarget.value)}
          placeholder={props.placeholder}
          disabled={props.disabled}
          rows={props.rows}
          onFocus={props.onFocus}
          onBlur={props.onBlur}
        />
      </Match>
      <Match when={props.type === 'boolean'}>
        <input
          ref={inputRef}
          id={props.id}
          type="checkbox"
          class={styles['input-checkbox']}
          checked={props.value === true || props.value === 'true'}
          onChange={(e) => props.onInput(e.currentTarget.checked)}
          placeholder={props.placeholder}
          disabled={props.disabled}
          onFocus={props.onFocus}
          onBlur={props.onBlur}
          autocomplete="off"
        />
      </Match>
      <Match when={props.type === 'number'}>
        <input
          ref={inputRef}
          id={props.id}
          type="number"
          class={styles['input-number']}
          value={String(props.value)}
          onInput={(e) =>
            props.onInput(
              props.parseNumber === false
                ? e.currentTarget.value
                : Number(e.currentTarget.value)
            )
          }
          placeholder={props.placeholder}
          disabled={props.disabled}
          step={props.step}
          onFocus={props.onFocus}
          onBlur={props.onBlur}
          autocomplete="off"
        />
      </Match>
      <Match when={props.type === 'email'}>
        <input
          ref={inputRef}
          id={props.id}
          type="email"
          class={styles['input-email']}
          value={String(props.value)}
          onInput={(e) => props.onInput(e.currentTarget.value)}
          placeholder={props.placeholder}
          disabled={props.disabled}
          onFocus={props.onFocus}
          onBlur={props.onBlur}
          autocomplete="off"
        />
      </Match>
      <Match when={props.type === 'color'}>
        <input
          ref={inputRef}
          id={props.id}
          type="color"
          class={styles['input-color']}
          value={String(props.value || '#000000')}
          onInput={(e) => props.onInput(e.currentTarget.value)}
          disabled={props.disabled}
          onFocus={props.onFocus}
          onBlur={props.onBlur}
        />
      </Match>
      {/* Additional cases can be added here */}
    </Switch>
  );
};

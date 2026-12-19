import { createSignal, onMount, Show, type Component } from 'solid-js';
import { normalizeServerUrl } from '../classes/servers';
import styles from './server-dialog.module.css';

enum Key {
  Tab = 9,
  Enter = 13,
  Escape = 27,
  Left = 37,
  Up = 38,
  Right = 39,
  Down = 40,
  // LG webOS remote Back button.
  WebosBack = 461,
  // Samsung Tizen remote Return button.
  TizenReturn = 10009,
}

interface ServerDialogProps {
  /** The current custom server, if any. */
  initialValue?: string;
  /** Saves the normalized URL; usually reloads the player. */
  onSave: (url: string) => Promise<void> | void;
  onCancel: () => void;
}

/**
 * Lets the user type the address of a custom Castmill server. Works with a
 * keyboard or TV remote (arrows move between the field and the buttons,
 * Enter confirms, Escape/Back cancels unless a save is pending) and with
 * touch. Its key presses never
 * reach the device menu. Device UI is English only.
 */
export const ServerDialog: Component<ServerDialogProps> = (props) => {
  const [value, setValue] = createSignal(props.initialValue ?? '');
  const [error, setError] = createSignal('');
  const [saving, setSaving] = createSignal(false);
  let input: HTMLInputElement | undefined;
  let cancelButton: HTMLButtonElement | undefined;
  let saveButton: HTMLButtonElement | undefined;

  onMount(() => {
    // Old WebOS ignores focus() during the first render.
    setTimeout(() => input?.focus(), 0);
  });

  const save = async () => {
    if (saving()) return;
    const url = normalizeServerUrl(value());
    if (!url) {
      setError('Enter a server address such as https://castmill.example.com');
      input?.focus();
      return;
    }
    setError('');
    setSaving(true);
    try {
      await props.onSave(url);
    } catch {
      setError('The server could not be saved. Try again.');
    } finally {
      setSaving(false);
    }
  };

  // A pending save cannot be undone: it changes the server and reloads.
  const cancel = () => {
    if (!saving()) props.onCancel();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    e.stopPropagation();
    const target = e.target;
    switch (e.keyCode) {
      case Key.Tab: {
        // Keep focus inside the modal dialog.
        const focusable = [input, cancelButton, saveButton].filter(
          (element): element is HTMLInputElement | HTMLButtonElement =>
            !!element && !element.disabled
        );
        const index = focusable.indexOf(target as HTMLButtonElement);
        const next = e.shiftKey
          ? index <= 0
            ? focusable.length - 1
            : index - 1
          : (index + 1) % focusable.length;
        e.preventDefault();
        focusable[next]?.focus();
        break;
      }
      case Key.Escape:
      case Key.WebosBack:
      case Key.TizenReturn:
        e.preventDefault();
        cancel();
        break;
      case Key.Enter:
        e.preventDefault();
        if (target === cancelButton) cancel();
        else void save();
        break;
      case Key.Down:
        if (target === input) {
          e.preventDefault();
          saveButton?.focus();
        }
        break;
      case Key.Up:
        if (target !== input) {
          e.preventDefault();
          input?.focus();
        }
        break;
      case Key.Left:
      case Key.Right:
        if (target === cancelButton || target === saveButton) {
          e.preventDefault();
          (target === cancelButton ? saveButton : cancelButton)?.focus();
        }
        break;
    }
  };

  return (
    <div
      class={styles.overlay}
      onKeyDown={onKeyDown}
      onClick={(e) => e.stopPropagation()}
      onTouchStart={(e) => e.stopPropagation()}
    >
      <form
        class={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="castmill-server-dialog-title"
        noValidate
        // Android keyboards send their Go/Enter action as a form submission,
        // without a keydown event.
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <h2 id="castmill-server-dialog-title" class={styles.title}>
          Custom server
        </h2>
        <p class={styles.description}>
          Type the address of the Castmill server to connect to.
        </p>
        <input
          ref={input}
          class={styles.input}
          type="url"
          value={value()}
          placeholder="https://castmill.example.com"
          aria-label="Server address"
          autocomplete="off"
          autocapitalize="off"
          spellcheck={false}
          onInput={(e) => {
            setValue(e.currentTarget.value);
            setError('');
          }}
        />
        <Show when={error()}>
          <p class={styles.error} role="alert">
            {error()}
          </p>
        </Show>
        <div class={styles.actions}>
          <button
            ref={cancelButton}
            type="button"
            class={styles.button}
            onClick={cancel}
            disabled={saving()}
          >
            Cancel
          </button>
          <button
            ref={saveButton}
            type="submit"
            class={`${styles.button} ${styles.primary}`}
            disabled={saving()}
          >
            Connect
          </button>
        </div>
      </form>
    </div>
  );
};

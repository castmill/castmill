import { Component, Index, Show, createSignal, createUniqueId } from 'solid-js';
import { Button, FormItem, formatDuration } from '@castmill/ui-common';
import {
  BsArrowDown,
  BsArrowUp,
  BsChevronDown,
  BsPlusLg,
  BsTrash,
} from 'solid-icons/bs';
import { MAX_MESSAGES, type Message } from '../utils/messages';

export const MessagesEditor: Component<{
  label: string;
  messages: Message[];
  duration: number;
  selected: number;
  dense: ReadonlySet<number>;
  t: (key: string, params?: Record<string, unknown>) => string;
  onChange: (messages: Message[], index: number) => void;
  onPreview: (index: number) => void;
}> = (props) => {
  const id = createUniqueId();
  const count = () => props.messages.length;
  const total = () => {
    const fraction = props.duration % 1000;
    return (
      formatDuration(props.duration) +
      (fraction
        ? `.${String(fraction).padStart(3, '0').replace(/0+$/, '')}`
        : '')
    );
  };
  const focusEntry = (index: number) =>
    queueMicrotask(() =>
      document.getElementById(`${id}-text-${index}`)?.focus()
    );
  const [pristine, setPristine] = createSignal<Message | undefined>(
    count() === 1 ? props.messages[0] : undefined
  );

  const update = (index: number, patch: Partial<Message>) => {
    const next = [...props.messages];
    next[index] = { ...next[index], ...patch };
    props.onChange(next, index);
  };

  const move = (from: number, to: number) => {
    const next = [...props.messages];
    next.splice(to, 0, ...next.splice(from, 1));
    props.onChange(next, to);
    focusEntry(to);
  };

  const remove = (index: number) => {
    const next = props.messages.filter((_, i) => i !== index);
    const selected = Math.min(index, next.length - 1);
    props.onChange(next, selected);
    focusEntry(selected);
  };

  const add = () => {
    const index = count();
    const entry = { text: '' };
    setPristine(entry);
    props.onChange([...props.messages, entry], index);
    focusEntry(index);
  };

  return (
    <div class="messages-editor">
      <div class="messages-row" aria-live="polite">
        <strong>
          {props.label} ({count()}/{MAX_MESSAGES})
        </strong>
        <span>
          {props.t('playlists.editor.totalDuration', {
            duration: total(),
          })}
        </span>
      </div>
      <Index each={props.messages}>
        {(message, index) => {
          const active = () => props.selected === index;
          const position = () =>
            props.t('playlists.editor.itemPosition', {
              position: index + 1,
              total: count(),
            });
          return (
            <fieldset
              classList={{ selected: active() && count() > 1 }}
              aria-label={position()}
            >
              <Show when={count() > 1}>
                <div class="messages-row">
                  <button
                    type="button"
                    class="message-summary"
                    aria-expanded={active()}
                    aria-controls={`${id}-fields-${index}`}
                    onClick={() => {
                      props.onPreview(index);
                      focusEntry(index);
                    }}
                  >
                    <span class="message-number">{index + 1}</span>
                    <span class="message-title" dir="auto">
                      {message().text.trim() ||
                        props.t('playlists.messages.text')}
                    </span>
                    <BsChevronDown aria-hidden="true" />
                  </button>
                  <Show when={active()}>
                    <Button
                      title={props.t('playlists.editor.moveUp')}
                      icon={BsArrowUp}
                      color="secondary"
                      disabled={index === 0}
                      onClick={() => move(index, index - 1)}
                    />
                    <Button
                      title={props.t('playlists.editor.moveDown')}
                      icon={BsArrowDown}
                      color="secondary"
                      disabled={index === count() - 1}
                      onClick={() => move(index, index + 1)}
                    />
                    <Button
                      title={props.t('common.remove')}
                      icon={BsTrash}
                      color="danger"
                      onClick={() => remove(index)}
                    />
                  </Show>
                </div>
              </Show>
              <div id={`${id}-fields-${index}`} hidden={!active()}>
                <FormItem
                  label={props.t('playlists.messages.text')}
                  id={`${id}-text-${index}`}
                  type="textarea"
                  rows={3}
                  value={message().text}
                  onInput={(text) => update(index, { text: String(text) })}
                />
                <FormItem
                  label={props.t('playlists.messages.support')}
                  id={`${id}-support-${index}`}
                  type="textarea"
                  rows={2}
                  value={message().support ?? ''}
                  onInput={(support) =>
                    update(index, { support: String(support) })
                  }
                />
              </div>
              <Show
                when={
                  !message().text.trim() &&
                  (!active() || message() !== pristine())
                }
              >
                <div class="error" role="alert">
                  {props.t('validation.fieldRequired')}
                </div>
              </Show>
              <Show when={props.dense.has(index)}>
                <p role="status">{props.t('playlists.messages.dense')}</p>
              </Show>
            </fieldset>
          );
        }}
      </Index>
      <Button
        label={props.t('playlists.messages.add')}
        icon={BsPlusLg}
        color="secondary"
        disabled={
          count() >= MAX_MESSAGES ||
          props.messages.some((message) => !message.text.trim())
        }
        onClick={add}
      />
    </div>
  );
};

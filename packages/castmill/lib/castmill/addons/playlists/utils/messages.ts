import type { JsonMedia, JsonWidget, OptionsDict } from '@castmill/player';

export interface Message {
  text: string;
  support?: string;
}

export const MAX_MESSAGES = 10;

export const isMessagesWidget = (widget: JsonWidget) =>
  (widget.slug === 'messages' || widget.meta?.system_widget === 'messages') &&
  (!widget.scope || widget.scope === 'system');

export const validPageDuration = (seconds: unknown): seconds is number =>
  typeof seconds === 'number' && seconds >= 5 && seconds <= 60;

// Use the same clock for the playlist item, preview and individual page seeks.
export function messagesDuration(
  options: OptionsDict,
  count = Array.isArray(options.messages) ? options.messages.length : 0
): number {
  const seconds = validPageDuration(options.page_duration)
    ? options.page_duration
    : 10;
  return Math.round(count * seconds * 1000);
}

export function validMessageMedia(options: OptionsDict) {
  const kind = options.background;
  if (kind !== 'image' && kind !== 'video') return kind === 'none';
  const media = options[kind] as JsonMedia | number | undefined;
  const id = typeof media === 'object' ? media?.id : media;
  return (
    typeof id === 'number' &&
    Number.isInteger(id) &&
    id > 0 &&
    (typeof media === 'number' || !!media?.mimetype?.startsWith(`${kind}/`))
  );
}

export function validMessages(options: OptionsDict) {
  const { messages } = options;
  return (
    Array.isArray(messages) &&
    messages.length >= 1 &&
    messages.length <= MAX_MESSAGES &&
    messages.every(
      (entry) =>
        typeof entry?.text === 'string' &&
        entry.text.trim() &&
        (entry.support === undefined || typeof entry.support === 'string')
    ) &&
    validPageDuration(options.page_duration) &&
    validMessageMedia(options)
  );
}

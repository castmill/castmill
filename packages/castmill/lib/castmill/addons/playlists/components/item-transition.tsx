import {
  Component,
  createEffect,
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  Show,
} from 'solid-js';
import { IconWrapper } from '@castmill/ui-common';
import { TbRepeat, TbTransitionBottom, TbX } from 'solid-icons/tb';

import {
  DEFAULT_TRANSITION_DURATION,
  PlaylistTransitionDuration,
  PlaylistTransitionType,
  TRANSITION_DURATION_OPTIONS,
  TRANSITION_TYPE_OPTIONS,
} from '../constants';
import styles from './item-transition.module.scss';

export interface ItemTransitionValue {
  type: PlaylistTransitionType;
  duration: PlaylistTransitionDuration;
}

const DEFAULT_OPTION = 'default';

export type ItemTransitionGroup = 'type' | 'duration';

const isType = (value: unknown): value is PlaylistTransitionType =>
  TRANSITION_TYPE_OPTIONS.some((option) => option.value === value);

const isDuration = (value: unknown): value is PlaylistTransitionDuration =>
  TRANSITION_DURATION_OPTIONS.some((option) => option.value === value);

/**
 * Normalizes a stored transition; returns undefined for "use the playlist
 * default" (missing, null or unknown type), matching the player.
 */
export const normalizeItemTransition = (
  value: unknown
): ItemTransitionValue | undefined => {
  if (!value || typeof value !== 'object') return undefined;
  const { type, duration } = value as { type?: unknown; duration?: unknown };
  if (!isType(type)) return undefined;
  return {
    type,
    duration: isDuration(duration) ? duration : DEFAULT_TRANSITION_DURATION,
  };
};

const typeLabel = (type: PlaylistTransitionType) =>
  TRANSITION_TYPE_OPTIONS.find((option) => option.value === type)!.label;

/**
 * Tab on top of a playlist item showing the transition into it from the
 * previous item. It opens an in-place popover that overrides the playlist
 * default for this item; every change is saved at once.
 */
export const ItemTransition: Component<{
  t: (key: string, params?: Record<string, any>) => string;
  /** The item's own override (null/undefined inherits the playlist default). */
  override?: unknown;
  playlistDefault: ItemTransitionValue;
  /** First item: the transition runs when the playlist loops. */
  isFirst?: boolean;
  onChange: (transition: ItemTransitionValue | null) => Promise<boolean>;
  /** Controlled open state; the popover manages it itself when omitted. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /**
   * Group to focus when the popover mounts open. Saving remounts the item,
   * so the owner remembers the group last used.
   */
  focusGroup?: ItemTransitionGroup;
  onFocusGroup?: (group: ItemTransitionGroup) => void;
}> = (props) => {
  const t = props.t;
  const id = createUniqueId();
  let rootRef: HTMLDivElement | undefined;
  let triggerRef: HTMLButtonElement | undefined;
  let popoverRef: HTMLDivElement | undefined;

  const override = () => normalizeItemTransition(props.override);
  const effective = () => override() ?? props.playlistDefault;
  const [localOpen, setLocalOpen] = createSignal(false);
  const open = () => props.open ?? localOpen();
  // Saving remounts the item, so only animate opens started here.
  const [animated, setAnimated] = createSignal(false);
  const setOpen = (value: boolean) => {
    setAnimated(value);
    setLocalOpen(value);
    props.onOpenChange?.(value);
  };

  // The popover stays open while saving so type and length can both be set.
  const save = (value: ItemTransitionValue | null) => {
    void props.onChange(value);
  };

  const close = (restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) triggerRef?.focus();
  };

  const onPointerDown = (event: PointerEvent) => {
    if (!rootRef?.contains(event.target as Node)) close();
  };

  createEffect(() => {
    if (!open()) return;
    document.addEventListener('pointerdown', onPointerDown);
    onCleanup(() => document.removeEventListener('pointerdown', onPointerDown));
    queueMicrotask(() => {
      const group = props.focusGroup ?? 'type';
      (
        popoverRef?.querySelector<HTMLInputElement>(
          `[data-group="${group}"]:enabled input:checked`
        ) ?? popoverRef?.querySelector<HTMLInputElement>('input:checked')
      )?.focus({ preventScroll: true });
      popoverRef?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    });
  });

  const title = () =>
    props.isFirst
      ? t('playlists.transition.item.chipTitleFirst')
      : t('playlists.transition.item.chipTitle');

  const badge = () =>
    override()
      ? t('playlists.transition.item.custom')
      : t('playlists.transition.item.default');

  const typeOptions = () => [
    {
      value: DEFAULT_OPTION,
      label: t('playlists.transition.item.useDefault', {
        transition: t(typeLabel(props.playlistDefault.type)),
      }),
    },
    ...TRANSITION_TYPE_OPTIONS.map((option) => ({
      value: option.value,
      label: t(option.label),
    })),
  ];

  const durationDisabled = () => !override() || override()!.type === 'none';

  return (
    <div
      ref={rootRef}
      class={styles.root}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && open()) {
          event.stopPropagation();
          close(true);
        }
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        class={styles.tab}
        classList={{
          [styles.overridden]: !!override(),
          [styles.open]: open(),
        }}
        onClick={() => setOpen(!open())}
        title={title()}
        aria-label={`${title()}: ${t(typeLabel(effective().type))}, ${badge()}`}
        aria-haspopup="dialog"
        aria-expanded={open()}
        aria-controls={open() ? id : undefined}
        data-testid="item-transition-chip"
        data-transition-tab
      >
        <span class={styles.icon} aria-hidden="true">
          <IconWrapper icon={props.isFirst ? TbRepeat : TbTransitionBottom} />
        </span>
        <span class={styles.label}>{t(typeLabel(effective().type))}</span>
        <span class={styles.badge}>{badge()}</span>
      </button>

      <Show when={open()}>
        <div
          ref={popoverRef}
          id={id}
          class={styles.popover}
          classList={{ [styles.animated]: animated() }}
          onFocusIn={(event) => {
            const group = (event.target as HTMLElement)
              .closest('[data-group]')
              ?.getAttribute('data-group');
            if (group) props.onFocusGroup?.(group as ItemTransitionGroup);
          }}
          role="dialog"
          aria-label={title()}
          data-testid="item-transition-popover"
        >
          <button
            type="button"
            class={styles.close}
            onClick={() => close(true)}
            aria-label={t('common.close')}
            title={t('common.close')}
            data-testid="item-transition-close"
          >
            <IconWrapper icon={TbX} />
          </button>
          <fieldset class={styles.group} data-group="type">
            <legend class={styles.legend}>
              {t('playlists.transition.label')}
            </legend>
            <div class={styles.options}>
              <For each={typeOptions()}>
                {(option) => (
                  <label
                    class={styles.option}
                    classList={{
                      [styles.defaultOption]: option.value === DEFAULT_OPTION,
                    }}
                  >
                    <input
                      type="radio"
                      name={`${id}-type`}
                      value={option.value}
                      checked={
                        (override()?.type ?? DEFAULT_OPTION) === option.value
                      }
                      onChange={() =>
                        save(
                          option.value === DEFAULT_OPTION
                            ? null
                            : {
                                type: option.value as PlaylistTransitionType,
                                duration:
                                  override()?.duration ??
                                  props.playlistDefault.duration,
                              }
                        )
                      }
                    />
                    <span class={styles.optionLabel}>{option.label}</span>
                  </label>
                )}
              </For>
            </div>
          </fieldset>

          <fieldset
            class={styles.group}
            disabled={durationDisabled()}
            data-group="duration"
          >
            <legend class={styles.legend}>
              {t('playlists.transition.duration')}
            </legend>
            <div class={styles.segments}>
              <For each={TRANSITION_DURATION_OPTIONS}>
                {(option) => (
                  <label class={styles.segment}>
                    <input
                      type="radio"
                      name={`${id}-duration`}
                      value={option.value}
                      checked={effective().duration === option.value}
                      onChange={() =>
                        override() &&
                        save({ ...override()!, duration: option.value })
                      }
                    />
                    <span>{t(option.label)}</span>
                  </label>
                )}
              </For>
            </div>
          </fieldset>
        </div>
      </Show>
    </div>
  );
};

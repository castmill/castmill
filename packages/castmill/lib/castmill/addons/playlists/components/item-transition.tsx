import { Component, createSignal, Show } from 'solid-js';
import {
  Button,
  Dropdown,
  IconWrapper,
  Modal,
  ModalRef,
  usePhoneLayout,
} from '@castmill/ui-common';
import { BsArrowRight } from 'solid-icons/bs';
import { TbRepeat, TbTransitionBottom } from 'solid-icons/tb';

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
 * Connector between two playlist items showing the transition into the item
 * below it, with a dialog to override the playlist default for this item.
 */
export const ItemTransition: Component<{
  t: (key: string, params?: Record<string, any>) => string;
  /** The item's own override (null/undefined inherits the playlist default). */
  override?: unknown;
  playlistDefault: ItemTransitionValue;
  itemName: string;
  previousName: string;
  /** First item: the transition runs when the playlist loops. */
  isFirst?: boolean;
  /** Only item: the transition runs when the item loops into itself. */
  isOnly?: boolean;
  onChange: (transition: ItemTransitionValue | null) => Promise<boolean>;
}> = (props) => {
  const t = props.t;
  const isPhone = usePhoneLayout();
  let modal: ModalRef | undefined;

  const override = () => normalizeItemTransition(props.override);
  const effective = () => override() ?? props.playlistDefault;

  const [open, setOpen] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [draftType, setDraftType] = createSignal<string>(DEFAULT_OPTION);
  const [draftDuration, setDraftDuration] =
    createSignal<PlaylistTransitionDuration>(DEFAULT_TRANSITION_DURATION);

  const openDialog = () => {
    const current = override();
    setDraftType(current?.type ?? DEFAULT_OPTION);
    setDraftDuration(current?.duration ?? props.playlistDefault.duration);
    setOpen(true);
  };

  const draft = (): ItemTransitionValue | null =>
    draftType() === DEFAULT_OPTION
      ? null
      : {
          type: draftType() as PlaylistTransitionType,
          duration: draftDuration(),
        };

  const isUnchanged = () => {
    const next = draft();
    const current = override();
    if (!next || !current) return !next && !current;
    return next.type === current.type && next.duration === current.duration;
  };

  const save = async () => {
    if (isUnchanged()) {
      modal?.close();
      return;
    }
    setSaving(true);
    const saved = await props.onChange(draft());
    setSaving(false);
    if (saved) modal?.close();
  };

  const description = () => {
    if (props.isOnly) return t('playlists.transition.item.descriptionOnly');
    if (props.isFirst) {
      return t('playlists.transition.item.descriptionFirst', {
        previous: props.previousName,
      });
    }
    return t('playlists.transition.item.description', {
      previous: props.previousName,
    });
  };

  const chipTitle = () =>
    props.isFirst
      ? t('playlists.transition.item.chipTitleFirst')
      : t('playlists.transition.item.chipTitle');

  const durationDisabled = () =>
    draftType() === DEFAULT_OPTION || draftType() === 'none';

  return (
    <div class={styles.connector}>
      <button
        type="button"
        class={styles.chip}
        classList={{
          [styles.overridden]: !!override(),
          [styles.none]: effective().type === 'none',
        }}
        onClick={openDialog}
        title={chipTitle()}
        aria-label={`${chipTitle()}: ${t(typeLabel(effective().type))}, ${
          override()
            ? t('playlists.transition.item.custom')
            : t('playlists.transition.item.default')
        }`}
        aria-haspopup="dialog"
        data-testid="item-transition-chip"
      >
        <IconWrapper icon={props.isFirst ? TbRepeat : TbTransitionBottom} />
        <span class={styles.chipType}>{t(typeLabel(effective().type))}</span>
        <span class={styles.chipBadge}>
          {override()
            ? t('playlists.transition.item.custom')
            : t('playlists.transition.item.default')}
        </span>
      </button>

      <Show when={open()}>
        <Modal
          title={t('playlists.transition.item.title', {
            name: props.itemName,
          })}
          description={description()}
          onClose={() => setOpen(false)}
          closeVariant={isPhone() ? 'back' : 'close'}
          closeLabel={isPhone() ? t('common.back') : t('common.close')}
          ref={(ref) => (modal = ref)}
        >
          <div class={styles.dialog}>
            <Show when={!props.isOnly}>
              <div
                class={styles.flow}
                role="img"
                aria-label={t('playlists.transition.item.flow', {
                  previous: props.previousName,
                  name: props.itemName,
                })}
              >
                <span class={styles.flowItem}>{props.previousName}</span>
                <span class={styles.flowArrow} aria-hidden="true">
                  <IconWrapper icon={BsArrowRight} />
                </span>
                <span class={`${styles.flowItem} ${styles.flowTarget}`}>
                  {props.itemName}
                </span>
              </div>
            </Show>
            <div class={styles.fields}>
              <Dropdown
                id="itemTransitionType"
                label={t('playlists.transition.label')}
                items={[
                  {
                    value: DEFAULT_OPTION,
                    name: t('playlists.transition.item.useDefault', {
                      transition: t(typeLabel(props.playlistDefault.type)),
                    }),
                  },
                  ...TRANSITION_TYPE_OPTIONS.map((option) => ({
                    value: option.value,
                    name: t(option.label),
                  })),
                ]}
                value={draftType()}
                onSelectChange={(value) => value && setDraftType(value)}
              />
              <Dropdown
                id="itemTransitionDuration"
                label={t('playlists.transition.duration')}
                items={TRANSITION_DURATION_OPTIONS.map((option) => ({
                  value: option.value,
                  name: t(option.label),
                }))}
                value={
                  draftType() === DEFAULT_OPTION
                    ? props.playlistDefault.duration
                    : draftDuration()
                }
                disabled={durationDisabled()}
                onSelectChange={(value) =>
                  isDuration(value) && setDraftDuration(value)
                }
              />
            </div>
            <p class={styles.hint}>{t('playlists.transition.item.hint')}</p>
            <div class={styles.actions} data-modal-actions>
              <Button
                label={t('common.cancel')}
                color="secondary"
                onClick={() => modal?.close()}
              />
              <Button
                label={t('common.save')}
                color="primary"
                loading={saving()}
                disabled={saving()}
                onClick={() => void save()}
              />
            </div>
          </div>
        </Modal>
      </Show>
    </div>
  );
};

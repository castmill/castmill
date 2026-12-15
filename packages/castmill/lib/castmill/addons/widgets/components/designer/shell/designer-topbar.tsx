import {
  Component,
  For,
  Show,
  createEffect,
  createSignal,
  onCleanup,
} from 'solid-js';
import { Button, IconButton, tabKeyTarget } from '@castmill/ui-common';
import {
  BsArrowClockwise,
  BsArrowCounterclockwise,
  BsArrowLeft,
  BsCheckCircle,
  BsExclamationTriangle,
  BsPeople,
  BsXOctagon,
} from 'solid-icons/bs';

import { SHAPES } from '../model/preview';
import type { DesignerSession, ValidationReport } from '../model/types';
import type { RemoteEdit, SaveStatus } from '../store/draft-store';

export interface DesignerTopbarProps {
  t: (key: string, params?: Record<string, unknown>) => string;
  name: string;
  onRename: (name: string) => void;
  onBack: () => void;
  status: SaveStatus;
  revision: number;
  remoteEdit: RemoteEdit | null;
  others: DesignerSession[];
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  report: ValidationReport | undefined;
  onProblems: () => void;
  shape: string;
  onShape: (shape: string) => void;
  publishing: boolean;
  onPublish: () => void;
}

/** How long "Edited by …" stays after a remote write. */
export const REMOTE_EDIT_MS = 4000;

/**
 * The designer's top bar: back, name, save status and presence, undo/redo,
 * the validation badge, the preview shape and Publish.
 */
export const DesignerTopbar: Component<DesignerTopbarProps> = (props) => {
  const t = props.t;
  const [name, setName] = createSignal(props.name);
  createEffect(() => setName(props.name));
  const [now, setNow] = createSignal(Date.now());
  createEffect(() => {
    const edit = props.remoteEdit;
    if (!edit) return;
    setNow(Date.now());
    const timer = setTimeout(() => setNow(Date.now()), REMOTE_EDIT_MS);
    onCleanup(() => clearTimeout(timer));
  });

  const status = () => {
    const edit = props.remoteEdit;
    if (edit && edit.actor && now() - edit.at < REMOTE_EDIT_MS) {
      return t('widgets.designer.status.remote', { name: edit.actor });
    }
    switch (props.status) {
      case 'loading':
        return t('widgets.designer.status.loading');
      case 'saving':
        return t('widgets.designer.status.saving');
      case 'error':
        return t('widgets.designer.status.error');
      default:
        return t('widgets.designer.status.saved', { revision: props.revision });
    }
  };

  const commitName = () => {
    const value = name().trim();
    if (value && value !== props.name) props.onRename(value);
    else setName(props.name);
  };

  const errors = () => props.report?.errors ?? 0;
  const warnings = () => props.report?.warnings ?? 0;
  const shapes: HTMLButtonElement[] = [];

  return (
    <header class="designer-topbar">
      <div class="designer-topbar__start">
        <IconButton
          icon={BsArrowLeft}
          color="secondary"
          title={t('widgets.designer.back')}
          onClick={props.onBack}
        />
        <input
          class="designer-topbar__name"
          value={name()}
          aria-label={t('widgets.designer.name')}
          onInput={(event) => setName(event.currentTarget.value)}
          onBlur={commitName}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.currentTarget.blur();
            if (event.key === 'Escape') {
              setName(props.name);
              event.currentTarget.blur();
            }
          }}
        />
        <span class="designer-topbar__status" role="status" aria-live="polite">
          {status()}
        </span>
        <Show when={props.others.length > 0}>
          <span
            class="designer-topbar__presence"
            title={props.others.map((session) => session.name).join(', ')}
          >
            <BsPeople aria-hidden="true" />
            {t('widgets.designer.presence', {
              names: props.others.map((session) => session.name).join(', '),
            })}
          </span>
        </Show>
      </div>
      <div class="designer-topbar__end">
        <IconButton
          icon={BsArrowCounterclockwise}
          color="secondary"
          title={t('widgets.designer.undo')}
          disabled={!props.canUndo}
          onClick={props.onUndo}
        />
        <IconButton
          icon={BsArrowClockwise}
          color="secondary"
          title={t('widgets.designer.redo')}
          disabled={!props.canRedo}
          onClick={props.onRedo}
        />
        <button
          type="button"
          class="designer-topbar__badge"
          classList={{
            'has-errors': errors() > 0,
            'has-warnings': errors() === 0 && warnings() > 0,
          }}
          onClick={props.onProblems}
        >
          <Show
            when={errors() > 0}
            fallback={
              <Show
                when={warnings() > 0}
                fallback={<BsCheckCircle aria-hidden="true" />}
              >
                <BsExclamationTriangle aria-hidden="true" />
              </Show>
            }
          >
            <BsXOctagon aria-hidden="true" />
          </Show>
          {errors() || warnings()
            ? t('widgets.designer.problems.badge', {
                errors: errors(),
                warnings: warnings(),
              })
            : t('widgets.designer.problems.noneShort')}
        </button>
        <div
          class="designer-topbar__shapes"
          role="radiogroup"
          aria-label={t('widgets.designer.shape')}
        >
          <For each={SHAPES}>
            {(shape, index) => (
              <button
                ref={(el) => (shapes[index()] = el)}
                type="button"
                role="radio"
                class="designer-topbar__shape"
                classList={{ 'is-active': props.shape === shape }}
                aria-checked={props.shape === shape}
                tabIndex={props.shape === shape ? 0 : -1}
                title={t(`widgets.designer.shapes.${shape.replace(':', 'x')}`)}
                onClick={() => props.onShape(shape)}
                onKeyDown={(event) => {
                  const next = tabKeyTarget(event, index(), SHAPES.length);
                  if (next === undefined) return;
                  shapes[next]?.focus();
                  props.onShape(SHAPES[next]);
                }}
              >
                {shape}
              </button>
            )}
          </For>
        </div>
        <Button
          label={t('widgets.designer.publish')}
          color="success"
          loading={props.publishing}
          disabled={errors() > 0 || props.status === 'loading'}
          title={
            errors() > 0 ? t('widgets.designer.publishBlocked') : undefined
          }
          onClick={props.onPublish}
        />
      </div>
    </header>
  );
};

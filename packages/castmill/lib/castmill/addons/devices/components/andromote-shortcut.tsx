import { Component, Show } from 'solid-js';
import { SectionCard } from '@castmill/ui-common';
import {
  BsBoxArrowUpRight,
  BsCheckCircle,
  BsChevronRight,
  BsPhone,
  BsStopCircle,
} from 'solid-icons/bs';
import type { AndromoteController } from './andromote-controller';

import './andromote-panel.scss';

export interface AndromoteShortcutProps {
  controller: AndromoteController;
  /** The player reports the `remote_management` capability. */
  supported?: boolean;
  /** Opens the Remote tab with the full remote management panel. */
  onManage?: () => void;
  t?: (key: string, params?: Record<string, any>) => string;
}

/**
 * Compact remote management row for the Maintenance tab: status and the
 * common actions. Everything else lives in the Remote tab.
 */
export const AndromoteShortcut: Component<AndromoteShortcutProps> = (props) => {
  const t = props.t || ((key: string) => key);
  const andromote = () => props.controller;
  const visible = () =>
    props.supported === true || !!andromote().installation();

  const description = () => {
    const c = andromote();
    if (c.loaded() && c.loadFailed() && !c.status()) {
      return t('devices.andromote.loadFailed');
    }
    if (c.session()) {
      return t('devices.andromote.inUseBy', { user: c.sessionUser() });
    }
    return undefined;
  };

  return (
    <Show when={visible()}>
      <SectionCard
        class="andromote-panel andromote-shortcut"
        icon={BsPhone}
        title={t('devices.andromote.title')}
        description={description()}
        actions={
          <Show when={andromote().loaded() && !andromote().loadFailed()}>
            <span
              class="andromote-panel-status"
              data-status={andromote().displayStatus()}
              data-testid="andromote-status"
            >
              {t(`devices.andromote.status.${andromote().displayStatus()}`)}
            </span>
          </Show>
        }
      >
        <div class="andromote-panel-actions" data-testid="andromote-shortcut">
          <Show when={andromote().installation() && andromote().canAccess()}>
            <Show
              when={andromote().canApprove()}
              fallback={
                <button
                  type="button"
                  class="device-text-button andromote-panel-primary"
                  disabled={!andromote().canOpen()}
                  onClick={() => andromote().openRemote()}
                >
                  <BsBoxArrowUpRight aria-hidden="true" />
                  {t('devices.andromote.open')}
                </button>
              }
            >
              <button
                type="button"
                class="device-text-button andromote-panel-primary"
                disabled={andromote().busy()}
                onClick={() => void andromote().approve()}
              >
                <BsCheckCircle aria-hidden="true" />
                {t('devices.andromote.approve')}
              </button>
            </Show>
            <Show when={andromote().session()}>
              <button
                type="button"
                class="device-text-button danger"
                disabled={andromote().busy()}
                onClick={() => void andromote().endSession()}
              >
                <BsStopCircle aria-hidden="true" />
                {t('devices.andromote.endSession')}
              </button>
            </Show>
          </Show>
          <Show when={props.onManage}>
            <button
              type="button"
              class="device-text-button andromote-shortcut-manage"
              onClick={() => props.onManage?.()}
            >
              {t('devices.andromote.manage')}
              <BsChevronRight
                class="andromote-shortcut-chevron"
                aria-hidden="true"
              />
            </button>
          </Show>
        </div>
      </SectionCard>
    </Show>
  );
};

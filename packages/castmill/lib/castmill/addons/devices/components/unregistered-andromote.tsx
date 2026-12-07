import {
  Component,
  createEffect,
  createSignal,
  For,
  on,
  onCleanup,
  Show,
} from 'solid-js';
import { SectionCard, useToast } from '@castmill/ui-common';
import { BsBoxArrowUpRight, BsPhone, BsPlusLg } from 'solid-icons/bs';
import { DevicesService } from '../services/devices.service';
import type { AndromoteUnregistered } from '../interfaces/andromote.interface';
import { ANDROMOTE_POLL_MS } from './andromote-panel';

import './unregistered-andromote.scss';

/** Roles that may reach devices that were removed from Castmill. */
export const UNREGISTERED_ANDROMOTE_ROLES = ['admin', 'device_manager'];

export interface UnregisteredAndromoteProps {
  baseUrl: string;
  organizationId: string;
  role?: string;
  t: (key: string, params?: Record<string, any>) => string;
  formatDate?: (date: Date, format?: string) => string;
  /** Opens the device registration dialog; hidden when not set. */
  onRegister?: () => void;
  /** Test hook; defaults to window.open in a new tab. */
  openWindow?: (url: string) => void;
}

/**
 * Removed Android devices on which Andromote still runs. Lets organization
 * admins and device managers connect to them to fix them or register again.
 */
export const UnregisteredAndromote: Component<UnregisteredAndromoteProps> = (
  props
) => {
  const t = props.t;
  const toast = useToast();
  const [items, setItems] = createSignal<AndromoteUnregistered[]>([]);

  const allowed = () =>
    !!props.role && UNREGISTERED_ANDROMOTE_ROLES.includes(props.role);

  let generation = 0;

  const refresh = async () => {
    const current = ++generation;
    const organizationId = props.organizationId;
    try {
      const list = await DevicesService.listUnregisteredAndromote(
        props.baseUrl,
        organizationId
      );
      if (current === generation) setItems(list);
    } catch {
      // Optional section: keep the last list and try again on the next poll.
    }
  };

  createEffect(
    on(
      () => [allowed(), props.organizationId] as const,
      ([isAllowed, organizationId]) => {
        generation++;
        setItems([]);
        if (!isAllowed || !organizationId) return;
        void refresh();
        const timer = setInterval(() => {
          if (typeof document === 'undefined' || !document.hidden) {
            void refresh();
          }
        }, ANDROMOTE_POLL_MS);
        onCleanup(() => clearInterval(timer));
      }
    )
  );

  onCleanup(() => {
    generation++;
  });

  const formatTime = (value: string | null) => {
    if (!value) return t('devices.andromote.never');
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    return props.formatDate
      ? props.formatDate(date, 'PPp')
      : date.toLocaleString();
  };

  const connect = (item: AndromoteUnregistered) => {
    const url = `${window.location.origin}/org/${encodeURIComponent(
      props.organizationId
    )}/andromote/unregistered/${encodeURIComponent(item.id)}`;
    if (props.openWindow) {
      props.openWindow(url);
      return;
    }
    const opened = window.open(url, '_blank');
    if (opened) {
      opened.opener = null;
    } else {
      toast.error(t('devices.andromote.popupBlocked'));
    }
  };

  const details = (item: AndromoteUnregistered) =>
    [
      item.model,
      item.android_version &&
        `${t('devices.andromote.androidVersion')} ${item.android_version}`,
    ]
      .filter(Boolean)
      .join(' · ');

  return (
    <Show when={allowed() && items().length > 0}>
      <SectionCard
        class="unregistered-andromote"
        icon={BsPhone}
        title={t('devices.andromote.unregistered.title')}
        description={t('devices.andromote.unregistered.description')}
      >
        <ul class="unregistered-andromote-list">
          <For each={items()}>
            {(item) => (
              <li data-testid="unregistered-andromote-item">
                <div class="unregistered-andromote-head">
                  <span class="unregistered-andromote-name">
                    {item.device_name ||
                      t('devices.andromote.unregistered.unnamed')}
                  </span>
                  <span
                    class="unregistered-andromote-status"
                    data-status={item.online ? 'online' : 'offline'}
                  >
                    {t(
                      `devices.andromote.status.${
                        item.online ? 'online' : 'offline'
                      }`
                    )}
                  </span>
                </div>
                <Show when={details(item)}>
                  <p class="unregistered-andromote-muted">{details(item)}</p>
                </Show>
                <dl class="unregistered-andromote-info">
                  <div>
                    <dt>{t('devices.andromote.unregistered.removedAt')}</dt>
                    <dd>{formatTime(item.unregistered_at)}</dd>
                  </div>
                  <div>
                    <dt>{t('devices.andromote.lastSeen')}</dt>
                    <dd>{formatTime(item.last_seen_at)}</dd>
                  </div>
                  <div>
                    <dt>{t('devices.andromote.unregistered.lastIp')}</dt>
                    <dd>{item.last_ip || '—'}</dd>
                  </div>
                </dl>
                <Show when={item.session}>
                  <p class="unregistered-andromote-session">
                    {t('devices.andromote.unregistered.sessionActive')}
                  </p>
                </Show>
                <div class="unregistered-andromote-actions">
                  <button
                    type="button"
                    class="unregistered-andromote-button primary"
                    disabled={!item.online}
                    onClick={() => connect(item)}
                  >
                    <BsBoxArrowUpRight aria-hidden="true" />
                    {t('devices.andromote.unregistered.connect')}
                  </button>
                  <Show when={props.onRegister}>
                    <button
                      type="button"
                      class="unregistered-andromote-button"
                      onClick={() => props.onRegister?.()}
                    >
                      <BsPlusLg aria-hidden="true" />
                      {t('devices.andromote.unregistered.register')}
                    </button>
                  </Show>
                </div>
              </li>
            )}
          </For>
        </ul>
      </SectionCard>
    </Show>
  );
};

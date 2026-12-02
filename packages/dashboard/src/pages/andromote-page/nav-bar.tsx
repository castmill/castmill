import { Component, For } from 'solid-js';
import { Button } from '@castmill/ui-common';
import type { IconTypes } from 'solid-icons';
import {
  BsArrowLeft,
  BsBell,
  BsHouse,
  BsPower,
  BsSquare,
  BsVolumeDown,
  BsVolumeUp,
} from 'solid-icons/bs';
import { useI18n } from '../../i18n';
import type { NavAction } from './protocol';

const NAV_BUTTONS: { action: NavAction; icon: IconTypes; key: string }[] = [
  { action: 'back', icon: BsArrowLeft, key: 'back' },
  { action: 'home', icon: BsHouse, key: 'home' },
  { action: 'recents', icon: BsSquare, key: 'recents' },
  { action: 'notifications', icon: BsBell, key: 'notifications' },
  { action: 'volume_down', icon: BsVolumeDown, key: 'volumeDown' },
  { action: 'volume_up', icon: BsVolumeUp, key: 'volumeUp' },
  { action: 'power', icon: BsPower, key: 'power' },
];

/** Android navigation and hardware buttons. */
export const NavBar: Component<{
  disabled: boolean;
  onNav: (action: NavAction) => void;
}> = (props) => {
  const { t } = useI18n();
  return (
    <div
      class="andromote-nav"
      role="group"
      aria-label={t('andromote.nav.label')}
    >
      <For each={NAV_BUTTONS}>
        {(button) => (
          <Button
            icon={button.icon}
            title={t(`andromote.nav.${button.key}`)}
            color="secondary"
            disabled={props.disabled}
            onClick={() => props.onNav(button.action)}
          />
        )}
      </For>
    </div>
  );
};

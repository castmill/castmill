import {
  Component,
  createEffect,
  createResource,
  createSignal,
  For,
  onCleanup,
  Show,
} from 'solid-js';
import { Dynamic } from 'solid-js/web';
import type { IconTypes } from 'solid-icons';
import { Notice, useToast, SectionCard } from '@castmill/ui-common';
import {
  BsArrowClockwise,
  BsArrowRepeat,
  BsCloudDownload,
  BsCpu,
  BsEraser,
  BsPower,
  BsShieldCheck,
  BsTools,
  BsWifiOff,
} from 'solid-icons/bs';
import { Device, PlayerUpdateStatus } from '../interfaces/device.interface';
import { DevicesService } from '../services/devices.service';
import { AndromoteShortcut } from './andromote-shortcut';
import type { AndromoteController } from './andromote-controller';

import './maintainance.scss';
import { DeviceCommand } from '../types/device-command.type';

interface MaintenanceAction {
  command: DeviceCommand;
  icon: IconTypes;
  label: string;
  description: string;
}

export const Maintainance: Component<{
  baseUrl: string;
  organizationId: string;
  device: Device;
  onDeviceUpdated?: (device: Partial<Device>) => void;
  t?: (key: string, params?: Record<string, any>) => string;
  /** Andromote status shared with the Remote tab; shows a shortcut row. */
  andromote?: AndromoteController;
  /** Opens the Remote tab. */
  onManageRemote?: () => void;
  /**
   * Whether the user may allow recovery (devices `recover`: organization
   * admins and device managers).
   */
  canRecover?: boolean;
}> = (props) => {
  const t = props.t || ((key: string) => key);
  const toast = useToast();

  const [handlingRequest, setHandlingRequest] = createSignal(false);
  const [autorecoverUntil, setAutorecoverUntil] = createSignal<string | null>(
    props.device.autorecover_until || null
  );

  createEffect(() => {
    setAutorecoverUntil(props.device.autorecover_until || null);
  });

  // The window's status follows the clock: it shows as closed once it ended,
  // without a reload. (A recovery or the server's sweep also send
  // autorecover_until: null through the device's updates.)
  const [now, setNow] = createSignal(Date.now());
  const clock = setInterval(() => setNow(Date.now()), 30 * 1000);
  onCleanup(() => clearInterval(clock));

  const getAutoRecoverDate = () => {
    if (!autorecoverUntil()) {
      return null;
    }

    const parsed = new Date(autorecoverUntil()!);
    if (Number.isNaN(parsed.getTime())) {
      return null;
    }

    return parsed;
  };

  const autoRecoverIsActive = () => {
    const date = getAutoRecoverDate();
    return !!date && date.getTime() > now();
  };

  const autoRecoverStatusText = () => {
    if (!autoRecoverIsActive()) {
      return t('devices.maintenance.disabled');
    }

    const date = getAutoRecoverDate();
    if (!date) {
      return t('devices.maintenance.disabled');
    }

    const minutesRemaining = Math.max(
      1,
      Math.ceil((date.getTime() - now()) / (60 * 1000))
    );

    // Minutes for the last two hours, hours before.
    if (minutesRemaining < 120) {
      return t('devices.maintenance.enabledMinutesRemaining', {
        minutes: minutesRemaining,
      });
    }

    return t('devices.maintenance.enabledHoursRemaining', {
      hours: Math.ceil(minutesRemaining / 60),
    });
  };

  const handleRequest = async (command: DeviceCommand) => {
    setHandlingRequest(true);

    try {
      await DevicesService.sendCommand(props.baseUrl, props.device.id, command);
      toast.success(t('devices.maintenance.commandSent'));
    } catch (error) {
      console.error(error);
      toast.error(
        t('devices.maintenance.commandFailed', { error: String(error) })
      );
    } finally {
      setHandlingRequest(false);
    }
  };

  // Opens (minutes) or closes (null) the recovery window.
  const setRecoveryWindow = async (minutes: number | null) => {
    setHandlingRequest(true);

    try {
      const { autorecover_until: until } =
        minutes === null
          ? await DevicesService.closeRecoveryWindow(
              props.baseUrl,
              props.device.id
            )
          : await DevicesService.openRecoveryWindow(
              props.baseUrl,
              props.device.id,
              minutes
            );

      setNow(Date.now());
      setAutorecoverUntil(until);
      props.onDeviceUpdated?.({ autorecover_until: until });
      toast.success(t('devices.maintenance.autorecoveryUpdated'));
    } catch (error) {
      console.error(error);
      toast.error(t('devices.maintenance.autorecoveryUpdateFailed'));
    } finally {
      setHandlingRequest(false);
    }
  };

  const recoveryDisabled = () => handlingRequest() || !props.canRecover;

  const isDisabled = () => {
    return !props.device.online || handlingRequest();
  };

  const isCommandSupported = (command: DeviceCommand) => {
    const capabilities = props.device.info?.capabilities;

    switch (command) {
      case 'restart_app':
        return capabilities?.restart === true;
      case 'restart_device':
        return capabilities?.reboot === true;
      case 'update_app':
        return capabilities?.update === true;
      case 'update_firmware':
        return capabilities?.updateFirmware === true;
      case 'refresh':
      case 'clear_cache':
        return true;
    }
  };

  // The newest app and firmware on the update host, fetched again when the
  // device reports other installed versions.
  const [playerUpdates] = createResource(
    () =>
      (isCommandSupported('update_app') ||
        isCommandSupported('update_firmware')) &&
      [
        props.device.id,
        props.device.info?.appVersion,
        props.device.info?.environmentVersion,
      ].join('|'),
    async () => {
      try {
        return await DevicesService.getPlayerUpdates(
          props.baseUrl,
          props.device.id
        );
      } catch (error) {
        console.error(error);
        return undefined;
      }
    }
  );

  const updateStatus = (
    command: DeviceCommand
  ): PlayerUpdateStatus | null | undefined => {
    if (!isCommandSupported(command)) return undefined;
    if (command === 'update_app') return playerUpdates()?.app;
    if (command === 'update_firmware') return playerUpdates()?.firmware;
    return undefined;
  };

  const isCommandDisabled = (command: DeviceCommand) => {
    return isDisabled() || !isCommandSupported(command);
  };

  const contentActions = (): MaintenanceAction[] => [
    {
      command: 'refresh',
      icon: BsArrowClockwise,
      label: t('devices.maintenance.refresh'),
      description: t('devices.maintenance.refreshDescription'),
    },
    {
      command: 'clear_cache',
      icon: BsEraser,
      label: t('devices.maintenance.clearCache'),
      description: t('devices.maintenance.clearCacheDescription'),
    },
    {
      command: 'restart_app',
      icon: BsArrowRepeat,
      label: t('devices.maintenance.restartApp'),
      description: t('devices.maintenance.restartAppDescription'),
    },
  ];

  const systemActions = (): MaintenanceAction[] => [
    {
      command: 'update_app',
      icon: BsCloudDownload,
      label: t('devices.maintenance.checkUpdates'),
      description: t('devices.maintenance.checkUpdatesDescription'),
    },
    {
      command: 'restart_device',
      icon: BsPower,
      label: t('devices.maintenance.restartDevice'),
      description: t('devices.maintenance.restartDeviceDescription'),
    },
    {
      command: 'update_firmware',
      icon: BsCpu,
      label: t('devices.maintenance.updateFirmware'),
      description: t('devices.maintenance.updateFirmwareDescription'),
    },
  ];

  const actionId = (command: DeviceCommand, part: string) =>
    `maintenance-${props.device.id}-${command}-${part}`;

  const ActionList = (listProps: { actions: MaintenanceAction[] }) => (
    <ul class="maintenance-actions">
      <For each={listProps.actions}>
        {(action) => (
          <li
            class="maintenance-action"
            classList={{ unsupported: !isCommandSupported(action.command) }}
          >
            <span class="maintenance-action-icon" aria-hidden="true">
              <Dynamic component={action.icon} />
            </span>
            <div class="maintenance-action-text">
              <span class="maintenance-action-title">
                <span id={actionId(action.command, 'title')}>
                  {action.label}
                </span>
                <Show when={!isCommandSupported(action.command)}>
                  <span class="maintenance-badge">
                    {t('devices.maintenance.actionNotSupported')}
                  </span>
                </Show>
              </span>
              <span class="maintenance-action-description">
                {action.description}
              </span>
              <Show when={updateStatus(action.command)?.latest}>
                {(latest) => (
                  <span
                    class="maintenance-update"
                    classList={{
                      available: updateStatus(action.command)?.available,
                    }}
                    data-testid={actionId(action.command, 'update')}
                  >
                    {updateStatus(action.command)?.available
                      ? t('devices.maintenance.updateAvailable', {
                          version: latest(),
                        })
                      : t('devices.maintenance.upToDate', {
                          version: latest(),
                        })}
                  </span>
                )}
              </Show>
            </div>
            <button
              type="button"
              id={actionId(action.command, 'run')}
              class="device-text-button"
              aria-labelledby={`${actionId(action.command, 'run')} ${actionId(action.command, 'title')}`}
              disabled={isCommandDisabled(action.command)}
              onClick={() => handleRequest(action.command)}
            >
              {t('devices.maintenance.run')}
            </button>
          </li>
        )}
      </For>
    </ul>
  );

  return (
    <div class="maintainance device-panel-stack">
      <Show when={!props.device.online}>
        <Notice tone="warning" icon={BsWifiOff}>
          <p>{t('devices.maintenance.offlineMessage')}</p>
        </Notice>
      </Show>

      <SectionCard
        icon={BsTools}
        title={t('devices.maintenance.contentGroup')}
        description={t('devices.maintenance.contentGroupDescription')}
      >
        <ActionList actions={contentActions()} />
      </SectionCard>

      <SectionCard
        icon={BsPower}
        title={t('devices.maintenance.systemGroup')}
        description={t('devices.maintenance.systemGroupDescription')}
      >
        <ActionList actions={systemActions()} />
      </SectionCard>

      <Show when={props.andromote}>
        {(controller) => (
          <AndromoteShortcut
            controller={controller()}
            supported={
              props.device.info?.capabilities?.remote_management === true
            }
            onManage={props.onManageRemote}
            t={props.t}
          />
        )}
      </Show>

      <SectionCard
        class="maintenance-autorecovery"
        icon={BsShieldCheck}
        title={t('devices.maintenance.recoverLostSettingsLabel')}
        description={t('devices.maintenance.recoverLostSettingsDescription')}
        actions={
          <span
            class="maintenance-status"
            classList={{ active: autoRecoverIsActive() }}
          >
            {autoRecoverStatusText()}
          </span>
        }
      >
        <div
          class="device-segmented"
          role="group"
          aria-label={t('devices.maintenance.recoverLostSettingsLabel')}
        >
          <button
            type="button"
            disabled={recoveryDisabled()}
            onClick={() => setRecoveryWindow(60)}
          >
            {t('devices.maintenance.enableForOneHour')}
          </button>
          <button
            type="button"
            disabled={recoveryDisabled()}
            onClick={() => setRecoveryWindow(24 * 60)}
          >
            {t('devices.maintenance.enableForOneDay')}
          </button>
          <button
            type="button"
            disabled={recoveryDisabled() || !autoRecoverIsActive()}
            onClick={() => setRecoveryWindow(null)}
          >
            {t('devices.maintenance.disable')}
          </button>
        </div>
        <Show when={!props.canRecover}>
          <p class="maintenance-note">
            {t('devices.maintenance.recoveryNotPermitted')}
          </p>
        </Show>
      </SectionCard>
    </div>
  );
};

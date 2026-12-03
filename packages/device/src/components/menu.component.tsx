import {
  createResource,
  createSignal,
  onCleanup,
  onMount,
  createMemo,
  Show,
  type Component,
  type JSX,
} from 'solid-js';

import { Device } from '../classes/device';
import { BaseMenu, type MenuEntry } from './basemenu.component';
import { ServerDialog } from './server-dialog.component';
import { createWifiMenu } from './wifi-menu';

interface MenuProps {
  device: Device;
}

const fetchDeviceInfo = (device: Device) => {
  return device.getDeviceInfo();
};

const fetchSelectedUrl = (device: Device) => device.getBaseUrl();

export const CUSTOM_SERVER_ID = 'custom-server';

const fetchOrganizationName = async (device: Device) => {
  return (await device.getOrganizationName()) || 'N/A';
};

const fetchCastmillNetworkName = async (device: Device) => {
  return (await device.getCastmillNetworkName()) || 'N/A';
};

// Helper function to create a menu entry for an action
const createAction = (name: string, action: () => void): MenuEntry => {
  const id = name.toLowerCase().replace(' ', '-');
  return { name, id, type: 'action', action };
};

// Helper function to create a menu entry for a submenu
const createSubmenu = (
  name: string,
  entries: MenuEntry[],
  badge?: string
): MenuEntry => {
  const id = name.toLowerCase().replace(' ', '-');
  return {
    name,
    id,
    type: 'submenu',
    children: entries,
    badge,
    action: () => {},
  };
};

// Helper function to create a menu entry for an info item
const createInfo = (id: string, content: JSX.Element): MenuEntry => {
  return { id, type: 'info', content };
};

// Helper function to create a menu entry for radio buttons
const createRadioButtons = (
  options: { name: string; id: string; description?: string }[],
  groupId: string,
  selectedId: string,
  action: (state: string) => void
): MenuEntry[] => {
  return options.map((option) => {
    return {
      name: option.name,
      description: option.description,
      groupId,
      id: option.id,
      type: 'radiobutton',
      state: option.id === selectedId,
      action: (selectedId: string) => action(selectedId),
    };
  });
};

const shortDeviceId = (deviceId?: string) => deviceId?.split('-').shift();

export const MenuComponent: Component<MenuProps> = (props) => {
  const [deviceInfo] = createResource(() => props.device, fetchDeviceInfo);

  const availableUrls = props.device.getAvailableBaseUrls();
  const [customServerOpen, setCustomServerOpen] = createSignal(false);

  const [selectedUrl] = createResource(() => props.device, fetchSelectedUrl, {
    initialValue: '',
  });

  const [organizationName, { refetch: refetchOrganizationName }] =
    createResource(() => props.device, fetchOrganizationName, {
      initialValue: 'N/A',
    });

  const [castmillNetworkName, { refetch: refetchCastmillNetworkName }] =
    createResource(() => props.device, fetchCastmillNetworkName, {
      initialValue: 'N/A',
    });

  const [deviceName, setDeviceName] = createSignal<string>(
    props.device?.name || 'N/A'
  );
  const [deviceId, setDeviceId] = createSignal<string>(
    props.device?.id || 'N/A'
  );
  const [timerOff, setTimerOff] = createSignal(false);
  const [nextOnTime, setNextOnTime] = createSignal<string>('');
  const [nextOffTime, setNextOffTime] = createSignal<string>('');
  const [playing, setPlaying] = createSignal(false);

  const deviceStartedHandler = ({ id, name }: { id: string; name: string }) => {
    setDeviceName(name);
    setDeviceId(id);
  };

  const refreshTimerStatus = async () => {
    const isOff = await props.device.isTimerOff();
    if (isOff) {
      setTimerOff(true);
      setPlaying(false);
      const nextOn = await props.device.getNextOnTime();
      setNextOnTime(nextOn ? nextOn.toLocaleString() : '');
      setNextOffTime('');
    } else {
      setTimerOff(false);
      setPlaying(true);
      const nextOff = await props.device.getNextOffTime();
      setNextOffTime(nextOff ? nextOff.toLocaleString() : '');
      setNextOnTime('');
    }
  };

  onMount(() => {
    props.device.once('ready', deviceStartedHandler);

    // Check timer-off status for menu display
    refreshTimerStatus();
  });

  onCleanup(() => {
    props.device.off('ready', deviceStartedHandler);
  });

  const header = (
    <>
      <h1>Castmill Player</h1>
      <p>
        Version: {deviceInfo()?.appType} {deviceInfo()?.appVersion}
      </p>
      <p>OS: {deviceInfo()?.os}</p>
    </>
  );

  const footer = (
    <>
      <p>Device ID: {shortDeviceId(deviceId()) || 'N/A'} </p>
      <p>Device Name: {deviceName()}</p>
      <p>Organization: {organizationName()}</p>
      <p>Network: {castmillNetworkName()}</p>
      <p>© 2011-{new Date().getFullYear()} Castmill AB</p>
    </>
  );

  const capabilities = props.device.getCapabilities();
  const wifi = createWifiMenu(props.device);

  // Settings → Server: the shared servers plus a custom address, which is
  // typed in the ServerDialog.
  const serverMenu = (): MenuEntry => {
    const selected = selectedUrl();
    const isCustom =
      !!selected && !availableUrls.some(({ url }) => url === selected);
    return createSubmenu('Server', [
      ...createRadioButtons(
        availableUrls.map(({ name, url }) => ({
          name,
          id: url,
          description: url,
        })),
        'base-url-group',
        selected,
        (url: string) => {
          void props.device.setBaseUrl(url);
        }
      ),
      {
        name: 'Custom…',
        description: isCustom ? selected : undefined,
        groupId: 'base-url-group',
        id: CUSTOM_SERVER_ID,
        type: 'radiobutton',
        state: isCustom,
        action: () => setCustomServerOpen(true),
      },
    ]);
  };

  // Memoized entries that reactively update when selectedUrl changes
  const entries = createMemo((): MenuEntry[] => {
    return [
      // optional actions
      ...(capabilities.restart
        ? [createAction('Restart App', () => props.device.restart())]
        : []),
      ...(capabilities.quit
        ? [createAction('Quit App', () => props.device.quit())]
        : []),
      ...(capabilities.reboot
        ? [createAction('Reboot Device', () => props.device.reboot())]
        : []),
      ...(capabilities.shutdown
        ? [createAction('Shutdown Device', () => props.device.shutdown())]
        : []),
      ...(capabilities.update
        ? [createAction('Update App', () => props.device.update())]
        : []),
      ...(capabilities.updateFirmware
        ? [createAction('Update Firmware', () => props.device.updateFirmware())]
        : []),
      // Castmill OS: Wi-Fi, for example for a device playing from its cache
      // at a venue whose network changed.
      ...(wifi.entry() ? [wifi.entry()!] : []),
      ...(props.device.canSelectServer()
        ? [createSubmenu('Settings', [serverMenu()])]
        : []),
      createSubmenu(
        'Status',
        [
          createInfo(
            'timer-status',
            <>
              <div style={{ display: 'flex', 'flex-direction': 'column' }}>
                <Show
                  when={playing()}
                  fallback={
                    <>
                      <span style={{ color: '#ff9900', 'font-weight': 'bold' }}>
                        Playback turned off by timer
                      </span>
                      <Show when={nextOnTime()}>
                        <span
                          style={{
                            color: '#ccc',
                            'font-size': '0.9em',
                            'margin-top': '0.3em',
                          }}
                        >
                          Next on: {nextOnTime()}
                        </span>
                      </Show>
                    </>
                  }
                >
                  <span style={{ color: '#4caf50', 'font-weight': 'bold' }}>
                    Playing
                  </span>
                  <Show when={nextOffTime()}>
                    <span
                      style={{
                        color: '#ccc',
                        'font-size': '0.9em',
                        'margin-top': '0.3em',
                      }}
                    >
                      Next off: {nextOffTime()}
                    </span>
                  </Show>
                </Show>
              </div>
            </>
          ),
        ],
        timerOff() ? '#ff9900' : '#4caf50'
      ),
    ];
  });

  return (
    <>
      <BaseMenu
        header={header}
        entries={entries()}
        footer={footer}
        onShow={() => {
          refreshTimerStatus();
          wifi.refresh();
          refetchOrganizationName();
          refetchCastmillNetworkName();
        }}
      />
      <Show when={customServerOpen()}>
        <ServerDialog
          initialValue={
            availableUrls.some(({ url }) => url === selectedUrl())
              ? ''
              : selectedUrl()
          }
          onSave={(url) => props.device.setBaseUrl(url)}
          onCancel={() => setCustomServerOpen(false)}
        />
      </Show>
    </>
  );
};

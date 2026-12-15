import {
  Component,
  For,
  JSX,
  createMemo,
  createSignal,
  onCleanup,
} from 'solid-js';
import { Dynamic } from 'solid-js/web';
import type { IconTypes } from 'solid-icons';
import {
  BsActivity,
  BsCalendar3,
  BsCollectionPlay,
  BsEye,
  BsGrid1x2,
  BsHddStack,
  BsLightningCharge,
  BsListUl,
  BsPhone,
  BsTools,
  BsCloudArrowDown,
  BsDisplay,
} from 'solid-icons/bs';
import {
  DetailsSummary,
  LoadingOverlay,
  formatRelativeTimeLocalized,
  revealTab,
  tabKeyTarget,
  useToast,
} from '@castmill/ui-common';
import { Device } from '../interfaces/device.interface';
import { Channels } from './channels';
import { DeviceNowPlaying } from './device-now-playing';
import { Maintainance } from './maintainance';
import { AndromotePanel } from './andromote-panel';
import { createAndromoteController } from './andromote-controller';
import { DeviceLogs } from './device-events';
import { DeviceDetails, DeviceUpdate } from './device-details';
import { DevicesService } from '../services/devices.service';
import { DeviceCache } from './device-cache';
import { DevicePreview } from './device-preview';
import { DeviceTelemetry } from './device-telemetry';
import { DeviceOsUpdate } from './device-os-update';
import { DeviceDisplays } from './device-displays';
import { DeviceSchedule } from './device-schedule';
import { DeviceInfo } from './device-info';
import { DeviceLocation } from './device-location';
import { DeviceHealth } from './device-health';
import { DeviceAutomations } from './device-automations';
import { AddonStore } from '../../common/interfaces/addon-store';
import './device-view.scss';

interface DeviceSection {
  id: string;
  title: () => string;
  icon: IconTypes;
  content: () => JSX.Element;
  /** Shown only while this is true (default: always). */
  visible?: () => boolean;
}

const LAST_SEEN_REFRESH_MS = 30_000;

const DeviceView: Component<{
  baseUrl: string;
  device: Device;
  organization_id: string;
  store?: AddonStore;
  onChange?: (device: Device) => void;
  t?: (key: string, params?: Record<string, any>) => string;
}> = (props) => {
  const t = props.t || ((key: string) => key);

  const toast = useToast();
  const [loading, setLoading] = createSignal(false);
  const [activeId, setActiveId] = createSignal('overview');
  const [now, setNow] = createSignal(Date.now());
  const lastSeenTimer = setInterval(
    () => setNow(Date.now()),
    LAST_SEEN_REFRESH_MS
  );
  onCleanup(() => clearInterval(lastSeenTimer));

  const canEdit = () =>
    !props.store?.permissions ||
    props.store.permissions.matrix.devices.includes('update');

  const canRemoteAccess = () =>
    !!props.store?.permissions?.matrix?.devices?.includes('remote_access');

  // Allowing a player to recover the device: admins and device managers.
  const canRecover = () =>
    !!props.store?.permissions?.matrix?.devices?.includes('recover');

  const remoteSupported = () =>
    props.device.info?.capabilities?.remote_management === true;

  // Shared by the Maintenance shortcut and the Remote tab; polls only while
  // one of them is shown.
  const andromote = createAndromoteController({
    get baseUrl() {
      return props.baseUrl;
    },
    get organizationId() {
      return props.organization_id;
    },
    get deviceId() {
      return props.device.id;
    },
    get canRemoteAccess() {
      return canRemoteAccess();
    },
    get socket() {
      return props.store?.socket as any;
    },
    poll: () => activeId() === 'maintenance' || activeId() === 'remote',
    t,
  });

  const updateDevice = async (device: DeviceUpdate) => {
    setLoading(true);

    try {
      const [updatedDevice] = await Promise.all([
        DevicesService.updateDevice(
          props.baseUrl,
          props.organization_id,
          props.device.id,
          device
        ),
        new Promise((resolve) => setTimeout(resolve, 300)),
      ]);
      const report = props.device.orientation_status;
      props.onChange?.({
        ...updatedDevice,
        ...(report?.orientation === updatedDevice.orientation
          ? { orientation_status: report }
          : {}),
      });
      toast.success(t('devices.orientation.saved'));
      return true;
    } catch (err) {
      toast.error(t('devices.orientation.saveError'));
      console.error('Error updating device:', err);
      return false;
    } finally {
      setLoading(false);
    }
  };

  const lastSeen = () => {
    if (props.device.online) return '';
    if (!props.device.last_online) return t('devices.details.neverSeen');
    now();
    return t('devices.details.lastSeen', {
      time: formatRelativeTimeLocalized(
        props.device.last_online,
        props.store?.i18n?.locale()
      ),
    });
  };

  const summaryChips = () =>
    [
      props.device.info?.appType,
      props.device.info?.appVersion || props.device.version,
      props.device.info?.capabilities?.orientation
        ? `${props.device.orientation ?? 0}°`
        : undefined,
    ].filter(Boolean) as string[];

  const allSections: DeviceSection[] = [
    {
      id: 'overview',
      title: () => t('devices.details.overview'),
      icon: BsGrid1x2,
      content: () => (
        <div class="device-overview">
          <DeviceNowPlaying
            baseUrl={props.baseUrl}
            organizationId={props.organization_id}
            device={props.device}
            store={props.store}
            t={t}
          />
          <DeviceHealth baseUrl={props.baseUrl} device={props.device} t={t} />
          <DeviceDetails
            device={props.device}
            store={props.store}
            onSubmit={updateDevice}
            t={t}
          />
          <DeviceInfo device={props.device} t={t} />
          <DeviceLocation
            device={props.device}
            canEdit={canEdit()}
            onSubmit={updateDevice}
            t={t}
          />
        </div>
      ),
    },
    {
      id: 'channels',
      title: () => t('common.channels'),
      icon: BsCollectionPlay,
      content: () => (
        <Channels
          baseUrl={props.baseUrl}
          organizationId={props.organization_id}
          device={props.device}
          store={props.store}
          t={t}
        />
      ),
    },
    {
      id: 'schedule',
      title: () => t('devices.details.schedule'),
      icon: BsCalendar3,
      content: () => (
        <DeviceSchedule baseUrl={props.baseUrl} device={props.device} t={t} />
      ),
    },
    // Castmill OS devices: OS updates (castmill-os ADR-0010). Appears as
    // soon as the device's first report arrives.
    {
      id: 'os-update',
      title: () => t('devices.osUpdate.title'),
      icon: BsCloudArrowDown,
      visible: () =>
        !!props.device.os_status ||
        props.device.info?.appType === 'Castmill OS',
      content: () => (
        <DeviceOsUpdate
          baseUrl={props.baseUrl}
          organizationId={props.organization_id}
          device={props.device}
          onChange={(update) =>
            props.onChange?.({ ...props.device, ...update })
          }
          t={t}
        />
      ),
    },
    // Castmill OS devices: the screens of the PC and its video walls
    // (castmill-os ADR-0013). Appears once the device has reported them.
    {
      id: 'displays',
      title: () => t('devices.displays.title'),
      icon: BsDisplay,
      // Every Castmill OS device has the tab: without a report it says what
      // is missing, where an absent tab would say nothing.
      visible: () =>
        !!props.device.displays_report ||
        !!props.device.os_status ||
        props.device.info?.appType === 'Castmill OS',
      content: () => (
        <DeviceDisplays
          baseUrl={props.baseUrl}
          device={props.device}
          canEdit={canEdit()}
          t={t}
        />
      ),
    },
    {
      id: 'automations',
      title: () => t('automations.device.title'),
      icon: BsLightningCharge,
      content: () => (
        <DeviceAutomations
          baseUrl={props.baseUrl}
          device={props.device}
          t={t}
        />
      ),
    },
    {
      id: 'preview',
      title: () => t('common.preview'),
      icon: BsEye,
      content: () => (
        <DevicePreview baseUrl={props.baseUrl} device={props.device} t={t} />
      ),
    },
    {
      id: 'telemetry',
      title: () => t('common.telemetry'),
      icon: BsActivity,
      content: () => (
        <DeviceTelemetry baseUrl={props.baseUrl} device={props.device} t={t} />
      ),
    },
    {
      id: 'events',
      title: () => t('common.events'),
      icon: BsListUl,
      content: () => (
        <DeviceLogs baseUrl={props.baseUrl} device={props.device} t={props.t} />
      ),
    },
    {
      id: 'cache',
      title: () => t('common.cache'),
      icon: BsHddStack,
      content: () => (
        <DeviceCache
          baseUrl={props.baseUrl}
          device={props.device}
          t={props.t}
        />
      ),
    },
    {
      id: 'maintenance',
      title: () => t('common.maintainance'),
      icon: BsTools,
      content: () => (
        <Maintainance
          baseUrl={props.baseUrl}
          organizationId={props.organization_id}
          device={props.device}
          onDeviceUpdated={(device) => {
            props.onChange?.({ ...props.device, ...device });
          }}
          andromote={andromote}
          onManageRemote={() => showSection('remote')}
          canRecover={canRecover()}
          t={t}
        />
      ),
    },
    // Andromote remote management on rooted Android players.
    {
      id: 'remote',
      title: () => t('devices.andromote.tabTitle'),
      icon: BsPhone,
      visible: () => remoteSupported() || !!andromote.installation(),
      content: () => (
        <div class="device-panel-stack">
          <AndromotePanel
            baseUrl={props.baseUrl}
            organizationId={props.organization_id}
            deviceId={props.device.id}
            canRemoteAccess={canRemoteAccess()}
            supported={remoteSupported()}
            controller={andromote}
            formatDate={props.store?.i18n?.formatDate}
            t={t}
          />
        </div>
      ),
    },
  ];

  // Same array while the visible sections don't change: live status updates
  // must not remount the open panel (unsaved edits would be lost).
  const sections = createMemo(
    () =>
      allSections.filter((section) => !section.visible || section.visible()),
    undefined,
    {
      equals: (a, b) =>
        a.length === b.length && a.every((section, i) => section === b[i]),
    }
  );
  // The selected section is kept by id, so it stays selected when a section
  // appears or disappears.
  const activeIndex = () =>
    Math.max(
      0,
      sections().findIndex((section) => section.id === activeId())
    );

  const activeSection = createMemo(() => sections()[activeIndex()]);

  const tabId = (index: number) => `device-${props.device.id}-tab-${index}`;
  const panelId = () => `device-${props.device.id}-panel`;
  // By section id: tabs move when a section appears.
  const tabRefs: Record<string, HTMLButtonElement> = {};

  const selectSection = (index: number, focus = false) => {
    setActiveId(sections()[index].id);
    revealTab(tabRefs[sections()[index].id], focus);
  };

  const showSection = (id: string) => {
    const index = sections().findIndex((section) => section.id === id);
    if (index >= 0) selectSection(index, true);
  };

  const onTabKeyDown = (event: KeyboardEvent) => {
    const next = tabKeyTarget(event, activeIndex(), sections().length);
    if (next !== undefined) selectSection(next, true);
  };

  return (
    <div class="device-view">
      <DetailsSummary
        label={t('common.status')}
        pills={[
          {
            label: props.device.online
              ? t('common.online')
              : t('common.offline'),
            tone: props.device.online ? 'success' : 'error',
            dot: true,
          },
        ]}
        note={lastSeen()}
        chips={summaryChips()}
        copy={{
          value: props.device.id,
          label: t('devices.details.copyId'),
          prefix: t('common.id'),
          copiedMessage: t('devices.details.copied'),
          onError: () => toast.error(t('devices.details.copyFailed')),
        }}
      />

      <nav class="device-sections">
        <div
          class="device-sections-list"
          role="tablist"
          aria-label={t('devices.details.sections')}
        >
          <For each={sections()}>
            {(section, index) => (
              <button
                ref={(el) => (tabRefs[section.id] = el)}
                type="button"
                role="tab"
                id={tabId(index())}
                class="device-section-tab"
                classList={{ active: activeIndex() === index() }}
                aria-selected={activeIndex() === index()}
                aria-controls={panelId()}
                tabIndex={activeIndex() === index() ? 0 : -1}
                title={section.title()}
                onClick={() => selectSection(index())}
                onKeyDown={onTabKeyDown}
              >
                <Dynamic component={section.icon} aria-hidden="true" />
                <span class="device-section-label">{section.title()}</span>
              </button>
            )}
          </For>
        </div>
      </nav>

      <div
        class="device-section-panel"
        role="tabpanel"
        id={panelId()}
        aria-labelledby={tabId(activeIndex())}
      >
        {activeSection().content()}
      </div>
      <LoadingOverlay show={loading()} />
    </div>
  );
};

export default DeviceView;

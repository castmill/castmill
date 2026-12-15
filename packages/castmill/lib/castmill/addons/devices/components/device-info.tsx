import { Component, For } from 'solid-js';
import { SectionCard, formatTimestamp } from '@castmill/ui-common';
import { Device } from '../interfaces/device.interface';

interface InfoField {
  id: string;
  label: string;
  value?: string | null;
  optional?: boolean;
  wide?: boolean;
  warning?: boolean;
}

export const DeviceInfo: Component<{
  device: Device;
  t: (key: string, params?: Record<string, any>) => string;
}> = (props) => {
  const date = (value?: Date | string | null) =>
    value ? formatTimestamp(value) : undefined;

  const capabilities = () => props.device.info?.capabilities;

  const acceleration = (hardware?: boolean) =>
    hardware === undefined
      ? undefined
      : props.t(
          hardware
            ? 'devices.info.graphicsAccelerationHardware'
            : 'devices.info.graphicsAccelerationSoftware'
        );

  // Reported by the platform, or else detected by the player.
  const gpu = () => {
    const reported = props.device.info?.graphicsAcceleration;
    return reported ? reported === 'hardware' : capabilities()?.gpu;
  };

  const count = (value?: number) =>
    typeof value === 'number' ? String(value) : undefined;

  // Reported by players that check it (Castmill OS); an empty list means
  // every format is decoded by the CPU.
  const videoDecoding = () => {
    const formats = props.device.info?.videoDecoding;
    if (!Array.isArray(formats)) return undefined;
    return formats.length
      ? formats.join(', ')
      : props.t('devices.info.videoDecodingNone');
  };

  const fields = (): InfoField[] => [
    {
      id: 'platform',
      label: props.t('devices.info.platform'),
      value: props.device.info?.appType,
    },
    {
      id: 'player-version',
      label: props.t('devices.info.playerVersion'),
      value: props.device.info?.appVersion || props.device.version,
    },
    {
      id: 'build-commit',
      label: props.t('devices.info.buildCommit'),
      value: props.device.info?.appCommit,
      optional: true,
    },
    {
      id: 'operating-system',
      label: props.t('devices.info.operatingSystem'),
      value: props.device.info?.os,
    },
    {
      id: 'hardware',
      label: props.t('devices.info.hardware'),
      value: props.device.info?.hardware,
    },
    {
      id: 'cpu',
      label: props.t('devices.info.cpu'),
      value: props.device.info?.cpu,
      optional: true,
    },
    {
      id: 'memory',
      label: props.t('devices.info.memory'),
      value: props.device.info?.memory,
      optional: true,
    },
    {
      id: 'gpu',
      label: props.t('devices.info.gpu'),
      value: props.device.info?.gpu,
      optional: true,
    },
    {
      id: 'graphics-acceleration',
      label: props.t('devices.info.graphicsAcceleration'),
      value: acceleration(gpu()),
      optional: true,
      warning: gpu() === false,
    },
    {
      id: 'css-acceleration',
      label: props.t('devices.info.cssAcceleration'),
      value: acceleration(capabilities()?.css_hardware),
      optional: true,
      warning: capabilities()?.css_hardware === false,
    },
    {
      id: 'video-decoding',
      label: props.t('devices.info.videoDecoding'),
      value: videoDecoding(),
      optional: true,
    },
    {
      id: 'display',
      label: props.t('devices.info.display'),
      value: props.device.info?.display,
      optional: true,
    },
    {
      id: 'display-outputs',
      label: props.t('devices.info.displayOutputs'),
      value: count(capabilities()?.display_outputs),
      optional: true,
    },
    {
      id: 'max-videos',
      label: props.t('devices.info.maxVideos'),
      value: count(capabilities()?.max_videos),
      optional: true,
    },
    {
      id: 'timezone',
      label: props.t('common.timezone'),
      value: props.device.timezone,
    },
    {
      id: 'last-ip',
      label: props.t('common.ip'),
      value: props.device.last_ip,
    },
    {
      id: 'environment-version',
      label: props.t('devices.info.environmentVersion'),
      value: props.device.info?.environmentVersion,
      optional: true,
    },
    {
      id: 'chromium-version',
      label: props.t('devices.info.chromiumVersion'),
      value: props.device.info?.chromiumVersion,
      optional: true,
    },
    {
      id: 'v8-version',
      label: props.t('devices.info.v8Version'),
      value: props.device.info?.v8Version,
      optional: true,
    },
    {
      id: 'node-version',
      label: props.t('devices.info.nodeVersion'),
      value: props.device.info?.nodeVersion,
      optional: true,
    },
    {
      id: 'added-on',
      label: props.t('common.addedOn'),
      value: date(props.device.inserted_at),
    },
    {
      id: 'updated-on',
      label: props.t('common.lastUpdatedOn'),
      value: date(props.device.updated_at),
    },
    {
      id: 'user-agent',
      label: props.t('devices.info.userAgent'),
      value: props.device.info?.userAgent || props.device.user_agent,
      wide: true,
    },
  ];

  return (
    <SectionCard class="device-info" title={props.t('devices.info.title')}>
      <dl class="device-info-list">
        <For each={fields().filter((field) => field.value || !field.optional)}>
          {(field) => (
            <div
              class="device-info-item"
              classList={{
                wide: field.wide,
                missing: !field.value,
                warning: field.warning,
              }}
              data-field={field.id}
            >
              <dt>{field.label}</dt>
              <dd>{field.value || props.t('common.notAvailable')}</dd>
            </div>
          )}
        </For>
      </dl>
    </SectionCard>
  );
};

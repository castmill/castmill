import {
  Component,
  createSignal,
  createMemo,
  createEffect,
  onCleanup,
  Show,
  For,
} from 'solid-js';
import {
  BsDeviceHdd,
  BsMemory,
  BsCpu,
  BsBarChartFill,
  BsGlobe,
  BsThermometerHalf,
  BsFan,
  BsBatteryFull,
  BsClock,
  BsLightningFill,
  BsActivity,
  BsArrowClockwise,
  BsWifiOff,
} from 'solid-icons/bs';
import {
  LoadingOverlay,
  SectionCardHeader,
  formatBytes,
  Notice,
} from '@castmill/ui-common';
import { Device } from '../interfaces/device.interface';
import { DevicesService } from '../services/devices.service';
import styles from './device-telemetry.module.scss';
import { DeviceIconButton } from './device-section';
import { formatUptime } from './format-uptime';
import { DeviceHistory, createHistory } from './device-history';

interface TelemetryData {
  storage?: { totalBytes: number; usedBytes: number };
  memory?: { totalBytes: number; usedBytes: number };
  cpuUsagePercent?: number;
  cpuLoadAvg?: { one: number; five: number; fifteen: number };
  temperatures?: Array<{ label: string; celsius: number }>;
  fanSpeeds?: Array<{ label: string; rpm: number }>;
  network?: {
    type?: string;
    wifiSignalStrengthPercent?: number;
    ssid?: string;
    ipAddress?: string;
  };
  battery?: { levelPercent: number; isCharging: boolean };
  uptimeSeconds?: number;
}

/**
 * Returns a color based on usage percentage.
 * Green when plenty of free space, yellow when getting low, red when critical.
 */
const getUsageColor = (usedPercent: number): string => {
  if (usedPercent >= 90) return 'var(--cm-error)'; // red — critical
  if (usedPercent >= 70) return 'var(--cm-warning)'; // yellow — warning
  return 'var(--cm-success)'; // green — healthy
};

/**
 * Returns a color for CPU load (higher = worse).
 */
const getCpuColor = (percent: number): string => {
  if (percent >= 80) return 'var(--cm-error)';
  if (percent >= 50) return 'var(--cm-warning)';
  return 'var(--cm-success)';
};

/**
 * Returns a color for temperature readings.
 */
const getTempColor = (celsius: number): string => {
  if (celsius >= 80) return 'var(--cm-error)';
  if (celsius >= 60) return 'var(--cm-warning)';
  return 'var(--cm-success)';
};

/**
 * Returns a color for WiFi signal strength.
 */
const getSignalColor = (percent: number): string => {
  if (percent < 40) return 'var(--cm-error)';
  if (percent < 70) return 'var(--cm-warning)';
  return 'var(--cm-success)';
};

/**
 * A percentage as shown on the cards: whole numbers, 0-100. Players report
 * CPU usage (and some, signal or battery) with many decimals.
 */
export const formatPercent = (value: number): string =>
  `${Math.round(Math.min(100, Math.max(0, value)))}%`;

/**
 * ProgressBar component used for storage, memory, CPU gauges.
 */
const ProgressBar: Component<{ percent: number; color: string }> = (props) => {
  return (
    <div class={styles.progressBarContainer}>
      <div
        class={styles.progressBarFill}
        style={{
          width: `${Math.min(100, Math.max(0, props.percent))}%`,
          background: props.color,
        }}
      />
    </div>
  );
};

/**
 * WiFi signal bars component.
 */
const SignalBars: Component<{ percent: number }> = (props) => {
  const color = getSignalColor(props.percent);
  const bars = 5;
  const activeBars = Math.round((props.percent / 100) * bars);

  return (
    <div class={styles.signalBars}>
      <For each={Array.from({ length: bars }, (_, i) => i)}>
        {(i) => (
          <div
            class={`${styles.signalBar} ${i < activeBars ? styles.signalBarActive : ''}`}
            style={{
              height: `${((i + 1) / bars) * 100}%`,
              background: i < activeBars ? color : undefined,
            }}
          />
        )}
      </For>
    </div>
  );
};

export const DeviceTelemetry: Component<{
  baseUrl: string;
  device: Device;
  locale?: string;
  t?: (key: string, params?: Record<string, any>) => string;
}> = (props) => {
  const t = props.t || ((key: string) => key);
  const [telemetry, setTelemetry] = createSignal<TelemetryData | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const history = createHistory(props);
  let trend: HTMLSelectElement | undefined;
  const Link: Component<{ name: string; metric: string }> = (link) => (
    <Show
      when={history.findMetric(link.metric)}
      fallback={t(`devices.telemetry.${link.name}`)}
    >
      {(metric) => (
        <button
          type="button"
          class={styles.trendLink}
          onClick={() => {
            history.select(metric());
            trend?.focus();
          }}
        >
          {t(`devices.telemetry.${link.name}`)} ↓
        </button>
      )}
    </Show>
  );

  const [refresh, setRefresh] = createSignal(0);
  const deviceId = createMemo(() => props.device.id);
  const online = createMemo(() => props.device.online);
  createEffect(() => {
    refresh();
    setTelemetry(null);
    setError(null);
    setLoading(false);
    if (!online()) return;
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    setLoading(true);
    DevicesService.getDeviceTelemetry(
      props.baseUrl,
      deviceId(),
      controller.signal
    )
      .then((data) => {
        if (!controller.signal.aborted) setTelemetry(data);
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(String(err));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
  });

  const hasData = () => {
    const d = telemetry();
    if (!d) return false;
    return (
      d.storage ||
      d.memory ||
      d.cpuUsagePercent !== undefined ||
      d.cpuLoadAvg ||
      d.temperatures?.length ||
      d.fanSpeeds?.length ||
      d.network ||
      d.battery ||
      d.uptimeSeconds !== undefined
    );
  };

  return (
    <div class={styles.container}>
      <SectionCardHeader
        icon={BsActivity}
        title={t('common.telemetry')}
        description={t('devices.telemetry.description')}
        actions={
          <DeviceIconButton
            icon={BsArrowClockwise}
            label={t('devices.telemetry.refresh')}
            disabled={loading()}
            onClick={() => {
              setRefresh((n) => n + 1);
              history.refresh();
            }}
          />
        }
      />
      <Show
        when={props.device.online}
        fallback={
          <Notice tone="warning" icon={BsWifiOff}>
            <p>{t('devices.telemetry.offlineWarning')}</p>
          </Notice>
        }
      >
        <Show when={error()}>
          <Notice tone="error">
            <p>{error()}</p>
          </Notice>
        </Show>

        <Show
          when={hasData()}
          fallback={
            <Show when={!loading() && !error()}>
              <div class={styles.noData}>{t('devices.telemetry.noData')}</div>
            </Show>
          }
        >
          <div class={styles.grid}>
            {/* Storage Card */}
            <Show when={telemetry()?.storage}>
              {(storage) => {
                const usedPercent = () =>
                  storage().totalBytes > 0
                    ? (100 * storage().usedBytes) / storage().totalBytes
                    : 0;
                return (
                  <div class={styles.card}>
                    <div class={styles.cardHeader}>
                      <span class={styles.cardIcon}>
                        <BsDeviceHdd />
                      </span>
                      <Link name="storage" metric="storage" />
                    </div>
                    <div
                      class={styles.cardValue}
                      style={{ color: getUsageColor(usedPercent()) }}
                    >
                      {usedPercent().toLocaleString(props.locale, {
                        maximumFractionDigits: 2,
                      })}
                      %
                    </div>
                    <ProgressBar
                      percent={usedPercent()}
                      color={getUsageColor(usedPercent())}
                    />
                    <div class={styles.cardDetail}>
                      {formatBytes(storage().usedBytes)} /{' '}
                      {formatBytes(storage().totalBytes)}
                    </div>
                  </div>
                );
              }}
            </Show>

            {/* Memory Card */}
            <Show when={telemetry()?.memory}>
              {(memory) => {
                const usedPercent = () =>
                  memory().totalBytes > 0
                    ? Math.round(
                        (memory().usedBytes / memory().totalBytes) * 100
                      )
                    : 0;
                const showPercent = () => memory().totalBytes > 0;
                return (
                  <div class={styles.card}>
                    <div class={styles.cardHeader}>
                      <span class={styles.cardIcon}>
                        <BsMemory />
                      </span>
                      <Link name="memory" metric="memory" />
                    </div>
                    <Show
                      when={showPercent()}
                      fallback={
                        <div class={styles.cardValue}>
                          {formatBytes(memory().usedBytes)}
                        </div>
                      }
                    >
                      <div
                        class={styles.cardValue}
                        style={{ color: getUsageColor(usedPercent()) }}
                      >
                        {usedPercent()}%
                      </div>
                      <ProgressBar
                        percent={usedPercent()}
                        color={getUsageColor(usedPercent())}
                      />
                      <div class={styles.cardDetail}>
                        {formatBytes(memory().usedBytes)} /{' '}
                        {formatBytes(memory().totalBytes)}
                      </div>
                    </Show>
                  </div>
                );
              }}
            </Show>

            {/* CPU Usage Card */}
            <Show
              when={telemetry()?.cpuUsagePercent !== undefined && telemetry()}
            >
              {(current) => {
                const percent = () => current().cpuUsagePercent!;
                return (
                  <div class={styles.card}>
                    <div class={styles.cardHeader}>
                      <span class={styles.cardIcon}>
                        <BsCpu />
                      </span>
                      <Link name="cpu" metric="cpu" />
                    </div>
                    <div
                      class={styles.cardValue}
                      style={{ color: getCpuColor(percent()) }}
                    >
                      {formatPercent(percent())}
                    </div>
                    <ProgressBar
                      percent={percent()}
                      color={getCpuColor(percent())}
                    />
                  </div>
                );
              }}
            </Show>

            {/* CPU Load Average Card */}
            <Show when={telemetry()?.cpuLoadAvg}>
              {(loadAvg) => (
                <div class={styles.card}>
                  <div class={styles.cardHeader}>
                    <span class={styles.cardIcon}>
                      <BsBarChartFill />
                    </span>
                    <Link name="cpuLoad" metric="load" />
                  </div>
                  <div class={styles.loadAvgContainer}>
                    <div class={styles.loadAvgPill}>
                      <span class={styles.loadAvgLabel}>1m</span>
                      <span class={styles.loadAvgValue}>
                        {loadAvg().one.toFixed(2)}
                      </span>
                    </div>
                    <div class={styles.loadAvgPill}>
                      <span class={styles.loadAvgLabel}>5m</span>
                      <span class={styles.loadAvgValue}>
                        {loadAvg().five.toFixed(2)}
                      </span>
                    </div>
                    <div class={styles.loadAvgPill}>
                      <span class={styles.loadAvgLabel}>15m</span>
                      <span class={styles.loadAvgValue}>
                        {loadAvg().fifteen.toFixed(2)}
                      </span>
                    </div>
                  </div>
                </div>
              )}
            </Show>

            {/* Network Card */}
            <Show when={telemetry()?.network}>
              {(network) => (
                <div class={styles.card}>
                  <div class={styles.cardHeader}>
                    <span class={styles.cardIcon}>
                      <BsGlobe />
                    </span>
                    <Link name="network" metric="wifi" />
                  </div>
                  <Show
                    when={network().wifiSignalStrengthPercent !== undefined}
                  >
                    <div
                      style={{
                        display: 'flex',
                        'align-items': 'center',
                        gap: '0.5em',
                      }}
                    >
                      <SignalBars
                        percent={network().wifiSignalStrengthPercent!}
                      />
                      <span
                        class={styles.cardValue}
                        style={{
                          'font-size': '1.1em',
                          color: getSignalColor(
                            network().wifiSignalStrengthPercent!
                          ),
                        }}
                      >
                        {formatPercent(network().wifiSignalStrengthPercent!)}
                      </span>
                    </div>
                  </Show>
                  <div class={styles.networkInfo}>
                    <Show when={network().type}>
                      <div class={styles.networkRow}>
                        <span class={styles.networkLabel}>
                          {t('devices.telemetry.connectionType')}
                        </span>
                        <span class={styles.networkValue}>
                          {network().type}
                        </span>
                      </div>
                    </Show>
                    <Show when={network().ssid}>
                      <div class={styles.networkRow}>
                        <span class={styles.networkLabel}>SSID</span>
                        <span class={styles.networkValue}>
                          {network().ssid}
                        </span>
                      </div>
                    </Show>
                    <Show when={network().ipAddress}>
                      <div class={styles.networkRow}>
                        <span class={styles.networkLabel}>IP</span>
                        <span class={styles.networkValue}>
                          {network().ipAddress}
                        </span>
                      </div>
                    </Show>
                  </div>
                </div>
              )}
            </Show>

            {/* Temperature Card */}
            <Show
              when={
                telemetry()?.temperatures &&
                telemetry()!.temperatures!.length > 0
              }
            >
              <div class={styles.card}>
                <div class={styles.cardHeader}>
                  <span class={styles.cardIcon}>
                    <BsThermometerHalf />
                  </span>
                  <Link name="temperature" metric="temp" />
                </div>
                <div class={styles.tempList}>
                  <For each={telemetry()!.temperatures!}>
                    {(temp) => (
                      <div class={styles.tempItem}>
                        <span class={styles.tempLabel}>{temp.label}</span>
                        <span
                          class={styles.tempValue}
                          style={{ color: getTempColor(temp.celsius) }}
                        >
                          {temp.celsius.toFixed(1)}°C
                        </span>
                      </div>
                    )}
                  </For>
                </div>
              </div>
            </Show>

            {/* Fan Speed Card */}
            <Show
              when={
                telemetry()?.fanSpeeds && telemetry()!.fanSpeeds!.length > 0
              }
            >
              <div class={styles.card}>
                <div class={styles.cardHeader}>
                  <span class={styles.cardIcon}>
                    <BsFan />
                  </span>
                  <Link name="fanSpeed" metric="fan" />
                </div>
                <div class={styles.fanList}>
                  <For each={telemetry()!.fanSpeeds!}>
                    {(fan) => (
                      <div class={styles.fanItem}>
                        <span class={styles.fanLabel}>{fan.label}</span>
                        <span class={styles.fanValue}>{fan.rpm} RPM</span>
                      </div>
                    )}
                  </For>
                </div>
              </div>
            </Show>

            {/* Battery Card */}
            <Show when={telemetry()?.battery}>
              {(battery) => {
                const color = () => getUsageColor(100 - battery().levelPercent);
                return (
                  <div class={styles.card}>
                    <div class={styles.cardHeader}>
                      <span class={styles.cardIcon}>
                        <BsBatteryFull />
                      </span>
                      <Link name="battery" metric="battery" />
                    </div>
                    <div class={styles.batteryContainer}>
                      <span class={styles.cardValue} style={{ color: color() }}>
                        {formatPercent(battery().levelPercent)}
                      </span>
                      <Show when={battery().isCharging}>
                        <span class={styles.chargingIcon}>
                          <BsLightningFill /> {t('devices.telemetry.charging')}
                        </span>
                      </Show>
                    </div>
                    <ProgressBar
                      percent={battery().levelPercent}
                      color={color()}
                    />
                  </div>
                );
              }}
            </Show>

            {/* Uptime Card */}
            <Show when={telemetry()?.uptimeSeconds !== undefined}>
              <div class={styles.card}>
                <div class={styles.cardHeader}>
                  <span class={styles.cardIcon}>
                    <BsClock />
                  </span>
                  {t('devices.telemetry.uptime')}
                </div>
                <div class={styles.cardValue} style={{ 'font-size': '1.1em' }}>
                  {formatUptime(telemetry()!.uptimeSeconds!, t)}
                </div>
              </div>
            </Show>
          </div>
        </Show>

        <Show when={loading()}>
          <div class={styles.liveLoading}>
            <LoadingOverlay show />
          </div>
        </Show>
      </Show>
      <DeviceHistory
        history={history}
        live={telemetry()}
        t={t}
        locale={props.locale}
        selector={(el) => (trend = el)}
      />
    </div>
  );
};

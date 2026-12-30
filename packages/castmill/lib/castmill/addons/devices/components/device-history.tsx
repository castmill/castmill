import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  onMount,
  Show,
} from 'solid-js';
import { InfoTip, Notice } from '@castmill/ui-common';
import type { TranslateFn } from '../../common/interfaces/addon-store';
import {
  ranges,
  type HistoryRange,
  type TelemetryHistory,
  type TrendPoint,
} from '../interfaces/telemetry-history';
import { DevicesService } from '../services/devices.service';
import {
  connectionState,
  end,
  minute,
  playbackColor,
  playbackState,
  scheduledTotals,
  timeline,
  track,
  trendPaths,
  type Row,
} from './history-chart';
import { formatUptime } from './format-uptime';
import styles from './device-history.module.scss';

const metrics = [
  'cpu',
  'memory',
  'storage',
  'wifi',
  'battery',
  'load',
  'temp0',
  'temp1',
  'temp2',
  'temp3',
  'fan0',
  'fan1',
];
const unit = (key: string) =>
  key.startsWith('temp')
    ? '°C'
    : key.startsWith('fan')
      ? 'RPM'
      : key === 'load'
        ? ''
        : '%';

export function createHistory(props: {
  baseUrl: string;
  device: { id: string; online: boolean };
}) {
  const [range, setRange] = createSignal<HistoryRange>('24h');
  const [revision, update] = createSignal(0);
  const [data, setData] = createSignal<TelemetryHistory>();
  const [error, setError] = createSignal(false);
  const [loading, setLoading] = createSignal(false);
  const [selected, select] = createSignal('');
  const [showConnection, setShowConnection] = createSignal(false);
  const [showSchedule, setShowSchedule] = createSignal(true);
  const refresh = () => update((n) => n + 1);
  const deviceId = createMemo(() => props.device.id);
  const online = createMemo(() => props.device.online);
  const query = createMemo(() => ({
    id: deviceId(),
    base: props.baseUrl,
    range: range(),
  }));
  let previous: ReturnType<typeof query> | undefined;
  createEffect(() => {
    const request = query();
    online();
    revision();
    if (request !== previous) setData(undefined);
    previous = request;
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    setLoading(true);
    setError(false);
    DevicesService.getTelemetryHistory(
      request.base,
      request.id,
      request.range,
      controller.signal
    )
      .then((result) => {
        if (!controller.signal.aborted) setData(result);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
  });
  onMount(() => {
    const visibleRefresh = () => {
      if (!document.hidden) refresh();
    };
    const timer = setInterval(visibleRefresh, 5 * minute);
    document.addEventListener('visibilitychange', visibleRefresh);
    onCleanup(() => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', visibleRefresh);
    });
  });
  const series = createMemo(() => {
    const values = data()?.trends ?? {};
    const result = new Map<string, TrendPoint[]>();
    for (const key of metrics) {
      const points = values[key]
        ?.filter((p) => p.count > 0)
        .sort((a, b) => a.at - b.at);
      if (points?.length) result.set(key, points);
    }
    return result;
  });
  const available = createMemo(() => Array.from(series().keys()));
  const peak = (key: string) =>
    Math.max(...(series().get(key) ?? []).map((p) => p.max));
  const findMetric = (name: string) => {
    const matching = available().filter((key) => key.startsWith(name));
    if (name === 'temp') matching.sort((a, b) => peak(b) - peak(a));
    return matching[0];
  };
  const metric = createMemo(() =>
    series().has(selected())
      ? selected()
      : available()[0]?.startsWith('temp')
        ? findMetric('temp')
        : (available()[0] ?? '')
  );
  const points = createMemo(() => series().get(metric()) ?? []);
  return {
    range,
    setRange,
    data,
    loading,
    error,
    refresh,
    available,
    metric,
    points,
    select,
    showConnection,
    setShowConnection,
    showSchedule,
    setShowSchedule,
    findMetric,
  };
}

type Props = {
  history: ReturnType<typeof createHistory>;
  live?: {
    temperatures?: { label: string }[];
    fanSpeeds?: { label: string }[];
  } | null;
  t: TranslateFn;
  locale?: string;
  selector: (el: HTMLSelectElement) => void;
};

export function DeviceHistory(props: Props) {
  const h = props.history;
  const name = createUniqueId();
  const text = (key: string) => props.t(`devices.telemetry.history.${key}`);
  return (
    <section class={styles.history} aria-busy={h.loading()}>
      <div class={styles.header}>
        <h3>{text('title')}</h3>
        <div class={styles.ranges} role="radiogroup" aria-label={text('title')}>
          <For each={ranges}>
            {(range) => (
              <label>
                <input
                  type="radio"
                  name={name}
                  checked={h.range() === range}
                  onChange={() => h.setRange(range)}
                />
                <span>{text(range)}</span>
              </label>
            )}
          </For>
        </div>
      </div>
      <Show when={h.error()}>
        <Notice tone="error">{text('error')}</Notice>
      </Show>
      <Show when={h.loading() && !h.data()}>
        <span role="status">{props.t('common.loading')}</span>
      </Show>
      <Show when={h.data()}>
        {(data) => <Chart {...props} data={data()} />}
      </Show>
    </section>
  );
}

function Chart(props: Props & { data: TelemetryHistory }) {
  const h = props.history;
  const text = (key: string) => props.t(`devices.telemetry.history.${key}`);
  const label = (key: string) => {
    if (['unknown', 'online'].includes(key)) return props.t(`common.${key}`);
    if (key === 'disconnected' && props.data.connectionOnly)
      return text('notConnected');
    return text(key);
  };
  const sensorLabels = createMemo(() => {
    const labels = { ...props.data.sensorLabels };
    // Older players assigned slots in first-seen order. Use a complete live
    // list only when no saved mapping exists for that sensor family.
    const fallback = (prefix: string, sensors?: { label: string }[]) => {
      if (
        !sensors?.length ||
        Object.keys(labels).some((key) => key.startsWith(prefix))
      )
        return;
      const keys = h.available().filter((key) => key.startsWith(prefix));
      const names = sensors.map((sensor) => sensor.label?.trim());
      if (
        keys.length !== names.length ||
        names.some((name) => !name) ||
        new Set(names).size !== names.length ||
        keys.some((key, index) => key !== `${prefix}${index}`)
      )
        return;
      keys.forEach((key, index) => (labels[key] = names[index]));
    };
    fallback('temp', props.live?.temperatures);
    fallback('fan', props.live?.fanSpeeds);
    return labels;
  });
  const metricName = (key: string) => {
    const sensor = key.match(/^(temp|fan)(\d)$/);
    const sensorLabel = sensorLabels()[key];
    if (sensor && sensorLabel) return sensorLabel;
    const names: Record<string, string> = {
      temp: 'temperature',
      fan: 'fanSpeed',
      wifi: 'wifiSignal',
      load: 'cpuLoad',
    };
    const name = sensor?.[1] ?? key;
    const suffix = sensor
      ? ` ${Number(sensor[2]) + 1}`
      : key === 'load'
        ? ` (5${props.t('devices.telemetry.minutesShort')})`
        : '';
    return `${props.t(`devices.telemetry.${names[name] ?? name}`)}${suffix}`;
  };
  const metricLabel = (key: string) => `${metricName(key)} ${unit(key)}`.trim();
  const clock = createMemo(() => {
    const formatters = (timeZone: string) => {
      const day = { month: 'short', day: 'numeric', timeZone } as const;
      const time = { hour: '2-digit', minute: '2-digit', timeZone } as const;
      return {
        day: new Intl.DateTimeFormat(props.locale, day),
        time: new Intl.DateTimeFormat(props.locale, {
          ...time,
          hourCycle: 'h23',
        }),
        seconds: new Intl.DateTimeFormat(props.locale, {
          ...time,
          second: '2-digit',
          hourCycle: 'h23',
        }),
        fmt: new Intl.DateTimeFormat(props.locale, {
          ...day,
          ...time,
          hourCycle: 'h23',
          timeZoneName: 'shortOffset',
        }),
      };
    };
    const zone = props.data.timezone;
    try {
      if (zone) return { zone, ...formatters(zone) };
    } catch {
      // An older browser may not know the device's time zone.
    }
    return {
      zone: `${label('unknown')} (UTC)`,
      ...formatters('UTC'),
    };
  });
  const date = (ms: number | null) =>
    ms == null ? '—' : clock().fmt.format(ms);
  const number = (n: number) =>
    n.toLocaleString(props.locale, { maximumFractionDigits: 2 });
  const duration = (ms: number) =>
    ms > 0 && ms < minute
      ? `<1${props.t('devices.telemetry.minutesShort')}`
      : formatUptime(ms / 1000, props.t);
  const describe = (r: Row, includeSchedule = true) => {
    const state = playbackState(r);
    const connection = connectionState(r);
    const onlyConnection = props.data.connectionOnly;
    const pending =
      !onlyConnection && r.state === 'disconnected' && state !== 'scheduledOff';
    const observation =
      r.state === 'off' && r.expected === false ? 'scheduledStandby' : r.state;
    return [
      !onlyConnection &&
        !['unknown', 'disconnected', 'online'].includes(observation) &&
        label(observation),
      pending
        ? text('disconnected')
        : !r.state.startsWith('offline_') &&
          (onlyConnection || connection !== 'unknown') &&
          label(connection),
      r.reason && text(r.reason),
      includeSchedule && scheduleLabel(r),
    ]
      .filter(Boolean)
      .join(' · ');
  };
  const scheduleLabel = (r: Row) =>
    [
      r.always ? text('alwaysOn') : r.expected && text('on'),
      r.expected === false && text('outside'),
      r.mode && !r.always && text(r.mode),
    ]
      .filter(Boolean)
      .join(' · ');
  const hint = (row: Row) => {
    if (props.data.connectionOnly) return;
    const state = playbackState(row);
    if (state === 'scheduledOff' && row.state === 'off')
      return text('standbyHint');
    if (state === 'scheduledOff') return text('powerHint');
    if (row.grace && state === 'noData') return text('transition');
    if (row.state === 'unknown' && row.connected == null)
      return text('noHistory');
  };
  const verdict = (row: Row) => {
    if (row.grace) return text('scheduleChange');
    const state = playbackState(row);
    return text(state === 'playing' && row.expected ? 'asExpected' : state);
  };
  const summary = createMemo(() => {
    const points = h.points();
    const count = points.reduce((total, p) => total + p.count, 0);
    if (!count) return;
    return {
      count,
      min: Math.min(...points.map((p) => p.min)),
      max: Math.max(...points.map((p) => p.max)),
      avg: points.reduce((total, p) => total + p.avg * p.count, 0) / count,
    };
  });
  const rows = createMemo(() => timeline(props.data));
  const totals = createMemo(() => scheduledTotals(rows()));
  const observed = () => totals().playing + totals().interruptions;
  const KpiLabel = (p: { name: string }) => (
    <dt>
      {text(p.name)}
      <InfoTip label={text(p.name)} text={text(`${p.name}Help`)} />
    </dt>
  );
  const availability = () =>
    observed()
      ? (totals().playing / observed()).toLocaleString(props.locale, {
          style: 'percent',
          maximumFractionDigits: 2,
        })
      : '—';
  const latest = createMemo(() => {
    const last = rows().at(-1);
    // An online heartbeat often precedes the upload for the current minute.
    const previous = rows().at(-2);
    if (
      last?.state === 'online' &&
      previous &&
      previous.expected === last.expected &&
      previous.to === props.data.through &&
      last.to - last.from < 6 * minute
    )
      return previous;
    return last;
  });
  const latestStatus = createMemo(() => {
    const row = latest();
    if (!row) return;
    const state = playbackState(row);
    if (row.state === 'disconnected' && state === 'noData') {
      return { color: 'notConnected', title: text('disconnected') };
    }
    return {
      color: row.grace ? 'transition' : playbackColor(row),
      title: verdict(row),
      detail: describe(row, state === 'issue') || text('noHistory'),
    };
  });
  const [width, setWidth] = createSignal(300);
  const [position, setPosition] = createSignal(1);
  const [inspecting, setInspecting] = createSignal(false);
  const timeTicks = createMemo(() => {
    const divisions =
      width() >= 760 ? 6 : width() >= 520 ? 4 : width() >= 280 ? 2 : 1;
    return Array.from({ length: divisions + 1 }, (_, i) => {
      const fraction = i / divisions;
      const time =
        props.data.from + fraction * (props.data.to - props.data.from);
      return {
        left: `${fraction * 100}%`,
        label:
          h.range() === '24h'
            ? clock().time.format(time)
            : clock().day.format(time),
        day:
          h.range() === '24h' &&
          (i === 0 || i === divisions) &&
          clock().day.format(time),
        time,
      };
    });
  });
  const reading = (value: number) =>
    `${number(value)}\u00a0${unit(h.metric())}`.trim();
  let plot: HTMLDivElement | undefined;
  onMount(() => {
    if (!plot || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width)
        setWidth(Math.max(1, Math.round(entry.contentRect.width)));
    });
    observer.observe(plot);
    onCleanup(() => observer.disconnect());
  });
  const actual = createMemo(() =>
    props.data.connectionOnly ? undefined : track(rows(), props.data, width())
  );
  const connection = createMemo(() =>
    props.data.connectionOnly || h.showConnection()
      ? track(rows(), props.data, width(), connectionState)
      : undefined
  );
  const hasSchedule = () => props.data.schedule.some((span) => !span.always);
  const schedule = createMemo(() =>
    hasSchedule() && h.showSchedule()
      ? track(rows(), props.data, width(), (row) =>
          row.expected == null ? 'noData' : row.expected ? 'on' : 'outside'
        )
      : undefined
  );
  const initialGap = createMemo(() => {
    const first = rows().find(
      (row) => row.connected != null || row.state !== 'unknown'
    );
    const length = (first?.from ?? props.data.to) - props.data.from;
    return (length * width()) / (props.data.to - props.data.from) >= 180
      ? length
      : 0;
  });
  const percent = (ms: number) =>
    `${(ms * 100) / (props.data.to - props.data.from)}%`;
  const activityTitle = () =>
    text(props.data.connectionOnly ? 'connection' : 'actual');
  const paths = createMemo(() =>
    trendPaths(h.points(), props.data, unit(h.metric()) === '%')
  );
  const at = () =>
    Math.min(
      props.data.to - 1,
      props.data.from +
        Math.round(position() * (props.data.to - props.data.from))
    );
  const selectedPoint = createMemo(() =>
    h.points().find((p) => p.at <= at() && at() < end(p))
  );
  const selectedIndex = createMemo(() =>
    rows().findIndex((row) => at() < row.to)
  );
  const selectedRow = () => rows()[selectedIndex()];
  const jumpInterval = (direction: -1 | 1) => {
    const row = rows()[selectedIndex() + direction];
    if (!row) return;
    setPosition(
      (row.from - props.data.from) / (props.data.to - props.data.from)
    );
    setInspecting(true);
  };
  const timeRange = (from: number, to: number) => {
    const { day, time, seconds, fmt } = clock();
    const offset = (ms: number) =>
      fmt.formatToParts(ms).find((part) => part.type === 'timeZoneName')?.value;
    if (day.format(from) !== day.format(to) || offset(from) !== offset(to))
      return `${date(from)} – ${date(to)}`;
    const format = to - from < minute ? seconds : time;
    return `${format.format(from)} – ${format.format(to)}`;
  };
  const activityDetail = createMemo(() => {
    const row = selectedRow();
    if (!row) return;
    const state = playbackState(row);
    const status =
      !props.data.connectionOnly &&
      state !== 'playing' &&
      !(state === 'scheduledOff' && row.state === 'off') &&
      verdict(row);
    return {
      title: [status, describe(row, false)].filter(Boolean).join(' · '),
      period: `${timeRange(row.from, row.to)} · ${duration(row.to - row.from)}`,
      schedule:
        row.always &&
        !props.data.connectionOnly &&
        (state === 'playing' || state === 'noData')
          ? undefined
          : scheduleLabel(row),
      hint: hint(row),
    };
  });
  const metricDetail = createMemo(() => {
    const key = h.metric();
    if (!key) return;
    const point = selectedPoint();
    const average = point && point.count > 1;
    return {
      name: metricName(key),
      value: point
        ? `${average ? text('avg') + ' ' : ''}${reading(point.avg)}`
        : text('noSamples'),
      period:
        point &&
        [
          timeRange(point.at, end(point)),
          average && `${text('samples')}: ${number(point.count)}`,
        ]
          .filter(Boolean)
          .join(' · '),
    };
  });
  const accessibleDetail = () => {
    const activity = activityDetail();
    const metric = metricDetail();
    return [
      date(at()),
      activity?.title,
      activity?.period,
      activity?.schedule,
      activity?.hint,
      metric?.name,
      metric?.value,
      metric?.period,
    ]
      .filter(Boolean)
      .join(' · ');
  };
  const move = (e: PointerEvent & { currentTarget: HTMLDivElement }) => {
    setInspecting(true);
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width)
      setPosition(
        Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
      );
  };
  const keydown = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && inspecting()) {
      e.preventDefault();
      e.stopPropagation();
      setInspecting(false);
      return;
    }
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      jumpInterval(e.key === 'ArrowUp' ? 1 : -1);
      return;
    }
    const step = minute / (props.data.to - props.data.from);
    const keys: Record<string, number> = {
      Home: 0,
      End: 1,
      ArrowLeft: -step,
      ArrowRight: step,
      PageUp: 60 * step,
      PageDown: -60 * step,
    };
    if (typeof keys[e.key] !== 'number') return;
    e.preventDefault();
    setInspecting(true);
    setPosition((p) =>
      ['Home', 'End'].includes(e.key)
        ? keys[e.key]
        : Math.max(0, Math.min(1, p + keys[e.key]))
    );
  };
  const ConnectionLegend = () => (
    <div class={styles.legend} dir="auto">
      <strong>{text('connection')}</strong>
      <For each={connection()?.paths}>
        {([key]) => (
          <span>
            <i data-state={key} />
            {label(key)}
          </span>
        )}
      </For>
    </div>
  );
  const Track = (p: { source: ReturnType<typeof track>; thin?: boolean }) => {
    const id = createUniqueId();
    return (
      <svg
        class={styles.track}
        classList={{ [styles.thin]: p.thin }}
        aria-hidden="true"
        viewBox={`0 0 ${width()} 1000`}
        preserveAspectRatio="none"
      >
        <For each={p.source.paths}>
          {([key, d]) => {
            const pattern = `${id}-${key}`;
            return (
              <>
                <defs>
                  <pattern
                    id={pattern}
                    width="8"
                    height={p.thin ? '1000' : '260'}
                    patternUnits="userSpaceOnUse"
                    viewBox="0 0 8 8"
                    preserveAspectRatio="none"
                  >
                    <rect
                      data-state={key}
                      width="8"
                      height="8"
                      fill="currentColor"
                    />
                    <path
                      data-pattern={key}
                      d="M-2 2 L2 -2 M0 8 L8 0 M6 10 L10 6"
                      stroke="var(--cm-bg-secondary)"
                      stroke-width="1.5"
                    />
                  </pattern>
                </defs>
                <path d={d} fill={`url(#${pattern})`} />
              </>
            );
          }}
        </For>
      </svg>
    );
  };
  return (
    <>
      <div class={styles.meta}>
        <span>
          {text('zone')}: <bdi>{clock().zone}</bdi>
        </span>
        <Show when={props.data.alwaysOn != null || props.data.schedule.length}>
          <strong>
            {text(
              props.data.alwaysOn
                ? 'alwaysOn'
                : props.data.timerMode || 'scheduled'
            )}
          </strong>
        </Show>
        <span>
          {text('lastContact')}: {date(props.data.lastContact)}
        </span>
        <span>
          {text('through')}: {date(props.data.through)}
        </span>
      </div>
      <Show when={props.data.connectionOnly}>
        <Notice tone="info">{text('connectionOnly')}</Notice>
      </Show>
      <div class={styles.panel}>
        <Show when={!props.data.connectionOnly}>
          <div class={styles.header}>
            <Show when={latestStatus()}>
              {(status) => (
                <div class={styles.status}>
                  <strong>
                    <i data-state={status().color} />
                    {status().title}
                  </strong>
                  <Show when={status().detail}>
                    {(detail) => <span>{detail()}</span>}
                  </Show>
                </div>
              )}
            </Show>
            <span class={styles.timestamp}>
              {text('latestStatus')}: <bdi>{date(latest()?.to ?? null)}</bdi>
            </span>
          </div>
          <strong class={styles.period}>{text(h.range())}</strong>
          <dl class={styles.health}>
            <div>
              <KpiLabel name="availability" />
              <dd>{availability()}</dd>
            </div>
            <div>
              <KpiLabel name="observed" />
              <dd>
                <Show when={totals().expected} fallback="—">
                  <bdi>{duration(observed())}</bdi>
                  <span class={styles.total}>
                    {' '}
                    / <bdi>{duration(totals().expected)}</bdi>
                  </span>
                </Show>
              </dd>
            </div>
            <div>
              <KpiLabel name="interruptions" />
              <dd>{observed() ? duration(totals().interruptions) : '—'}</dd>
            </div>
            <Show when={hasSchedule()}>
              <div>
                <KpiLabel name="scheduledOff" />
                <dd>{duration(totals().scheduledOff)}</dd>
              </div>
            </Show>
          </dl>
        </Show>
        <Show when={summary()}>
          {(stats) => (
            <div class={styles.header}>
              <div class={styles.metric}>
                <span>{text('trend')}</span>
                <InfoTip label={text('trend')} text={text('trendHelp')} />
                <select
                  ref={props.selector}
                  aria-label={text('trend')}
                  onChange={(e) => h.select(e.currentTarget.value)}
                >
                  <For each={h.available()}>
                    {(key) => (
                      <option value={key} selected={key === h.metric()}>
                        {metricLabel(key)}
                      </option>
                    )}
                  </For>
                </select>
              </div>
              <dl class={styles.stats}>
                <div>
                  <dt>{text('avg')}</dt>
                  <dd>
                    <bdi>{reading(stats().avg)}</bdi>
                  </dd>
                </div>
                <div>
                  <dt>{text('range')}</dt>
                  <dd>
                    <bdi>
                      {number(stats().min)} – {reading(stats().max)}
                    </bdi>
                  </dd>
                </div>
                <div>
                  <dt>{text('samples')}</dt>
                  <dd>{number(stats().count)}</dd>
                </div>
              </dl>
            </div>
          )}
        </Show>
        <div class={styles.timelineHeader}>
          <Show when={actual()}>
            {(source) => (
              <div class={styles.legend}>
                <strong>{text('actual')}</strong>
                <For
                  each={[
                    'playing',
                    'offline_playing',
                    'scheduledOff',
                    'issue',
                    'noData',
                  ].filter((key) =>
                    source().paths.some(([state]) => state === key)
                  )}
                >
                  {(key) => (
                    <span>
                      <i data-state={key} />
                      {label(key)}
                    </span>
                  )}
                </For>
              </div>
            )}
          </Show>
          <Show when={props.data.connectionOnly}>
            <ConnectionLegend />
          </Show>
          <Show when={!props.data.connectionOnly || hasSchedule()}>
            <div class={styles.layers}>
              <Show when={!props.data.connectionOnly}>
                <label>
                  <input
                    type="checkbox"
                    checked={h.showConnection()}
                    onChange={(e) =>
                      h.setShowConnection(e.currentTarget.checked)
                    }
                  />
                  {text('showConnection')}
                </label>
              </Show>
              <Show when={hasSchedule()}>
                <label>
                  <input
                    type="checkbox"
                    checked={h.showSchedule()}
                    onChange={(e) => h.setShowSchedule(e.currentTarget.checked)}
                  />
                  {text('showSchedule')}
                </label>
              </Show>
            </div>
          </Show>
        </div>
        <div classList={{ [styles.withScale]: !!h.metric() }} dir="ltr">
          <div
            ref={plot}
            class={styles.plot}
            dir="ltr"
            tabIndex={0}
            role="slider"
            aria-label={activityTitle()}
            aria-valuemin={props.data.from}
            aria-valuemax={props.data.to - 1}
            aria-valuenow={Math.floor(at())}
            aria-valuetext={accessibleDetail()}
            onPointerDown={move}
            onPointerMove={move}
            onPointerLeave={(e) => {
              if (e.pointerType !== 'touch') setInspecting(false);
            }}
            onFocus={() => setInspecting(true)}
            onBlur={() => setInspecting(false)}
            on:keydown={keydown}
          >
            <div class={styles.lanes}>
              <Show when={actual()}>
                {(source) => <Track source={source()} />}
              </Show>
              <Show when={connection()}>
                {(source) => (
                  <>
                    <Show when={!props.data.connectionOnly}>
                      <ConnectionLegend />
                    </Show>
                    <Track
                      source={source()}
                      thin={!props.data.connectionOnly}
                    />
                  </>
                )}
              </Show>
              <Show when={initialGap()}>
                <div
                  class={styles.empty}
                  dir="auto"
                  aria-hidden="true"
                  style={{ width: percent(initialGap()) }}
                >
                  {text('noHistory')}
                </div>
              </Show>
              <Show when={schedule()}>
                {(source) => (
                  <>
                    <div class={styles.legend} dir="auto">
                      <strong>{text('scheduled')}</strong>
                      <span>
                        <i data-state="on" />
                        {text('on')}
                      </span>
                      <span>
                        <i data-state="outside" />
                        {text('outside')}
                      </span>
                    </div>
                    <Track source={source()} thin />
                  </>
                )}
              </Show>
            </div>
            <Show when={h.metric()}>
              <div class={styles.graph} aria-hidden="true">
                <For each={paths().ticks}>
                  {(value) => (
                    <div
                      class={styles.gridLine}
                      style={{ top: `${paths().y(value)}%` }}
                    >
                      <span>
                        {value.toLocaleString(props.locale, {
                          maximumFractionDigits: 3,
                          useGrouping: false,
                        })}
                        {unit(h.metric()) === '%'
                          ? '\u00a0%'
                          : unit(h.metric()) === '°C'
                            ? '°'
                            : ''}
                      </span>
                    </div>
                  )}
                </For>
                <For each={timeTicks()}>
                  {(tick) => (
                    <div class={styles.vertical} style={{ left: tick.left }} />
                  )}
                </For>
                <svg
                  class={styles.trend}
                  viewBox="0 0 1000 100"
                  preserveAspectRatio="none"
                >
                  <path
                    d={paths().band}
                    fill="var(--cm-primary)"
                    opacity=".25"
                  />
                  <path
                    d={paths().line}
                    stroke="var(--cm-primary)"
                    stroke-width="2"
                    stroke-linecap="round"
                    vector-effect="non-scaling-stroke"
                    fill="none"
                  />
                  <path
                    d={paths().isolated}
                    stroke="var(--cm-primary)"
                    stroke-width="6"
                    stroke-linecap="round"
                    vector-effect="non-scaling-stroke"
                    fill="none"
                  />
                </svg>
                <Show when={inspecting() && selectedPoint()}>
                  {(point) => (
                    <div
                      class={styles.dot}
                      style={{
                        left: `${position() * 100}%`,
                        top: `${paths().y(point().avg)}%`,
                      }}
                    />
                  )}
                </Show>
              </div>
            </Show>
            <Show when={inspecting()}>
              <div
                class={styles.cursor}
                style={{ left: `${position() * 100}%` }}
              />
              <div
                class={styles.tooltip}
                role="tooltip"
                dir="auto"
                style={{
                  left:
                    position() <= 0.5
                      ? `min(${position() * 100}% + 1em, 100% - var(--tip-width))`
                      : 'auto',
                  right:
                    position() > 0.5
                      ? `min(${(1 - position()) * 100}% + 1em, 100% - var(--tip-width))`
                      : 'auto',
                }}
              >
                <bdi>{date(at())}</bdi>
                <Show when={activityDetail()}>
                  {(activity) => (
                    <>
                      <strong>{activity().title}</strong>
                      <bdi>{activity().period}</bdi>
                      <Show when={activity().schedule}>
                        {(schedule) => <span>{schedule()}</span>}
                      </Show>
                      <Show when={activity().hint}>
                        {(message) => <span>{message()}</span>}
                      </Show>
                    </>
                  )}
                </Show>
                <Show when={metricDetail()}>
                  {(metric) => (
                    <div class={styles.breakdown}>
                      <span>
                        {metric().name}: <strong>{metric().value}</strong>
                      </span>
                      <Show when={metric().period}>
                        {(period) => <bdi>{period()}</bdi>}
                      </Show>
                    </div>
                  )}
                </Show>
              </div>
            </Show>
          </div>
          <div class={styles.axis} aria-hidden="true">
            <For each={timeTicks()}>
              {(tick) => (
                <bdi style={{ left: tick.left }} title={date(tick.time)}>
                  {tick.label}
                  <Show when={tick.day}>
                    <span>{tick.day}</span>
                  </Show>
                </bdi>
              )}
            </For>
          </div>
        </div>
      </div>
      <span class={styles.coverage}>{text('coverage')}</span>
    </>
  );
}

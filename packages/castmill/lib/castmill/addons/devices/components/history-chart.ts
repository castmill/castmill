import type {
  Activity,
  Interval,
  TelemetryHistory,
  TimerMode,
  TrendPoint,
} from '../interfaces/telemetry-history';

export const minute = 60_000;
export const end = (p: TrendPoint) => p.at + p.minutes * minute;
export type Row = Activity & {
  expected?: boolean;
  always?: boolean;
  mode?: TimerMode | null;
  grace?: boolean;
};

export function connectionState(row: Row) {
  if (row.connected === true || row.state === 'online') return 'online';
  if (
    row.connected === false ||
    row.state === 'disconnected' ||
    row.state.startsWith('offline_')
  )
    return 'notConnected';
  return 'unknown';
}

export function playbackState(row: Row) {
  const playing = ['playing', 'offline_cached', 'offline_playing'].includes(
    row.state
  );
  if (playing && row.expected !== false) return 'playing';
  if (row.expected === false && !playing) {
    if (
      row.state === 'off' ||
      (row.mode === 'hardware' &&
        connectionState(row) === 'notConnected' &&
        ['unknown', 'disconnected', 'likely_off'].includes(row.state))
    )
      return 'scheduledOff';
    return 'noData';
  }
  if (row.grace || row.expected == null) return 'noData';
  return playing ||
    ['idle', 'offline_idle', 'stalled', 'offline_stalled', 'off'].includes(
      row.state
    )
    ? 'issue'
    : 'noData';
}

export function playbackColor(row: Row) {
  const state = playbackState(row);
  return state === 'playing' && connectionState(row) === 'notConnected'
    ? 'offline_playing'
    : state;
}

// Split at both sets of boundaries, preserving unset schedule and missing evidence.
export function timeline(data: TelemetryHistory): Row[] {
  const rows: Row[] = [];
  let a = 0;
  let s = 0;
  let from = data.from;
  let graceUntil = from;
  while (from < data.to) {
    while (data.activity[a]?.to <= from) a++;
    while (data.schedule[s]?.to <= from) s++;
    const activity = data.activity[a];
    const schedule = data.schedule[s];
    const next = (span?: Interval) =>
      !span ? data.to : span.from > from ? span.from : span.to;
    const observed = activity?.from <= from ? activity : undefined;
    const window = schedule?.from <= from ? schedule : undefined;
    const previous = rows.at(-1);
    if (!window) graceUntil = from;
    else if (previous?.expected != null && previous.expected !== window.on) {
      graceUntil = from + 2 * minute;
    }
    const row: Row = {
      from,
      to: Math.min(next(activity), next(schedule), data.to),
      state: observed?.state ?? 'unknown',
      reason: observed?.reason,
      connected: observed?.connected,
      expected: window?.on,
      always: window?.always,
      mode: window?.mode,
    };
    if (from < graceUntil && playbackState(row) === 'issue') {
      row.grace = true;
      row.to = Math.min(row.to, graceUntil);
    }
    rows.push(row);
    from = row.to;
  }
  return rows;
}

export function scheduledTotals(rows: Row[]) {
  const totals = { playing: 0, interruptions: 0, scheduledOff: 0, expected: 0 };
  for (const row of rows) {
    const duration = row.to - row.from;
    if (row.expected === false) totals.scheduledOff += duration;
    if (!row.expected) continue;
    totals.expected += duration;
    const state = playbackState(row);
    if (state === 'playing') totals.playing += duration;
    if (state === 'issue') totals.interruptions += duration;
  }
  return totals;
}

// Paint the longest-running state. Inspection uses the actual time, not the pixel.
export function track(
  rows: Row[],
  bounds: Interval,
  width: number,
  stateFor: (row: Row) => string = playbackColor
) {
  const step = (bounds.to - bounds.from) / width;
  const paths = new Map<string, string>();
  let i = 0;
  for (let x = 0; x < width; x++) {
    const from = bounds.from + step * x;
    const to = bounds.from + step * (x + 1);
    const durations = new Map<string, number>();
    while (rows[i]?.to <= from) i++;
    for (let j = i; rows[j]?.from < to; j++) {
      const row = rows[j];
      const key = stateFor(row);
      const duration = Math.min(row.to, to) - Math.max(row.from, from);
      durations.set(key, (durations.get(key) ?? 0) + duration);
    }
    let dominant: string | undefined;
    let longest = 0;
    for (const [key, duration] of durations) {
      if (duration > longest) {
        dominant = key;
        longest = duration;
      }
    }
    if (dominant)
      paths.set(dominant, (paths.get(dominant) ?? '') + `M${x} 0h1v1000h-1Z`);
  }
  return { paths: Array.from(paths) };
}

function valueTicks(points: TrendPoint[], percent: boolean) {
  if (percent || !points.length) return [0, 25, 50, 75, 100];

  const min = Math.min(...points.map((p) => p.min));
  const max = Math.max(...points.map((p) => p.max));
  // Pad constant readings too, so a single temperature isn't drawn on the frame.
  const padding = Math.max((max - min) * 0.05, Math.abs(max) * 0.01, 0.2);
  const bottom = min >= 0 ? Math.max(0, min - padding) : min - padding;
  const top = max + padding;
  const target = (top - bottom) / 4;
  const magnitude = 10 ** Math.floor(Math.log10(target));
  const step =
    ([1, 2, 2.5, 5, 10].find((n) => n * magnitude >= target) ?? 10) * magnitude;
  const first = Math.floor(bottom / step + 1e-9);
  const last = Math.ceil(top / step - 1e-9);
  return Array.from({ length: last - first + 1 }, (_, i) =>
    Number(((first + i) * step).toFixed(3))
  );
}

export function trendPaths(
  points: TrendPoint[],
  bounds: Interval,
  percent: boolean
) {
  const ticks = valueTicks(points, percent);
  const low = ticks[0];
  const high = ticks[ticks.length - 1];
  const x = (at: number) =>
    (1000 * (at - bounds.from)) / (bounds.to - bounds.from);
  const y = (value: number) => 98 - ((value - low) * 96) / (high - low);
  let line = '';
  let band = '';
  let isolated = '';
  let previous = -Infinity;
  for (const [index, point] of points.entries()) {
    const left = x(point.at);
    const right = x(end(point));
    const avg = y(point.avg);
    // A single five-minute bucket can be narrower than one screen pixel.
    if (point.at !== previous && end(point) !== points[index + 1]?.at) {
      isolated += `M${(Math.max(0, left) + Math.min(1000, right)) / 2} ${avg}h0`;
    }
    // Give even an isolated sample a visible extent; never bridge a missing bucket.
    line += `${point.at === previous ? 'L' : 'M'}${left} ${avg}H${right}`;
    band += `M${left} ${y(point.min)}H${right}V${y(point.max)}H${left}Z`;
    previous = end(point);
  }
  return { line, band, isolated, ticks, y };
}

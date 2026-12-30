export const ranges = ['24h', '7d', '30d'] as const;
export type HistoryRange = (typeof ranges)[number];

export interface Interval {
  from: number;
  to: number;
}

export interface Activity extends Interval {
  connected?: boolean | null;
  state:
    | 'playing'
    | 'idle'
    | 'stalled'
    | 'online'
    | 'disconnected'
    | 'offline_cached'
    | 'offline_playing'
    | 'offline_idle'
    | 'offline_stalled'
    | 'likely_off'
    | 'unknown'
    | 'off';
  reason?: 'shutdown' | 'scheduled_restart';
}

export type TimerMode = 'software' | 'hardware';

export interface TrendPoint {
  at: number;
  minutes: number;
  avg: number;
  min: number;
  max: number;
  count: number;
}

export interface TelemetryHistory extends Interval {
  timezone: string;
  timerMode?: TimerMode | null;
  alwaysOn?: boolean;
  through: number | null;
  lastContact: number | null;
  connectionOnly: boolean;
  sensorLabels?: Record<string, string>;
  activity: Activity[];
  schedule: Array<
    Interval & { on: boolean; always?: boolean; mode?: TimerMode | null }
  >;
  trends: Record<string, TrendPoint[]>;
}

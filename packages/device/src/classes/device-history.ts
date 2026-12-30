import type { Channel } from 'phoenix';
import {
  HistoryMetrics,
  PlaybackEvidence,
  PlatformRead,
} from './history-evidence';
import {
  HistoryQueue,
  MINUTE,
  type HistoryRecord,
  type Activity,
} from './history-queue';

const PERIOD = 5 * MINUTE;
const jitter = () => Math.floor(Math.random() * 30_000);
const monotonic = () =>
  typeof performance !== 'undefined' && performance.now
    ? performance.now()
    : Date.now();

export class DeviceHistory {
  readonly playback = new PlaybackEvidence();
  private readonly queue: HistoryQueue;
  private readonly metrics: HistoryMetrics;
  private readonly checkpoint: ReturnType<typeof setInterval>;
  private sampling?: ReturnType<typeof setTimeout>;
  private sending?: ReturnType<typeof setTimeout>;
  private enabled?: Channel;
  private sendSensorLabels = false;
  private connected = false;
  private closed = false;
  private generation = 0;
  private pending?: HistoryRecord[];
  private retry = 0;
  private reading = false;
  private failures = 0;
  private nextRead = 0;
  private wall = Date.now();
  private elapsed = monotonic();
  private anchor = this.wall - this.elapsed;
  private lastMinute = this.minute();
  private clockTrusted = false;
  private clockEpoch = 0;
  private deferredAnchor?: number;
  private state: Activity = 'i';
  private starting = true;
  private shuttingDown?: number;
  private readonly pageHide = (event: PageTransitionEvent) => {
    if (!event.persisted) this.shutdown();
  };

  constructor(
    readonly identity: string,
    private platform: PlatformRead | undefined,
    private observe: (playback: PlaybackEvidence) => Activity
  ) {
    this.queue = new HistoryQueue(identity, () => this.clockTrusted);
    this.metrics = new HistoryMetrics(this.queue.sensors);
    window.addEventListener('pagehide', this.pageHide);
    this.queue.record(this.lastMinute, this.state, { start: true });
    this.checkpoint = setInterval(() => this.check(), 5000);
    void this.sample(true).then(() => {
      this.starting = false;
    });
    this.schedule();
  }

  private now() {
    return Math.round(this.anchor + monotonic());
  }
  private minute() {
    return Math.floor(this.now() / MINUTE);
  }

  private check() {
    if (
      this.shuttingDown !== undefined &&
      this.minute() > this.shuttingDown + 1
    )
      this.resume();
    const wall = Date.now();
    const elapsed = monotonic();
    const delta = elapsed - this.elapsed;
    const jumped = Math.abs(wall - this.wall - delta) > 15_000;
    this.wall = wall;
    this.elapsed = elapsed;
    if (jumped || delta > 90_000 || delta < 0) {
      // Never extrapolate playback through suspension. A platform where
      // performance.now stops in sleep needs a new clock anchor.
      if (jumped && !this.connected) {
        this.anchor = wall - elapsed;
      }
      this.clockEpoch++;
      this.deferredAnchor = undefined;
      this.lastMinute = this.minute();
      if (!this.clockTrusted) this.queue.discardUnanchored();
      this.clockTrusted = false;
      this.state = this.playback.resetEvidence();
      this.queue.record(this.lastMinute, this.state, { incomplete: true });
      return;
    }
    this.change(this.observe(this.playback));
  }

  change(state: Activity) {
    const minute = this.minute();
    if (this.closed || (minute === this.lastMinute && state === this.state))
      return;
    this.lastMinute = minute;
    this.state = state;
    this.queue.record(minute, state);
  }

  transition(state: Parameters<PlaybackEvidence['transition']>[0]) {
    this.change(this.playback.transition(state));
  }

  itemProgress(item: HTMLElement) {
    this.playback.itemProgress(item);
    const activity = this.playback.consumeItemEvidence();
    if (activity === 'c' || activity === 'p') this.change(activity);
  }

  shutdown() {
    this.shuttingDown ??= this.minute();
    this.queue.record(this.shuttingDown, this.state, { shutdown: true });
  }

  resume() {
    if (this.shuttingDown === undefined) return;
    this.queue.cancelShutdown(this.shuttingDown);
    this.shuttingDown = undefined;
    this.sync();
  }

  private schedule() {
    this.sampling = setTimeout(
      () => {
        this.schedule();
        this.sync();
        void this.sample(false);
      },
      PERIOD + (this.sampling === undefined ? jitter() : 0)
    );
  }

  private async sample(initial: boolean) {
    if (
      !this.platform ||
      this.closed ||
      this.reading ||
      this.now() < this.nextRead
    )
      return;
    this.reading = true;
    const epoch = this.clockEpoch;
    const started = monotonic();
    try {
      const data = await this.platform.get();
      if (this.closed || epoch !== this.clockEpoch) return;
      this.failures = 0;
      const now = initial ? Math.round(this.anchor + started) : this.now();
      const minute = Math.floor(now / MINUTE);
      const uptime = data.uptimeSeconds;
      const boot =
        initial &&
        uptime !== undefined &&
        Number.isFinite(uptime) &&
        uptime >= 0 &&
        uptime * 1000 < now
          ? Math.round(now - uptime * 1000)
          : undefined;
      this.queue.record(
        minute,
        this.state,
        boot ? { start: true, boot } : {},
        this.metrics.sample(data)
      );
    } catch {
      this.nextRead =
        this.now() + PERIOD * Math.pow(2, Math.min(4, this.failures++));
    } finally {
      this.reading = false;
    }
  }

  join(
    channel: Channel,
    response: {
      history_v1?: boolean;
      history_sensor_labels?: boolean;
      server_ms?: number;
    }
  ) {
    this.disconnect();
    this.enabled = response.history_v1 === true ? channel : undefined;
    this.sendSensorLabels = response.history_sensor_labels === true;
    // Automatic rejoins have no measured round trip; trust heartbeat time only.
    this.recover(channel);
  }

  checkClock(server: number) {
    if (!this.connected) return;
    if (this.clockTrusted && Math.abs(server - this.now()) <= MINUTE) {
      this.deferredAnchor = undefined;
      return;
    }
    // Keep in-flight uploads immutable. A clock discontinuity is not proof
    // that playback continued throughout the intervening minutes.
    this.anchorClock(server);
    this.sync(jitter());
  }

  private anchorClock(server: number) {
    const skew = server - this.now();
    const previous = this.minute();
    const anchor = server - monotonic();
    // Keep recording on the same timeline until the retry is acknowledged.
    // Store the offset, not the reply time: retries can take several minutes.
    if (this.pending?.length) {
      this.deferredAnchor = anchor;
      return;
    }
    this.deferredAnchor = undefined;
    this.anchor = anchor;
    if (!this.clockTrusted) {
      this.queue.reanchor(
        Math.abs(skew) > MINUTE ? this.minute() - previous : 0
      );
      this.clockTrusted = true;
    }
    if (Math.abs(skew) > MINUTE) {
      this.state = this.playback.resetEvidence();
      this.lastMinute = this.minute();
      this.nextRead = 0;
      this.queue.record(this.lastMinute, this.state, { incomplete: true });
    }
  }

  disconnect() {
    if (this.connected) this.queue.record(this.minute(), this.state);
    this.connected = false;
    if (!this.pending?.length) this.pending = undefined;
    this.generation++;
    clearTimeout(this.sending);
    this.sending = undefined;
  }

  recover(channel: Channel) {
    if (this.closed || channel !== this.enabled || this.connected) return;
    this.connected = true;
    this.queue.record(this.minute(), this.state);
    this.sync(jitter());
  }

  private sync(delay = 0) {
    if (this.closed || !this.connected || this.sending !== undefined) return;
    this.sending = setTimeout(() => this.send(), delay);
  }

  private sensorLabels() {
    if (!this.sendSensorLabels) return;
    const labels: Record<string, string> = {};
    const add = (prefix: string, names: string[]) => {
      names.forEach((name, index) => {
        const label = name.trim();
        if (
          label &&
          !label.includes('://') &&
          /^[ -~\u0080-\uffff]+$/.test(label)
        )
          labels[`${prefix}${index}`] = label;
      });
    };
    add('temp', this.queue.sensors.temps);
    add('fan', this.queue.sensors.fans);
    return labels;
  }

  private send() {
    if (!this.clockTrusted && !this.pending?.length) {
      this.sending = undefined;
      return;
    }
    if (this.starting || this.shuttingDown !== undefined) {
      this.sending = undefined;
      if (this.starting) this.sync(1000);
      return;
    }
    const generation = ++this.generation;
    const minute = this.minute();
    const records = this.pending ?? this.queue.batch(minute);
    if (this.queue.blocked) {
      this.sending = undefined;
      this.sync(MINUTE + jitter());
      return;
    }
    this.pending = records;
    const payload = records.length
      ? { v: 1, records }
      : {
          v: 1,
          records,
          through: minute * MINUTE,
          sensor_labels: this.sensorLabels(),
        };
    const done = (status: 'ok' | 'retry' | 'reject') => {
      if (generation !== this.generation) return;
      this.generation++;
      this.sending = undefined;
      if (status === 'retry') {
        if (!records.length) this.pending = undefined;
        this.sync(
          Math.min(PERIOD, 2000 * Math.pow(2, this.retry++)) + jitter()
        );
        return;
      }
      this.retry = 0;
      this.pending = undefined;
      if (!records.length) return;
      if (status === 'reject' && records.length > 1) {
        // Isolate the bad observation rather than dropping its neighbours.
        this.pending = records.slice(0, Math.floor(records.length / 2));
      } else {
        this.queue.acknowledge(records, status === 'reject');
        if (this.deferredAnchor !== undefined)
          this.anchorClock(Math.round(this.deferredAnchor + monotonic()));
        if (status === 'reject') this.queue.record(this.minute(), this.state);
      }
      this.sync(1000 + Math.floor(Math.random() * 1000));
    };
    try {
      this.enabled!.push('history', payload, 15_000)
        .receive('ok', () => done('ok'))
        .receive('error', (error) =>
          done(error?.permanent === true ? 'reject' : 'retry')
        )
        .receive('timeout', () => done('retry'));
    } catch {
      done('retry');
    }
  }

  stop(clear = false) {
    window.removeEventListener('pagehide', this.pageHide);
    if (!clear) this.shutdown();
    this.closed = true;
    this.disconnect();
    clearInterval(this.checkpoint);
    clearTimeout(this.sampling);
    if (clear) this.queue.clear();
  }
}

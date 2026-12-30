export const MINUTE = 60_000;
const WINDOW = 30 * 24 * 60;
const CHUNK = 360;
const PREFIX = 'castmill.history.v1:';
const SENSORS = PREFIX + 'sensors';
const SENT = PREFIX + 'sent';
// UTF-16 keys + values, leaving room for a replacement chunk and metadata.
const BUDGET = 448 * 1024;
const CHUNK_LIMIT = 48 * 1024;
export const SERIES = [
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
] as const;
export type Metrics = Partial<
  Record<(typeof SERIES)[number], [number, number, number, number]>
>;
export type Activity = 'p' | 'c' | 'i' | 's' | 'u' | 't';
export type SensorSlots = { temps: string[]; fans: string[] };
type Flags = {
  start?: true;
  shutdown?: true;
  incomplete?: true;
  boot?: number;
};
export type HistoryRecord = Flags & {
  at: number;
  minutes: 1 | 5 | 60 | 360;
  activity?: string;
  metrics?: Metrics;
};

// UTC six-hour chunks. Blanks are absent observations, never assumed idle.
interface Chunk {
  activity: string;
  flags: Record<number, Flags>;
  samples: Record<number, [5 | 60 | 360, Metrics]>;
}

const floor = (n: number, width: number) => Math.floor(n / width) * width;
const empty = (): Chunk => ({ activity: '', flags: {}, samples: {} });
const key = (base: number) => PREFIX + base;
const offsets = (object: object) => Object.keys(object).map(Number);
const spaces = (length: number) => Array(length + 1).join(' ');

function compact(chunk: Chunk, width: 60 | 360, sentThrough: number) {
  const samples: Chunk['samples'] = {};
  for (const offset of offsets(chunk.samples)) {
    const [minutes, metrics] = chunk.samples[offset];
    const at = floor(offset, width);
    // A server may already have any sent slot, even after a lost ACK and
    // restart. Keep that whole target window at its original resolution.
    if (at < sentThrough) {
      samples[offset] = chunk.samples[offset];
      continue;
    }
    const [, result] = (samples[at] ??= [
      Math.max(minutes, width) as 60 | 360,
      {},
    ]);
    for (const name of SERIES) {
      const value = metrics[name];
      if (!value) continue;
      const old = result[name];
      result[name] = old
        ? [
            old[0] + value[0],
            old[1] + value[1],
            Math.min(old[2], value[2]),
            Math.max(old[3], value[3]),
          ]
        : value;
    }
  }
  chunk.samples = samples;
}

function decode(text: string): Chunk {
  const chunk: Chunk = JSON.parse(text);
  const validOffset = (n: number) => Number.isInteger(n) && n >= 0 && n < CHUNK;
  if (
    typeof chunk.activity !== 'string' ||
    !/^[ pcisut]{0,360}$/.test(chunk.activity) ||
    !offsets(chunk.flags).every(validOffset)
  )
    throw Error();
  for (const offset of offsets(chunk.flags)) {
    const flags = chunk.flags[offset];
    if (
      !Object.keys(flags).every((name) =>
        name === 'boot'
          ? Number.isFinite(flags.boot)
          : (name === 'start' ||
              name === 'shutdown' ||
              name === 'incomplete') &&
            flags[name] === true
      )
    )
      throw Error();
  }
  for (const offset of offsets(chunk.samples)) {
    const [minutes, metrics] = chunk.samples[offset];
    if (
      !validOffset(offset) ||
      [5, 60, 360].indexOf(minutes) < 0 ||
      offset % minutes ||
      !Object.keys(metrics).every((name) => {
        const series = name as keyof Metrics;
        const value = metrics[series];
        return (
          SERIES.indexOf(series) >= 0 &&
          Array.isArray(value) &&
          value.length === 4 &&
          value.every(Number.isFinite)
        );
      })
    )
      throw Error();
  }
  return chunk;
}

export class HistoryQueue {
  readonly sensors: SensorSlots = { temps: [], fans: [] };
  private savedSensors = 0;
  private chunks = new Map<number, Chunk>();
  private sizes = new Map<number, number>();
  private used = 0;
  private storage?: Storage;
  private incomplete = false;
  private lastMinute?: number;
  private pinned = new Set<number>();
  private sentThrough = 0;

  constructor(
    private identity: string,
    private clockTrusted: () => boolean = () => true
  ) {
    try {
      const storage = window.localStorage;
      if (identity.length > 2048) throw Error();
      const owner = storage.getItem(PREFIX);
      const same = owner?.slice(1) === identity;
      this.incomplete = !same || owner?.[0] === '!';
      for (let i = storage.length - 1; i >= 0; i--) {
        const name = storage.key(i);
        if (!name || name.indexOf(PREFIX) !== 0 || name === PREFIX) continue;
        const base = Number(name.slice(PREFIX.length));
        const text = storage.getItem(name);
        if (same && name === SENT && Number.isSafeInteger(Number(text))) {
          this.sentThrough = Number(text);
          continue;
        }
        if (same && name === SENSORS && text && text.length <= 2560) {
          try {
            const { temps, fans }: SensorSlots = JSON.parse(text);
            const valid = (list: string[], max: number) =>
              Array.isArray(list) &&
              list.length <= max &&
              list.every(
                (label) => typeof label === 'string' && label.length <= 64
              );
            if (valid(temps, 4) && valid(fans, 2)) {
              this.sensors = { temps, fans };
              this.savedSensors = temps.length + fans.length;
              continue;
            }
          } catch {
            /* Discard invalid labels without losing observations. */
          }
        }
        if (
          same &&
          text &&
          text.length <= CHUNK_LIMIT &&
          Number.isSafeInteger(base) &&
          base % CHUNK === 0 &&
          key(base) === name &&
          this.used + name.length + text.length <= BUDGET
        ) {
          try {
            this.chunks.set(base, decode(text));
            this.sizes.set(base, name.length + text.length);
            this.used += name.length + text.length;
            continue;
          } catch {
            /* Discard this chunk only. */
          }
        }
        this.incomplete = true;
        storage.removeItem(name);
      }
      storage.setItem(PREFIX, ':' + identity);
      this.storage = storage;
    } catch {
      this.incomplete = true;
    }
  }

  clear() {
    for (const base of this.chunks.keys()) this.remove(base);
    try {
      this.storage?.removeItem(PREFIX);
      this.storage?.removeItem(SENSORS);
      this.storage?.removeItem(SENT);
    } catch {
      /* Storage may be disabled at runtime. */
    }
    this.storage = undefined;
  }

  private remove(base: number) {
    this.used -= this.sizes.get(base) ?? 0;
    this.sizes.delete(base);
    this.chunks.delete(base);
    try {
      this.storage?.removeItem(key(base));
    } catch {
      this.incomplete = true;
    }
  }

  private save(base: number, chunk: Chunk) {
    chunk.activity = chunk.activity.replace(/ +$/, '');
    if (
      !chunk.activity &&
      !Object.keys(chunk.samples).length &&
      !Object.keys(chunk.flags).length
    ) {
      this.remove(base);
      return;
    }
    const text = JSON.stringify(chunk);
    const size = key(base).length + text.length;
    if (size > CHUNK_LIMIT) {
      this.incomplete = true;
      this.remove(base);
      return;
    }
    this.used += size - (this.sizes.get(base) ?? 0);
    this.sizes.set(base, size);
    this.chunks.set(base, chunk);
    try {
      this.storage?.setItem(key(base), text);
    } catch {
      // An equal-length replacement can still work when quota is exhausted.
      this.incomplete = true;
      try {
        this.storage?.setItem(PREFIX, '!' + this.identity);
      } catch {
        /* Keep the bounded in-memory copy. */
      }
    }
  }

  private ordered() {
    return Array.from(this.chunks.keys()).sort((a, b) => a - b);
  }

  private maintain(minute: number) {
    const bases = this.ordered();
    for (const base of bases) {
      if (this.pinned.has(base)) continue;
      const chunk = this.chunks.get(base)!;
      if (this.clockTrusted() && base + CHUNK <= minute - WINDOW)
        this.remove(base);
      else if (
        this.clockTrusted() &&
        base + CHUNK <= minute - 48 * 60 &&
        offsets(chunk.samples).some(
          (at) =>
            base + floor(at, 60) >= this.sentThrough &&
            chunk.samples[at][0] === 5
        )
      ) {
        compact(chunk, 60, this.sentThrough - base);
        this.save(base, chunk);
      }
    }
    for (const action of ['compact', 'metrics', 'activity']) {
      for (const base of bases) {
        if (this.used < BUDGET - CHUNK_LIMIT) return;
        if (this.pinned.has(base)) continue;
        const chunk = this.chunks.get(base);
        if (!chunk) continue;
        if (action === 'compact') {
          if (
            base < this.sentThrough ||
            base + CHUNK > minute ||
            !Object.keys(chunk.samples).length ||
            chunk.samples[0]?.[0] === CHUNK
          )
            continue;
          compact(chunk, 360, this.sentThrough - base);
        } else if (action === 'metrics') {
          if (!Object.keys(chunk.samples).length) continue;
          chunk.samples = {};
          chunk.flags[0] = { ...chunk.flags[0], incomplete: true };
        } else {
          this.remove(base);
          this.incomplete = true;
          continue;
        }
        this.save(base, chunk);
      }
    }
  }

  record(
    minute: number,
    activity: Activity,
    flags: Flags = {},
    metrics?: Metrics
  ) {
    if (
      this.lastMinute === undefined ||
      (minute % 60 === 0 && this.lastMinute !== minute) ||
      this.used >= BUDGET - CHUNK_LIMIT
    )
      this.maintain(minute);
    this.lastMinute = minute;
    const base = floor(minute, CHUNK);
    const at = minute - base;
    const chunk = this.chunks.get(base) ?? empty();
    const padded =
      chunk.activity + spaces(Math.max(0, at - chunk.activity.length));
    // A minute records whether playback was observed. A later transition,
    // missed tick or failed preload must not erase that evidence.
    const previous = padded[at];
    if (
      (previous === 'c' || previous === 'p') &&
      (activity === 's' || activity === 'u' || activity === 'i')
    )
      activity = previous;
    chunk.activity = padded.slice(0, at) + activity + padded.slice(at + 1);
    if (this.incomplete || !this.storage) flags.incomplete = true;
    this.incomplete = false;
    if (Object.keys(flags).length)
      chunk.flags[at] = { ...chunk.flags[at], ...flags };
    if (metrics && Object.keys(metrics).length) {
      const count = this.sensors.temps.length + this.sensors.fans.length;
      if (count !== this.savedSensors) {
        try {
          this.storage?.setItem(SENSORS, JSON.stringify(this.sensors));
          this.savedSensors = count;
        } catch {
          this.incomplete = true;
        }
      }
      const slot = floor(at, 5);
      if (!chunk.samples[slot]) chunk.samples[slot] = [5, metrics];
    }
    this.save(base, chunk);
  }

  cancelShutdown(minute: number) {
    const base = floor(minute, CHUNK);
    const chunk = this.chunks.get(base);
    const flags = chunk?.flags[minute - base];
    if (!chunk || !flags?.shutdown) return;
    delete flags.shutdown;
    if (!Object.keys(flags).length) delete chunk.flags[minute - base];
    this.save(base, chunk);
  }

  // The first trusted server clock can date observations from this running
  // session, but not those made before a reboot or clock discontinuity.
  reanchor(from: number, until: number, shift: number) {
    const changed = new Map<number, Chunk>();
    const destination = (minute: number) => {
      const base = floor(minute, CHUNK);
      const chunk = changed.get(base) ?? this.chunks.get(base) ?? empty();
      changed.set(base, chunk);
      return { chunk, at: minute - base };
    };
    // Move in the direction that never overwrites a source still to be read.
    const step = shift > 0 ? -1 : 1;
    const first = Math.max(from, until - WINDOW);
    for (
      let n = shift > 0 ? until : first;
      n >= first && n <= until;
      n += step
    ) {
      const base = floor(n, CHUNK);
      const source = this.chunks.get(base);
      if (!source) continue;
      const index = n - base;
      const state = source.activity[index];
      if (state?.trim()) {
        const { chunk, at } = destination(n + shift);
        source.activity =
          source.activity.slice(0, index) +
          ' ' +
          source.activity.slice(index + 1);
        chunk.activity =
          chunk.activity.slice(0, at) +
          spaces(Math.max(0, at - chunk.activity.length)) +
          state +
          chunk.activity.slice(at + 1);
        const flags = source.flags[index];
        if (flags) {
          if (flags.boot) flags.boot += shift * MINUTE;
          chunk.flags[at] = flags;
          delete source.flags[index];
        }
        changed.set(base, source);
      }
      const slot =
        n === first
          ? offsets(source.samples).find(
              (at) => at <= index && index < at + source.samples[at][0]
            )
          : index;
      if (slot === undefined) continue;
      const sample = source.samples[slot];
      if (sample) {
        // Even the partial first bucket is dated by its stored start.
        const { chunk, at } = destination(
          floor(base + slot + shift, sample[0])
        );
        delete source.samples[slot];
        chunk.samples[at] ??= sample;
        changed.set(base, source);
      }
    }
    // Rewrite existing keys before adding new ones, retaining quota headroom.
    for (const [base, chunk] of changed)
      if (this.chunks.has(base)) this.save(base, chunk);
    for (const [base, chunk] of changed)
      if (!this.chunks.has(base)) this.save(base, chunk);
  }

  // Only sealed observations can be sent. A retry holds on to the same
  // payload; an ACK removes just its prefix, not a concurrently appended tail.
  batch(minute: number, limit = 512) {
    const records: HistoryRecord[] = [];
    let bytes = 64;
    this.pinned.clear();
    const add = (base: number, record: HistoryRecord) => {
      bytes += JSON.stringify(record).length + 1;
      if (records.length >= limit || bytes > 32 * 1024) return false;
      this.pinned.add(base);
      records.push(record);
      return true;
    };
    outer: for (const base of this.ordered()) {
      const chunk = this.chunks.get(base)!;
      const start = Math.max(0, minute - WINDOW + 1 - base);
      if (start >= CHUNK || base > minute + 2) {
        if (!this.clockTrusted()) continue;
        this.incomplete = true;
        this.remove(base);
        continue;
      }
      if (start && this.clockTrusted()) {
        chunk.activity = spaces(start) + chunk.activity.slice(start);
        for (const at of offsets(chunk.samples))
          if (at < start) delete chunk.samples[at];
        for (const at of offsets(chunk.flags))
          if (at < start) delete chunk.flags[at];
        this.save(base, chunk);
      }
      const end = Math.min(minute - base, CHUNK);
      let nextActivity = start;
      for (let at = start; at < end; at++) {
        const time = (base + at) * MINUTE;
        if (
          at >= nextActivity &&
          (chunk.flags[at] || chunk.activity[at]?.trim())
        ) {
          const minutes =
            ([360, 60, 5, 1] as const).find(
              (width) =>
                at + width <= end &&
                chunk.activity.length >= at + width &&
                chunk.activity.slice(at, at + width).indexOf(' ') < 0 &&
                (!chunk.flags[at]?.incomplete || width === 1) &&
                !offsets(chunk.flags).some((i) => i > at && i < at + width)
            ) ?? 1;
          const activity =
            chunk.activity.slice(at, at + minutes).trim() || undefined;
          if (!add(base, { at: time, minutes, activity, ...chunk.flags[at] }))
            break outer;
          nextActivity = at + minutes;
        }
        const sample = chunk.samples[at];
        if (
          sample &&
          at + sample[0] <= end &&
          !add(base, { at: time, minutes: sample[0], metrics: sample[1] })
        )
          break outer;
      }
    }
    // Batches drain oldest first. Persist the exclusive metric boundary
    // before transmission, not on ACK, including when a chunk is emptied.
    let through = this.sentThrough;
    for (const record of records) {
      if (record.metrics)
        through = Math.max(through, record.at / MINUTE + record.minutes);
    }
    if (through > this.sentThrough) {
      this.sentThrough = through;
      try {
        this.storage?.setItem(SENT, String(through));
      } catch {
        this.incomplete = true;
      }
    }
    return records;
  }

  acknowledge(records: HistoryRecord[], rejected = false) {
    const changed = new Set<number>();
    for (const record of records) {
      const minute = record.at / MINUTE;
      const base = floor(minute, CHUNK);
      const at = minute - base;
      const chunk = this.chunks.get(base);
      if (!chunk) continue;
      if (record.metrics) delete chunk.samples[at];
      else {
        delete chunk.flags[at];
        chunk.activity =
          chunk.activity.slice(0, at) +
          spaces(record.minutes) +
          chunk.activity.slice(at + record.minutes);
      }
      changed.add(base);
    }
    this.pinned.clear();
    if (rejected) this.incomplete = true;
    for (const base of changed) this.save(base, this.chunks.get(base)!);
  }
}

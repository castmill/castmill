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
interface Observations {
  activity: string;
  flags: Record<number, Flags>;
  samples: Record<number, [5 | 60 | 360, Metrics]>;
}

interface Chunk extends Observations {
  // Only the running clock epoch may be shifted. Both parts share one budget.
  current?: Observations;
}

const floor = (n: number, width: number) => Math.floor(n / width) * width;
const empty = (): Chunk => ({ activity: '', flags: {}, samples: {} });
const key = (base: number) => PREFIX + base;
const offsets = (object: object) => Object.keys(object).map(Number);
const spaces = (length: number) => Array(length + 1).join(' ');

function compact(chunk: Observations, width: 60 | 360, sentThrough: number) {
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

function validate(chunk: Observations) {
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
}

function writeActivity(chunk: Observations, at: number, activity: Activity) {
  const padded =
    chunk.activity + spaces(Math.max(0, at - chunk.activity.length));
  const previous = padded[at];
  if (
    (previous === 'c' || previous === 'p') &&
    (activity === 's' || activity === 'u' || activity === 'i')
  )
    return;
  chunk.activity = padded.slice(0, at) + activity + padded.slice(at + 1);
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
  blocked = false;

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
            const chunk: Chunk = JSON.parse(text);
            validate(chunk);
            if (chunk.current) validate(chunk.current);
            this.chunks.set(base, chunk);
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
      if (same) this.storage = storage;
      storage.setItem(PREFIX, ':' + identity);
      this.storage = storage;
      // Reserve space so advancing the boundary need not grow localStorage.
      if (!this.sentThrough) storage.setItem(SENT, this.boundary(0));
    } catch {
      this.incomplete = true;
    }
    // An earlier boot's monotonic clock is no longer available.
    this.discardUnanchored();
  }

  discardUnanchored() {
    for (const [base, chunk] of this.chunks) {
      if (!chunk.current) continue;
      delete chunk.current;
      this.incomplete = true;
      this.save(base, chunk);
    }
  }

  private boundary(minute: number) {
    return ('0000000000000000' + minute).slice(-16);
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
      !chunk.current &&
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
      const trusted = this.clockTrusted();
      if (trusted && base + CHUNK <= minute - WINDOW) this.remove(base);
      else if (
        trusted &&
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
        const parts = chunk.current ? [chunk, chunk.current] : [chunk];
        if (action === 'compact') {
          if (
            base < this.sentThrough ||
            base + CHUNK > minute ||
            !offsets(chunk.samples).some((at) => chunk.samples[at][0] !== CHUNK)
          )
            continue;
          compact(chunk, 360, this.sentThrough - base);
        } else if (action === 'metrics') {
          if (!parts.some((part) => Object.keys(part.samples).length)) continue;
          for (const part of parts) {
            if (!Object.keys(part.samples).length) continue;
            const firstLost = Math.min(...offsets(part.samples));
            part.flags[firstLost] = {
              ...part.flags[firstLost],
              incomplete: true,
            };
            part.samples = {};
          }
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
    const stored = this.chunks.get(base) ?? empty();
    const chunk = this.clockTrusted() ? stored : (stored.current ??= empty());
    writeActivity(chunk, at, activity);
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
    this.save(base, stored);
  }

  cancelShutdown(minute: number) {
    const base = floor(minute, CHUNK);
    const chunk = this.chunks.get(base);
    if (!chunk) return;
    const part = this.clockTrusted() ? chunk : chunk.current;
    const flags = part?.flags[minute - base];
    if (!part || !flags?.shutdown) return;
    delete flags.shutdown;
    if (!Object.keys(flags).length) delete part.flags[minute - base];
    this.save(base, chunk);
  }

  // The first trusted server clock can date observations from this running
  // session, but not those made before a reboot or clock discontinuity.
  reanchor(shift: number) {
    const changed = new Map<number, Chunk>();
    const destination = (minute: number) => {
      const base = floor(minute, CHUNK);
      const chunk = changed.get(base) ?? this.chunks.get(base) ?? empty();
      changed.set(base, chunk);
      return { chunk, at: minute - base };
    };
    for (const [base, stored] of this.chunks) {
      const source = stored.current;
      if (!source) continue;
      delete stored.current;
      changed.set(base, stored);
      if (
        !shift &&
        !stored.activity &&
        !offsets(stored.flags).length &&
        !offsets(stored.samples).length
      ) {
        stored.activity = source.activity;
        stored.flags = source.flags;
        stored.samples = source.samples;
        continue;
      }
      for (let i = 0; i < source.activity.length; i++) {
        const state = source.activity[i];
        if (state === ' ') continue;
        const { chunk, at } = destination(base + i + shift);
        writeActivity(chunk, at, state as Activity);
      }
      for (const i of offsets(source.flags)) {
        const { chunk, at } = destination(base + i + shift);
        const flags = source.flags[i];
        if (flags.boot) flags.boot += shift * MINUTE;
        chunk.flags[at] = { ...chunk.flags[at], ...flags };
      }
      for (const slot of offsets(source.samples)) {
        const sample = source.samples[slot];
        const { chunk, at } = destination(
          floor(base + slot + shift, sample[0])
        );
        chunk.samples[at] ??= sample;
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
    this.blocked = false;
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
      try {
        this.storage?.setItem(SENT, this.boundary(through));
        this.sentThrough = through;
      } catch {
        // Do not expose a persisted slot to the server unless a restart
        // will still know not to compact it. Activity ACKs can free space.
        const safe = records.filter((record) => !record.metrics);
        this.blocked = !safe.length;
        if (this.blocked) this.pinned.clear();
        return safe;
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

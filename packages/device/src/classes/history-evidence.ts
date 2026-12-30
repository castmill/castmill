import type { TelemetryData } from '../interfaces/machine';
import type { Activity, Metrics, SensorSlots } from './history-queue';

export class PlatformRead {
  private pending?: Promise<TelemetryData>;

  constructor(private read: () => Promise<TelemetryData>) {}

  get() {
    if (!this.pending) {
      // There is no cancellation contract for a Machine. Even on timeout
      // don't launch another native operation until the first settles.
      const operation = Promise.resolve().then(this.read);
      const release = () => {
        this.pending = undefined;
      };
      operation.then(release, release);
      this.pending = new Promise<TelemetryData>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(Error('Platform telemetry timed out')),
          10_000
        );
        operation.then(resolve, reject).then(() => clearTimeout(timer));
      });
    }
    return this.pending;
  }
}

export class HistoryMetrics {
  constructor(private sensors: SensorSlots = { temps: [], fans: [] }) {}

  sample(data: TelemetryData) {
    const result: Metrics = {};
    const put = (key: keyof Metrics, value?: number, max = 100, min = 0) => {
      if (
        value === undefined ||
        !Number.isFinite(value) ||
        value < min ||
        value > max
      )
        return;
      const n = Math.round(value * 100) / 100;
      result[key] = [n, 1, n, n];
    };
    const percent = (stat?: TelemetryData['memory']) =>
      stat &&
      Number.isFinite(stat.totalBytes) &&
      stat.totalBytes > 0 &&
      Number.isFinite(stat.usedBytes)
        ? (100 * stat.usedBytes) / stat.totalBytes
        : undefined;

    put('cpu', data.cpuUsagePercent);
    put('memory', percent(data.memory));
    put('storage', percent(data.storage));
    put('wifi', data.network?.wifiSignalStrengthPercent);
    put('battery', data.battery?.levelPercent);
    put('load', data.cpuLoadAvg?.five, 100_000);
    const slot = (labels: string[], label: string, limit: number) => {
      if (typeof label !== 'string') return -1;
      const name = label.slice(0, 64);
      const index = labels.indexOf(name);
      if (index !== -1 || labels.length >= limit) return index;
      return labels.push(name) - 1;
    };
    for (const sensor of data.temperatures ?? []) {
      const index = slot(this.sensors.temps, sensor.label, 4);
      if (index >= 0)
        put(`temp${index}` as keyof Metrics, sensor.celsius, 1000, -273.15);
    }
    for (const sensor of data.fanSpeeds ?? []) {
      const index = slot(this.sensors.fans, sensor.label, 2);
      if (index >= 0)
        put(`fan${index}` as keyof Metrics, sensor.rpm, 1_000_000);
    }
    return result;
  }
}

function visible(node: HTMLElement | SVGElement, root: HTMLElement) {
  for (
    let el: HTMLElement | SVGElement | null = node;
    el;
    el = el.parentElement
  ) {
    if (
      el.style.visibility === 'hidden' ||
      el.style.display === 'none' ||
      el.style.opacity === '0'
    )
      return false;
    if (el === root) return true;
  }
  return false;
}

function isLocal(source: string) {
  return (
    /^(blob:|file:|https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/castmill-cache\/)/i.test(
      source
    ) ||
    /^local:\/\/\/?[^/?#\s]/i.test(source) ||
    /^https:\/\/localhost\/_capacitor_file_\/[^/?#\s]/.test(source)
  );
}

type PlayerState = 'starting' | 'failed' | 'stopped' | 'standby';

export class PlaybackEvidence {
  private rendered?: Activity;
  private visibleItems?: WeakSet<HTMLElement>;
  private videos = new WeakMap<
    HTMLVideoElement,
    { time: number; frames?: number; source: string }
  >();
  private progress = false;
  private position?: number;
  private state: PlayerState = 'stopped';

  transition(state: PlayerState): Activity {
    this.state = state;
    return this.resetEvidence();
  }

  resetEvidence(): Activity {
    this.rendered = undefined;
    this.visibleItems = undefined;
    this.videos = new WeakMap();
    this.position = undefined;
    this.progress = false;
    if (this.state === 'standby') return 't';
    return this.state === 'stopped' ? 'i' : this.state === 'failed' ? 's' : 'u';
  }

  tick(position: number) {
    // A loop can move backwards, or return to the exact same position at
    // every checkpoint. Observe the intervening playlist positions too.
    if (this.position !== undefined && this.position !== position)
      this.progress = true;
    this.position = position;
  }

  itemProgress(item: HTMLElement) {
    if (
      this.state !== 'starting' ||
      this.rendered === 'c' ||
      !item.firstElementChild ||
      !visible(item, document.body) ||
      item.querySelector('[data-layer]')
    )
      return;

    // Sample the actual item while playing, before the next transition can
    // replace it. Optional backgrounds do not gate a visible text widget.
    const activity = this.mediaActivity(item);
    if (activity === 'c' || activity === 'p') {
      this.rendered = activity;
      return;
    }
    const components = item.querySelectorAll<HTMLElement | SVGElement>(
      '[data-component="text"], [data-component="qr-code"] > svg, iframe[data-component="web"][data-web-ready="true"]'
    );
    for (let i = 0; i < components.length; i++) {
      const component = components[i];
      if (
        visible(component, item) &&
        (component.getAttribute('data-component') !== 'text' ||
          component.textContent?.trim())
      ) {
        this.rendered = 'p';
        return;
      }
    }
  }

  consumeItemEvidence() {
    const rendered = this.rendered;
    this.rendered = undefined;
    return rendered;
  }

  observe(layer?: HTMLElement, blocked = false): Activity {
    let progress = this.progress;
    this.progress = false;
    const rendered = this.consumeItemEvidence();
    if (this.state === 'standby') return 't';
    if (this.state === 'stopped') return 'i';
    if (rendered) return rendered;
    if (!layer?.firstElementChild || blocked || !visible(layer, layer))
      return 's';
    // Layout playlists run their own clocks. Count a newly displayed item,
    // not a hidden preload or the first snapshot of an already static page.
    const items = layer.querySelectorAll<HTMLElement>('[data-layer]');
    const current = new WeakSet<HTMLElement>();
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item.firstElementChild || !visible(item, layer)) continue;
      if (this.visibleItems && !this.visibleItems.has(item)) progress = true;
      current.add(item);
    }
    this.visibleItems = current;
    return this.mediaActivity(layer, progress);
  }

  private mediaActivity(layer: HTMLElement, progress = true): Activity {
    // Exclude hidden preloads. A running playlist clock alone isn't proof
    // that a video is advancing; static content only needs to be ready.
    const media = layer.querySelectorAll<HTMLImageElement | HTMLVideoElement>(
      'img,video'
    );
    let seen = false;
    let ready = false;
    let local = true;
    let pending = false;
    for (let i = 0; i < media.length; i++) {
      const element = media[i];
      if (!visible(element, layer)) continue;
      seen = true;
      if (element instanceof HTMLVideoElement) {
        const source = element.currentSrc || element.src;
        const time = element.currentTime;
        const quality = element.getVideoPlaybackQuality?.();
        const frames =
          quality && quality.totalVideoFrames - quality.droppedVideoFrames;
        const previous = this.videos.get(element);
        this.videos.set(element, { time, frames, source });
        if (element.paused || element.ended || element.readyState < 2) continue;
        // Short clips can finish between checks, or loop to the same time.
        if (!previous || previous.source !== source) {
          if (!element.played.length) {
            pending = true;
            continue;
          }
        } else if (
          previous.time === time &&
          !(
            frames !== undefined &&
            previous.frames !== undefined &&
            frames > previous.frames
          )
        )
          continue;
        else progress = true;
      } else if (!element.complete || !element.naturalWidth) continue;
      ready = true;
      local = local && isLocal(element.currentSrc || element.src);
    }
    const images = layer.querySelectorAll<HTMLElement>(
      '[data-component="image"], [data-component="image"] > [data-motion]'
    );
    for (let i = 0; i < images.length; i++) {
      if (!visible(images[i], layer)) continue;
      seen = true;
      if (images[i].getAttribute('data-image-ready') !== 'true') continue;
      const source =
        images[i].style.backgroundImage.match(/^url\(["']?([^"']+)/i);
      if (!source) continue;
      ready = true;
      local = local && isLocal(source[1]);
    }
    if (!seen) return 'u';
    if (!ready) return pending ? 'u' : 's';
    if (!progress) return 's';
    return local ? 'c' : 'p';
  }
}

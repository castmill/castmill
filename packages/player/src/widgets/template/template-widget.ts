import { JSX } from 'solid-js';

import { ResourceManager } from '@castmill/cache';
import {
  BehaviorSubject,
  Observable,
  ReplaySubject,
  forkJoin,
  from,
  NEVER,
  of,
} from 'rxjs';
import {
  catchError,
  filter,
  mergeMap,
  map,
  switchMap,
  take,
} from 'rxjs/operators';
import { TimelineWidget } from '../timeline-widget';

import { render } from 'solid-js/web';
import { Template, TemplateComponent } from './template';
import { TemplateConfig } from './binding';
import { notifyFontMetricsChanged } from './font-events';
import { JsonWidget, JsonWidgetFont } from '../../interfaces';
import { resolveServerUrl } from '../../utils';
import { JsonWidgetConfig } from '../../interfaces/json-widget-config.interface';
import {
  isPreviewLoadFrozen,
  PlayerGlobals,
  PlayerRuntimeError,
  WidgetPlaybackSample,
} from '../../interfaces/player-globals.interface';

/**
 * Template Widget
 *
 * This widget allows to create a custom widget using a template.
 *
 */

export interface TemplateWidgetOptionsOld {
  name: string;
  template: any; // We specify any, but it should be JsonTemplate.
  config: TemplateConfig;
  fonts?: JsonWidgetFont[];
  medias: string[];
  style: JSX.CSSProperties;
  classes?: string;
}
export interface TemplateWidgetOptions {
  widget: JsonWidget;
  config: JsonWidgetConfig;
  fonts?: JsonWidgetFont[];
  medias?: string[];
  style?: JSX.CSSProperties;
  classes?: string;
  globals: PlayerGlobals;
}

export class TemplateWidget extends TimelineWidget {
  private fontFaces: { [key: string]: Promise<FontFace> } = {};
  private medias: { [key: string]: string } = {};
  private template: TemplateComponent;
  private config: TemplateConfig;
  private displayDuration?: number;
  private messagePageMs?: number;
  private lastRuntimeDuration?: number;
  /** How long the playlist item shows this widget, when the item fixes it. */
  private itemDuration?: number;
  // Emits once the rendered template is ready, e.g. its videos have loaded.
  private ready$?: ReplaySubject<void>;
  private disposeRender?: () => void;
  // Globals for the rendered components; blocked videos report to this
  // widget's playlist item. Nested blocks are tracked separately for finite
  // parent playback.
  private globals: PlayerGlobals;
  private blocks = new Map<object, PlayerRuntimeError>();
  private readinessBlocks = new Map<object, PlayerRuntimeError>();
  private blocked = new BehaviorSubject<PlayerRuntimeError | undefined>(
    undefined
  );
  private readiness = new BehaviorSubject<PlayerRuntimeError | undefined>(
    undefined
  );
  private reportedReadiness?: PlayerRuntimeError;
  private readinessActive = true;
  private blockedSince?: number;
  private blockedTotal = 0;
  private playbackProbes = new Set<() => WidgetPlaybackSample | undefined>();

  constructor(
    resourceManager: ResourceManager,
    private opts: TemplateWidgetOptions
  ) {
    super(resourceManager, opts);
    this.timeline.setLoop(opts.globals.loopPlaylistItem !== false);
    this.timeline.setPlaybackDurationProvider(() => this.duration());

    this.globals = Object.assign({}, opts.globals, {
      setPlaybackBlocked: (source: object, block?: PlayerRuntimeError) =>
        this.setBlocked(source, block),
      observeWidgetPlayback: (read: () => WidgetPlaybackSample | undefined) => {
        this.playbackProbes.add(read);
        return () => this.playbackProbes.delete(read);
      },
      setPlaybackReadinessBlocked: (
        source: object,
        block?: PlayerRuntimeError
      ) => this.setReadinessBlocked(source, block),
    });

    const optionsSchema = opts.widget.options_schema;
    const declaresOverrides = Array.isArray(optionsSchema)
      ? optionsSchema.some((option) => option && option.key === 'overrides')
      : optionsSchema &&
        Object.prototype.hasOwnProperty.call(optionsSchema, 'overrides');
    this.config = {
      ...opts.config,
      textOverridesEnabled: !declaresOverrides,
    };
    this.template = TemplateComponent.fromJSON(
      opts.widget.template,
      resourceManager,
      this.globals,
      this.config
    );

    const options = opts.config.options;
    // Keep the shared photo motion and video on the full message sequence,
    // even before media metadata or the first page is ready.
    if (
      (opts.widget.slug === 'messages' ||
        opts.widget.meta?.system_widget === 'messages') &&
      (!opts.widget.scope || opts.widget.scope === 'system') &&
      Array.isArray(options?.messages) &&
      options.messages.length
    ) {
      this.messagePageMs = Number(options.page_duration ?? 10) * 1000;
      this.displayDuration = Math.round(
        options.messages.length * this.messagePageMs
      );
      this.timeline.setDuration(this.displayDuration);
      return;
    }
    const durationOption = options?.display_duration ?? options?.duration;
    if (typeof durationOption === 'number' && durationOption > 0) {
      this.displayDuration = durationOption * 1000; // Convert seconds to ms
      this.timeline.setDuration(this.displayDuration);
    }
  }

  blocked$(): Observable<PlayerRuntimeError | undefined> {
    return this.blocked;
  }

  samplePlayback(): WidgetPlaybackSample[] {
    const samples: WidgetPlaybackSample[] = [];
    this.playbackProbes.forEach((read) => {
      const sample = read();
      if (sample) samples.push(sample);
    });
    return samples;
  }

  readiness$(): Observable<PlayerRuntimeError | undefined> {
    return this.readiness;
  }

  private setBlocked(source: object, block?: PlayerRuntimeError): void {
    if (block) {
      this.blocks.set(source, block);
    } else {
      this.blocks.delete(source);
    }
    let current: PlayerRuntimeError | undefined;
    this.blocks.forEach((value) => {
      current = current || value;
    });
    if (current !== this.blocked.getValue()) {
      if (current && this.blockedSince === undefined) {
        this.blockedSince = Date.now();
      } else if (!current && this.blockedSince !== undefined) {
        this.blockedTotal += Date.now() - this.blockedSince;
        this.blockedSince = undefined;
      }
      this.blocked.next(current);
    }
    this.reportReadiness();
  }

  private setReadinessBlocked(
    source: object,
    block?: PlayerRuntimeError
  ): void {
    if (block) {
      this.readinessBlocks.set(source, block);
    } else {
      this.readinessBlocks.delete(source);
    }

    let current: PlayerRuntimeError | undefined;
    this.readinessBlocks.forEach((value) => {
      current = current || value;
    });
    if (current !== this.readiness.getValue()) {
      this.readiness.next(current);
    }
    this.reportReadiness();
  }

  private reportReadiness(): void {
    let current: PlayerRuntimeError | undefined;
    if (this.readinessActive) {
      this.blocks.forEach((value) => {
        current = current || value;
      });
      this.readinessBlocks.forEach((value) => {
        current = current || value;
      });
    }
    if (current !== this.reportedReadiness) {
      this.reportedReadiness = current;
      this.opts.globals.setPlaybackReadinessBlocked?.(this, current);
    }
  }

  // Total time any rendered component has been blocked.
  private blockedTime(): number {
    return (
      this.blockedTotal +
      (this.blockedSince === undefined ? 0 : Date.now() - this.blockedSince)
    );
  }

  /**
   *
   * Loads all the required assets by the template, such as
   * fonts, images, etc.
   *
   * @returns
   */
  private load() {
    return forkJoin([this.loadFonts(), this.loadMedias()]).pipe(
      catchError((error) => {
        console.error('Template assets could not be loaded', error);
        const block: PlayerRuntimeError = { category: 'media-load', error };
        this.globals.reportError?.(block);
        this.setBlocked(this, block);
        return NEVER;
      })
    );
  }

  private loadFonts() {
    if (!this.opts.fonts || this.opts.fonts.length === 0) {
      return of('no:fonts');
    }

    const fontFaces = this.fontFaces;
    const baseUrl = this.globals.baseUrl;
    return from(this.opts.fonts).pipe(
      mergeMap((font) => {
        const fontUrl = resolveServerUrl(font.url, baseUrl);
        const loading = from(this.resourceManager.getMedia(fontUrl)).pipe(
          mergeMap((url) => {
            if (this.fontFaces !== fontFaces) return of('font:cancelled');
            if (!fontFaces[font.name]) {
              fontFaces[font.name] = this.loadFont(
                font.name,
                url || fontUrl,
                fontFaces
              ).catch((error) => {
                delete fontFaces[font.name];
                throw error;
              });
            }
            return from(fontFaces[font.name]);
          }),
          // An optional font must never block the widget: it renders with
          // the fallback families of its CSS instead.
          catchError((error) => {
            if (!font.optional) throw error;
            if (this.fontFaces === fontFaces) {
              console.warn(`Optional font ${font.name} failed to load`, error);
            }
            return of('font:optional-failed');
          })
        );
        if (font.optional) {
          loading.subscribe();
          return of('font:optional-loading');
        }
        return loading;
      })
    );
  }

  private loadFont(
    name: string,
    url: string,
    fontFaces: { [key: string]: Promise<FontFace> }
  ) {
    const fontFace = new FontFace(name, `url(${url})`);

    return fontFace.load().then((loadedFace) => {
      if (this.fontFaces === fontFaces) {
        (document.fonts as any).add(loadedFace);
        notifyFontMetricsChanged();
      }
      return loadedFace;
    });
  }

  private loadMedias() {
    if (!this.opts.medias || this.opts.medias.length === 0) {
      return of('no:medias');
    }
    return from(this.opts.medias).pipe(
      mergeMap((url) =>
        from(this.resourceManager.getMedia(url)).pipe(
          map((cachedUrl) => {
            this.medias[url] = cachedUrl || url;
            return of('media:cached');
          })
        )
      )
    );
  }

  async unload() {
    super.unload();
    const runtimeDuration = this.timeline.duration();
    if (runtimeDuration > 0) this.lastRuntimeDuration = runtimeDuration;

    this.readinessActive = false;
    this.reportReadiness();

    this.disposeRender?.();
    this.disposeRender = undefined;
    this.ready$?.complete();
    this.ready$ = undefined;

    // Note: there is a risk here that we remove a font that is still in use by another widget.
    // We would need to either keep track of the fonts in use or add a unique prefix to the font name.
    // Probably a global font cache would be the best solution.
    // A watchdog retry must not reuse a pending font from the cancelled show.
    const fontFaces = this.fontFaces;
    this.fontFaces = {};
    const fontFaceSet = document.fonts;
    void Promise.all(
      Object.keys(fontFaces).map((name) =>
        fontFaces[name].then(
          (face) => {
            if ((fontFaceSet as any).delete(face)) notifyFontMetricsChanged();
          },
          // Font load failures are reported by load(); no face was added.
          () => undefined
        )
      )
    );
  }

  show(el: HTMLElement, offset: number, retry = false) {
    this.setBlocked(this);
    this.readinessActive = true;
    this.reportReadiness();

    // Note: we need to think how data is refreshed when the model changes.
    const basetime = Date.now();
    const blockedAtBase = this.blockedTime();

    return this.load().pipe(
      switchMap(() => {
        if (!this.disposeRender || !this.ready$) {
          this.listenForMessages();
          const ready$ = new ReplaySubject<void>(1);
          this.ready$ = ready$;
          this.disposeRender = render(
            () =>
              Template({
                name: this.opts.widget.name,
                root: this.template,
                fontScale: this.opts.widget.template.fontScale === true,
                config: this.config,
                style: this.opts?.style,
                timeline: this.timeline,
                globals: this.globals,
                resourceManager: this.resourceManager,
                onReady: () => ready$.next(),
              }),
            el
          );
        }

        // A show that arrives while the template is still getting ready (for
        // example a seek of a layout area while its first video loads) must
        // wait as well. Otherwise playback starts with default durations,
        // such as 10s for a video whose metadata hasn't loaded yet.
        return this.ready$.pipe(
          take(1),
          switchMap(() => {
            // Seek to compensate for the time spent loading the assets. Time
            // spent waiting for a decoder is excluded: playlists hold their
            // clock while an item is blocked.
            const blocked = this.blockedTime() - blockedAtBase;
            const elapsed =
              retry || isPreviewLoadFrozen(this.opts.globals)
                ? 0
                : Math.max(0, Date.now() - basetime - blocked);
            return this.seek(offset + elapsed).pipe(
              map(() => 'template-widget:shown')
            );
          })
        );
      })
    );
  }

  mimeType(): string {
    return 'template/widget';
  }

  /**
   * The frame a paused preview shows for `offset`: the template's
   * `previewTime` when parked at the start of the item or message.
   */
  private previewFrame(offset: number): number {
    const show = this.opts.globals.showPreviewFrames;
    const page = this.messagePageMs;
    if (
      offset !== 0 &&
      (!page || Math.round(Math.round(offset / page) * page) !== offset)
    ) {
      return offset;
    }
    if (!(typeof show === 'function' ? show() : show)) {
      return offset;
    }
    const time = this.opts.widget.template.previewTime;
    if (typeof time !== 'number' || !isFinite(time) || time <= 0) return offset;
    // The item's own length, not the content's: entrances alone may end
    // long before a fixed-length item does.
    const duration = this.itemDuration || this.duration();
    return duration > 0 && offset + time >= duration ? offset : offset + time;
  }

  seek(offset: number): Observable<[number, number]> {
    const frame = this.previewFrame(offset);
    const seeked = super.seek(frame);
    // Playback still starts at the requested offset (with the entrance).
    this.offset = offset;
    return seeked.pipe(
      map(([, rest]): [number, number] => [offset, rest]),
      switchMap((result) =>
        this.readiness.pipe(
          // Decoder-blocked zones must reach playback so their playlists can skip.
          filter((block) => !block || block.category === 'playback'),
          take(1),
          map(() => result)
        )
      )
    );
  }

  /** The fixed length of the playlist item that shows this widget. */
  setItemDuration(duration: number): void {
    this.itemDuration = duration > 0 ? duration : undefined;
  }

  setDurationHint(duration: number): void {
    if (this.lastRuntimeDuration === undefined && duration > 0) {
      this.lastRuntimeDuration = duration;
    }
  }

  duration(): number {
    // If displayDuration was explicitly set from options, use that
    if (this.displayDuration && this.displayDuration > 0) {
      return this.displayDuration;
    }

    // Prefer the dynamic timeline duration if it's available (non-zero).
    // This is important for components like video that add their own timeline items
    // with actual durations after loading (e.g., actual video length).
    const timelineDuration = this.timeline.duration();

    // Fall back to the static resolveDuration for components that don't
    // dynamically add timeline items (e.g., static images, text).
    // Note: resolveDuration may return 0 or NaN if bindings aren't resolved yet,
    // so we default to 10000ms (10 seconds) in that case.
    const resolved = this.template.resolveDuration(this.medias);

    if (timelineDuration > 0) {
      this.lastRuntimeDuration = timelineDuration;
      return timelineDuration;
    }

    if (this.lastRuntimeDuration !== undefined) {
      return this.lastRuntimeDuration;
    }

    return resolved > 0 ? resolved : 10000;
  }
}

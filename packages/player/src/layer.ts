/*
  Layer is the item that can be added to a playlist.

  (c) 2011-2025 Castmill AB All Rights Reserved
*/
import { JSX } from 'solid-js';
import { ResourceManager } from '@castmill/cache';

import { EventEmitter } from 'eventemitter3';
import {
  TemplateComponentType,
  TemplateWidget,
  TemplateWidgetOptions,
  Widget,
} from './widgets';
import { of, Observable } from 'rxjs';
import { catchError, last, map, tap, takeUntil } from 'rxjs/operators';
import { JsonLayer, JsonPlaylist } from './interfaces';
import { applyCss, parseAspectRatio } from './utils';
import { getLogicalSize } from './utils/logical-size';
import {
  PlaylistTransition,
  resolveItemTransition,
} from './transitions/playlist-transition';
import {
  PlayerGlobals,
  PlayerRuntimeError,
} from './interfaces/player-globals.interface';

/**
 * Computes style for a widget based on its aspect ratio.
 * Returns a base style with 100% width and height - the widget's
 * actual dimensions are computed dynamically by the Layer's ResizeObserver.
 */
function computeWidgetStyle(
  baseStyle: JSX.CSSProperties | undefined,
  aspectRatio: string | undefined
): JSX.CSSProperties {
  const defaultStyle: JSX.CSSProperties = {
    width: '100%',
    height: '100%',
  };

  const ratio = parseAspectRatio(aspectRatio);
  if (ratio === null) {
    return baseStyle || defaultStyle;
  }

  // Base style - actual dimensions will be computed by ResizeObserver
  // Using 100% width/height as initial values, will be overridden
  return {
    ...baseStyle,
    width: '100%',
    height: '100%',
  };
}

export interface LayerDebugInfo {
  widget?: string;
  type?: string;
  media?: string;
}

function findMediaName(options?: Record<string, unknown>): string | undefined {
  if (!options) return;
  const keys = Object.keys(options);
  for (let i = 0; i < keys.length; i++) {
    const value = options[keys[i]] as { name?: unknown; files?: unknown };
    if (
      value &&
      typeof value === 'object' &&
      value.files &&
      typeof value.name === 'string'
    ) {
      return value.name;
    }
  }
}

export class Layer extends EventEmitter {
  el: HTMLElement;
  debugInfo: LayerDebugInfo = {};
  offset = 0;
  slack: number = 0;
  /**
   * Transition into this layer when it plays in a playlist, overriding the
   * playlist transition: `undefined` keeps it, `null` cuts.
   */
  transition?: PlaylistTransition | null;

  private widget?: Widget;
  private _duration = 0;
  private widgetAspectRatio: number | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private resizeListener: (() => void) | null = null;
  private globals?: PlayerGlobals;
  private retryFactory?: () => Layer;

  /**
   * Gets the effective aspect ratio for a widget.
   * For widgets with a layoutRef in options (like Layout Widget), uses the layout's aspect ratio.
   * Otherwise falls back to the widget's default aspect ratio.
   */
  private static getEffectiveAspectRatio(json: JsonLayer): string | undefined {
    // Check if there's a layoutRef in the options with an aspectRatio
    const options = json.config?.options;
    if (options) {
      const keys = Object.keys(options);
      for (let i = 0; i < keys.length; i++) {
        const value = options[keys[i]];
        if (
          value &&
          typeof value === 'object' &&
          'aspectRatio' in value &&
          'layoutId' in value
        ) {
          // This is a layoutRef value - use its aspect ratio
          return (value as { aspectRatio: string }).aspectRatio;
        }
      }
    }

    // Fall back to widget's default aspect ratio
    return json.widget.aspect_ratio;
  }

  /**
   * Creates a new Layer from a json deserialized object.
   *
   * @param json
   */
  static fromJSON(
    json: JsonLayer,
    resourceManager: ResourceManager,
    globals: PlayerGlobals
  ): Layer {
    // Get effective aspect ratio (from layoutRef if present, otherwise widget default)
    const effectiveAspectRatio = Layer.getEffectiveAspectRatio(json);

    // Compute widget style based on effective aspect ratio
    const widgetStyle = computeWidgetStyle(json.style, effectiveAspectRatio);

    const widget = new TemplateWidget(resourceManager, {
      widget: json.widget,
      config: json.config,
      style: widgetStyle,
      globals,
      // Pass fonts from widget definition for FontFace API loading
      fonts: json.widget.fonts,
    });

    const layer = new Layer(json.name, {
      duration: json.duration,
      slack: json.slack,
      style: widgetStyle,
      widget,
      widgetAspectRatio: effectiveAspectRatio,
    });
    layer.debugInfo = {
      widget: json.widget.name,
      type: json.widget.template?.type,
      media: findMediaName(json.config?.options),
    };
    layer.transition = resolveItemTransition(json.transition);
    layer.forwardErrors(globals);
    layer.retryFactory = () => Layer.fromJSON(json, resourceManager, globals);

    return layer;
  }

  /**
   *
   * Creates a new Layer from a playlist. Useful if you want to easily add a playlist
   * as an item in another playlist.
   *
   * @param playlist The playlist to create a layer from as a JsonPlaylist
   * @param resourceManager The resource manager to use for loading the widget's assets.
   *
   * @param opts
   */
  static fromPlaylist(
    playlist: JsonPlaylist,
    resourceManager: ResourceManager,
    globals: PlayerGlobals
  ): Layer {
    if (playlist.locale && !globals.locale) {
      globals = { ...globals, locale: playlist.locale };
    }
    const widget: TemplateWidget = new TemplateWidget(resourceManager, {
      name: 'layout',
      // Don't set a fixed duration - let the widget calculate it dynamically
      // based on its content (e.g., scroller duration, video length, etc.)
      widget: {
        id: 666,
        name: 'layout-1-1',
        description: 'Main playlist layout',
        template: {
          name: 'Main playlist layout',
          type: TemplateComponentType.Layout,
          opts: {
            containers: [
              {
                playlist,
                style: {
                  width: '100%',
                  height: '100%',
                  left: '0%',
                  top: '0%',
                  overflow: 'auto',
                },
              },
            ],
          },
        },
      },
      fonts: [],
      style: {
        width: '100%',
        height: '100%',
      },
      config: {
        id: 'layout-config-1',
        widget_id: 666,
        options: {},
        data: {},
      },
      globals,
    } as TemplateWidgetOptions);

    // Don't pass explicit duration - let Layer.duration() use widget.duration()
    // which will calculate based on the actual content
    const layer = new Layer(playlist.name, {
      widget,
    });
    layer.debugInfo = {
      widget: 'playlist',
      type: TemplateComponentType.Layout,
    };
    layer.forwardErrors(globals);
    return layer;
  }

  constructor(
    public name: string,
    opts?: {
      duration?: number;
      slack?: number; // Some extra slack over the widget duration.
      widget?: Widget;
      style?: JSX.CSSProperties;
      widgetAspectRatio?: string;
    }
  ) {
    super();

    this._duration = opts?.duration || 0;
    this.slack = opts?.slack || 0;
    this.widget = opts?.widget;
    if (this._duration && this.widget instanceof TemplateWidget) {
      this.widget.setItemDuration(this._duration);
    }
    this.widgetAspectRatio = parseAspectRatio(opts?.widgetAspectRatio);

    this.el = document.createElement('div');

    const { style, dataset } = this.el;

    if (opts?.style) {
      applyCss(this.el, opts.style);
    }

    style.position = 'absolute';
    style.width = '100%';
    style.height = '100%';
    style.display = 'flex';
    style.justifyContent = 'center';
    style.alignItems = 'center';

    dataset['layer'] = this.name;

    // The aspect-ratio observer (or window resize listener) is set up lazily
    // in show(): hidden layers that are never shown (e.g. a layout's
    // duration-only playlists) must not leave listeners on window.
  }

  private forwardErrors(globals: PlayerGlobals): void {
    this.globals = globals;
    this.on('error', (error) => {
      globals.reportError?.({ category: 'playback', error });
    });
  }

  /**
   * Sets up a ResizeObserver to dynamically compute widget dimensions based on container size.
   * Computes actual width/height values that maintain the widget's aspect ratio while fitting
   * within the container (object-fit: contain behavior).
   */
  private setupResizeObserver() {
    if (typeof ResizeObserver === 'undefined') {
      this.resizeListener = () => this.updateWidgetDimensions();
      window.addEventListener('resize', this.resizeListener);
      this.updateWidgetDimensions();
      return;
    }

    this.resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        this.updateWidgetDimensions(entry.contentRect);
      }
    });

    this.resizeObserver.observe(this.el);
  }

  private updateWidgetDimensions(
    bounds: Pick<DOMRectReadOnly, 'width' | 'height'> = getLogicalSize(this.el)
  ) {
    const { width, height } = bounds;
    if (width === 0 || height === 0 || this.widgetAspectRatio === null) return;

    const widgetEl = this.el.firstElementChild as HTMLElement;
    if (!widgetEl) return;

    const containerRatio = width / height;
    const widgetRatio = this.widgetAspectRatio;
    let computedWidth: number;
    let computedHeight: number;

    if (widgetRatio > containerRatio) {
      computedWidth = width;
      computedHeight = width / widgetRatio;
    } else {
      computedHeight = height;
      computedWidth = height * widgetRatio;
    }

    widgetEl.style.width = `${computedWidth}px`;
    widgetEl.style.height = `${computedHeight}px`;
    widgetEl.style.minWidth = `${computedWidth}px`;
  }

  toggleDebug() {
    this.widget?.toggleDebug();
  }

  /**
   * Emits why the layer cannot play right now, e.g. a video waiting for a
   * hardware decoder, or undefined when it can.
   */
  blocked$(): Observable<PlayerRuntimeError | undefined> {
    return this.widget ? this.widget.blocked$() : of(undefined);
  }

  readiness$(): Observable<PlayerRuntimeError | undefined> {
    return this.widget ? this.widget.readiness$() : of(undefined);
  }

  samplePlayback() {
    return this.widget instanceof TemplateWidget
      ? this.widget.samplePlayback()
      : [];
  }

  reportError(input: PlayerRuntimeError): void {
    this.globals?.reportError?.(input);
  }

  createRetryLayer(): Layer | undefined {
    const layer = this.retryFactory?.();
    layer?.setDurationHint(this.duration());
    return layer;
  }

  /** Whether `clone` can create an independent copy of this layer. */
  canClone(): boolean {
    return !!this.retryFactory;
  }

  /**
   * Creates an independent copy of this layer, e.g. so that a playlist with
   * a single item can transition from the item to itself.
   */
  clone(): Layer | undefined {
    return this.createRetryLayer();
  }

  public unload() {
    // Cleanup ResizeObserver
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    if (this.resizeListener) {
      window.removeEventListener('resize', this.resizeListener);
      this.resizeListener = null;
    }

    this.widget?.seek(0);
    return this.widget?.unload();
  }

  public play(timer$: Observable<number>): Observable<string | number> {
    if (!this.widget) {
      throw new Error('Layer: missing widget');
    }

    const end$ = timer$.pipe(
      last(),
      // In case the stream is empty we need to catch and end.
      catchError(() => of(undefined)),
      map(() => 'end')
    );

    const widget = this.widget;
    return new Observable((subscriber) => {
      let completed = false;
      const subscription = widget
        .play(timer$)
        .pipe(takeUntil(end$))
        .subscribe({
          next: (value) => subscriber.next(value),
          error: (error) => subscriber.error(error),
          complete: () => {
            completed = true;
            subscriber.complete();
          },
        });

      return () => {
        subscription.unsubscribe();
        if (!completed) {
          widget.stop();
        }
      };
    });
  }

  public async stop(): Promise<any> {
    return this.widget?.stop();
  }

  public seek(offset: number): Observable<[number, number]> {
    this.offset = offset;
    if (this.widget) {
      return this.widget.seek(offset);
    }
    return of([offset, 0]);
  }

  show(offset: number, retry = false) {
    if (
      this.widgetAspectRatio !== null &&
      !this.resizeObserver &&
      !this.resizeListener
    ) {
      this.setupResizeObserver();
    }

    if (this.widget) {
      const showing =
        retry && this.widget instanceof TemplateWidget
          ? this.widget.show(this.el, offset, true)
          : this.widget.show(this.el, offset);
      return showing.pipe(
        tap(() => this.updateWidgetDimensions()),
        catchError((err) => {
          // TODO: we should show more information about this error. Which widget? and which options?
          // for instance a common failure is a video or image that failed to be downloaded.
          console.error(`Layer: show widget error`, err);
          this.emit('error', err);
          return of('error');
        })
      );
    } else {
      return of('shown');
    }
  }

  async hide(): Promise<void> {
    return;
  }

  setDurationHint(duration: number): void {
    if (!this._duration && this.widget instanceof TemplateWidget) {
      this.widget.setDurationHint(duration - this.slack);
    }
  }

  duration(): number {
    if (this._duration) {
      return this._duration;
    } else if (this.widget) {
      return this.widget.duration() + this.slack;
    } else {
      return this.slack;
    }
  }
}

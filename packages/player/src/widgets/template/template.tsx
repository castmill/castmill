import { Component, JSX, createSignal, onCleanup, onMount } from 'solid-js';
import { ResourceManager } from '@castmill/cache';

import { Item } from './item';
import { TemplateConfig } from './binding';
import { GroupComponent } from './group';
import { TextComponent } from './text';
import { ImageComponent } from './image';
import { VideoComponent } from './video';
import { WebComponent } from './web';
import { PaginatedListComponent, ListComponent } from './paginated-list';
import { ScrollerComponent } from './scroller';
import { ImageCarouselComponent } from './image-carousel';
import { LayoutComponent } from './layout';
import { QRCodeComponent } from './qr-code';
import { Timeline } from './timeline';
import { observeElementResize } from './text-autofit';
import { ComponentAnimation } from './animation';
import {
  PlayerGlobals,
  WidgetShape,
  WidgetSize,
} from '../../interfaces/player-globals.interface';

export type TemplateComponentTypeUnion =
  | TextComponent
  | ImageComponent
  | VideoComponent
  | WebComponent
  | PaginatedListComponent
  | ScrollerComponent
  | GroupComponent
  | LayoutComponent
  | ImageCarouselComponent
  | QRCodeComponent;

export enum TemplateComponentType {
  Template = 'template',
  Layout = 'layout',
  Text = 'text',
  Image = 'image',
  Video = 'video',
  Web = 'web',
  /** @deprecated Use PaginatedList instead */
  List = 'list',
  PaginatedList = 'paginated-list',
  Scroller = 'scroller',
  Group = 'group',
  ImageCarousel = 'image-carousel',
  QRCode = 'qr-code',
}

export class TemplateComponent {
  readonly type: any = TemplateComponentType.Template;
  readonly style: JSX.CSSProperties = {};
  /** The draft node id, kept only when the `designer` global is set. */
  $id?: string;

  constructor(
    public name: string,
    public opts: any, // public config: TemplateConfig, // public component: TemplateComponentTypeUnion
    public animations?: ComponentAnimation[],
    public filter?: Record<string, any>,
    public $styles?: { filter: Record<string, any>; style: JSX.CSSProperties }[]
  ) {}

  resolveDuration(medias: { [index: string]: string }): number {
    return 0;
  }

  /**
   * @param config The widget config. Components such as layouts use it to
   * resolve their bindings before rendering, e.g. to know their duration.
   */
  static fromJSON(
    json: any,
    resourceManager: ResourceManager,
    globals: PlayerGlobals,
    config?: TemplateConfig
  ): TemplateComponent {
    const component = TemplateComponent.build(
      json,
      resourceManager,
      globals,
      config
    );
    // `when` (see visibility.ts) applies to every component type.
    if (json.when !== undefined) {
      (component as any).when = json.when;
    }
    // Draft node ids, only for the designer's preview (see `designer`).
    if (globals.designer && typeof json.$id === 'string') {
      component.$id = json.$id;
    }
    return component;
  }

  private static build(
    json: any,
    resourceManager: ResourceManager,
    globals: PlayerGlobals,
    config?: TemplateConfig
  ): TemplateComponent {
    switch (json.type) {
      case TemplateComponentType.Group:
        return GroupComponent.fromJSON(json, resourceManager, globals, config);
      // Support both 'list' (deprecated) and 'paginated-list'
      case TemplateComponentType.List:
      case TemplateComponentType.PaginatedList:
        return PaginatedListComponent.fromJSON(json, resourceManager, globals);
      case TemplateComponentType.Scroller:
        return ScrollerComponent.fromJSON(json, resourceManager, globals);
      case TemplateComponentType.Layout:
        return LayoutComponent.fromJSON(json, resourceManager, globals, config);
      case TemplateComponentType.Text:
        return TextComponent.fromJSON(json);
      case TemplateComponentType.Image:
        return ImageComponent.fromJSON(json);
      case TemplateComponentType.Video:
        return VideoComponent.fromJSON(json);
      case TemplateComponentType.Web:
        return WebComponent.fromJSON(json);
      case TemplateComponentType.ImageCarousel:
        return ImageCarouselComponent.fromJSON(json);
      case TemplateComponentType.QRCode:
        return QRCodeComponent.fromJSON(json);
      default:
        throw new Error(`Unknown template component type: ${json.type}`);
    }
  }
}

/**
 * Templates are designed in `em` of a base font size that follows the widget's
 * rendered size, like legacy templates: 10px for a 1920×1080 widget, scaled by
 * the smaller of the width and height ratios ("contain"), so a 1080×1920
 * portrait widget gets 5.625px. A design then looks the same in any zone,
 * region or preview.
 */
export const BASE_FONT = { width: 1920, height: 1080, size: 10 };

/** The base font size in px for a widget of `width` × `height` px, or null. */
export const baseFontSize = (width: number, height: number): number | null =>
  width > 0 && height > 0
    ? BASE_FONT.size *
      Math.min(width / BASE_FONT.width, height / BASE_FONT.height)
    : null;

/**
 * The `@shape` global of a `fontScale` template: its width / height ratio r
 * as portrait (r < 0.8), square (< 1.3), landscape (<= 2.4), wide (<= 4) or
 * ultrawide. Undefined until the widget has a size.
 */
export const widgetShape = (
  width: number,
  height: number
): WidgetShape | undefined => {
  if (!(width > 0 && height > 0)) return undefined;
  const ratio = width / height;
  if (ratio < 0.8) return 'portrait';
  if (ratio < 1.3) return 'square';
  if (ratio <= 2.4) return 'landscape';
  return ratio <= 4 ? 'wide' : 'ultrawide';
};

/**
 * The `@size` global: compact when the base font is under 4px (smaller than
 * about 768×432 at 16:9), so templates can drop detail on small zones.
 */
export const widgetSize = (fontSize: number | null): WidgetSize | undefined =>
  fontSize === null ? undefined : fontSize < 4 ? 'compact' : 'regular';

/** The reference screen of `previewScreenScale`: a 1080p display. */
export const PREVIEW_SCREEN = { width: 1920, height: 1080 };

/**
 * A `PlayerGlobals.screenScale` for a preview in `element`: the preview stands
 * for a screen whose short side is the short side of `screen` (by default
 * 1080 px: 1920×1080 landscape, 1080×1920 portrait, 1080×1080 square,
 * 5760×1080 for a 16:3 bar), so a small preview keeps the design that screen
 * would show. Pass the real screen size when it is known to make it exact.
 * Returns 1 while the element has no size.
 */
export const previewScreenScale =
  (
    element: () => HTMLElement | null | undefined,
    screen: { width: number; height: number } = PREVIEW_SCREEN
  ) =>
  (): number => {
    const el = element();
    const short = el ? Math.min(el.clientWidth, el.clientHeight) : 0;
    return short > 0 ? Math.min(screen.width, screen.height) / short : 1;
  };

const screenScaleOf = (globals: PlayerGlobals): number => {
  const scale = globals.screenScale?.();
  return typeof scale === 'number' && isFinite(scale) && scale > 0 ? scale : 1;
};

export const Template: Component<{
  name: string;
  root: TemplateComponentTypeUnion;
  fontScale: boolean;

  style?: JSX.CSSProperties;
  timeline: Timeline;
  resourceManager: ResourceManager;

  config: TemplateConfig;
  globals: PlayerGlobals;

  onReady: () => void;
}> = (props) => {
  let rootRef: HTMLDivElement | undefined;
  let stopObserving: (() => void) | undefined;
  let appliedSize: number | null = null;
  // `@shape` and `@size`; they stay undefined without `fontScale`.
  const [shape, setShape] = createSignal<WidgetShape | undefined>();
  const [size, setSize] = createSignal<WidgetSize | undefined>();
  // Accessors survive copies of the globals (e.g. per page) and stay reactive
  // where bindings are evaluated (`$styles` memos, `when`). They also replace
  // any accessors inherited from an enclosing template.
  const globals: PlayerGlobals = Object.assign({}, props.globals, {
    shapeAccessor: shape,
    sizeAccessor: size,
  });

  // Writes only on changes: the style write is itself observed without
  // ResizeObserver, so this must settle.
  const applyBaseFont = () => {
    const el = rootRef;
    if (!el) return;
    const size = baseFontSize(el.clientWidth, el.clientHeight);
    if (size === null) return;
    // Before the early return: the shape can change at the same base font
    // (1920×1080 -> 3840×1080).
    setShape(widgetShape(el.clientWidth, el.clientHeight));
    // A preview reports the size of the screen it stands for.
    setSize(widgetSize(size * screenScaleOf(props.globals)));
    if (size === appliedSize) return;
    appliedSize = size;
    el.style.fontSize = size + 'px';
    const resizeEvent = document.createEvent('Event');
    resizeEvent.initEvent('resize', false, false);
    window.dispatchEvent(resizeEvent);
  };

  // The player attaches layers (hidden but laid out) before showing them, so
  // the size is usually known at mount; later sizes come from the observer.
  onMount(() => {
    if (!props.fontScale) return;
    // The font update dispatches resize, which can letterbox the layer.
    // Observe first so legacy browsers do not miss that initial size change.
    if (rootRef) stopObserving = observeElementResize(rootRef, applyBaseFont);
    applyBaseFont();
  });

  onCleanup(() => {
    stopObserving?.();
  });

  return (
    <div
      ref={(el) => (rootRef = el)}
      data-component="template"
      data-name={props.name}
      style={{
        // Host UI alignment must not leak into widget content. `initial` also
        // keeps the default direction-aware on legacy Chromium (LTR/RTL).
        'text-align': 'initial',
        ...(props.style || { width: '100%', height: '100%' }),
      }}
    >
      <Item
        config={props.config}
        context={null}
        component={props.root}
        timeline={props.timeline}
        resourceManager={props.resourceManager}
        onReady={props.onReady}
        globals={globals}
      />
    </div>
  );
};

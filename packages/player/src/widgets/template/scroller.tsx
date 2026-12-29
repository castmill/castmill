import {
  Component,
  createEffect,
  createMemo,
  createSignal,
  For,
  JSX,
  onCleanup,
  onMount,
  untrack,
} from 'solid-js';
import { Item } from './item';
import { resolveArrayOption, resolveOption, TemplateConfig } from './binding';
import {
  TemplateComponent,
  TemplateComponentType,
  TemplateComponentTypeUnion,
} from './template';
import { ResourceManager } from '@castmill/cache';
import { Timeline, TimelineItem } from './timeline';
import { ComponentAnimation } from './animation';
import { BaseComponentProps } from './interfaces/base-component-props';
import { PlayerGlobals } from '../../interfaces/player-globals.interface';
import { observeFontMetricsChanged } from './font-events';

export type ScrollDirection = 'left' | 'right' | 'up' | 'down';

export interface ScrollerComponentOptions {
  /**
   * The array of items to display. Each item will be passed as context
   * to the component template.
   */
  items: any[];

  /**
   * Direction of the scroll animation.
   * - 'left': Items scroll from right to left (default, like a stock ticker)
   * - 'right': Items scroll from left to right
   * - 'up': Items scroll from bottom to top
   * - 'down': Items scroll from top to bottom
   */
  direction?: ScrollDirection;

  /**
   * Scroll speed in pixels per second.
   * Higher values = faster scrolling.
   * Default: 100
   */
  speed?: number;

  /**
   * Scroll speed in em (of the scroller's font size) per second, so the
   * speed follows the widget's size. Overrides `speed`; players without it
   * use `speed`.
   */
  emSpeed?: number;

  /**
   * Gap between items, any CSS length. A percentage is relative to the
   * container's content size in the scroll axis (width for left/right, height
   * for up/down, zero for an auto height), as with CSS column-gap/row-gap.
   * Default: '2em'
   */
  gap?: string;

  /**
   * Initial delay in seconds before scrolling starts.
   * Default: 0
   */
  delay?: number;
}

/**
 * ScrollerComponent displays items in a continuously scrolling container.
 * Ideal for news tickers, stock tickers, announcements, and any content
 * that needs to scroll continuously.
 *
 * Each item is rendered using the provided component template, with the
 * item data available as context (accessible via $.fieldName bindings).
 *
 * Uses duplicated content and requestAnimationFrame for seamless infinite scrolling.
 *
 * @example
 * ```json
 * {
 *   "type": "scroller",
 *   "opts": {
 *     "items": { "key": "data.stocks" },
 *     "direction": "left",
 *     "speed": 100,
 *     "gap": "3em"
 *   },
 *   "style": {
 *     "height": "4em",
 *     "background": "#1a1a2e"
 *   },
 *   "component": {
 *     "type": "group",
 *     "style": { "display": "flex", "alignItems": "center" },
 *     "components": [
 *       { "type": "text", "opts": { "text": { "key": "$.symbol" } }, "style": { "fontWeight": "bold", "marginRight": "0.5em" } },
 *       { "type": "text", "opts": { "text": { "key": "$.price" } }, "style": { "marginRight": "0.5em" } },
 *       { "type": "text", "opts": { "text": { "key": "$.changeFormatted" } }, "style": { "color": { "key": "$.changeColor" } } }
 *     ]
 *   }
 * }
 * ```
 */
export class ScrollerComponent implements TemplateComponent {
  readonly type = TemplateComponentType.Scroller;

  constructor(
    public name: string,
    public config: TemplateConfig,
    public opts: ScrollerComponentOptions,
    public style: JSX.CSSProperties,
    public component: TemplateComponentTypeUnion,
    public animations?: ComponentAnimation[],
    public filter?: Record<string, any>
  ) {}

  resolveDuration(medias: { [index: string]: string }): number {
    // Scroller runs indefinitely, return 0 to indicate it doesn't have a fixed duration
    return 0;
  }

  static fromJSON(
    json: any,
    resourceManager: ResourceManager,
    globals: PlayerGlobals
  ): ScrollerComponent {
    return new ScrollerComponent(
      json.name,
      json.config,
      json.opts,
      json.style,
      TemplateComponent.fromJSON(json.component, resourceManager, globals),
      json.animations,
      json.filter
    );
  }

  static resolveOptions(
    opts: any,
    config: TemplateConfig,
    context: any,
    globals: PlayerGlobals
  ): ScrollerComponentOptions {
    return {
      items: resolveArrayOption(opts.items, config, context, globals),
      direction:
        resolveOption(opts.direction, config, context, globals) || 'left',
      speed: resolveOption(opts.speed, config, context, globals) ?? 100,
      emSpeed: resolveOption(opts.emSpeed, config, context, globals),
      gap: resolveOption(opts.gap, config, context, globals) || '2em',
      delay: resolveOption(opts.delay, config, context, globals) || 0,
    };
  }
}

/**
 * Simple scroll animation controller using requestAnimationFrame.
 * Provides play/pause/seek functionality without external dependencies.
 */
export class ScrollAnimation {
  private position = 0;
  private lastTime: number | null = null;
  private animationId: number | null = null;
  private _paused = true;
  private initialized = false; // Track if animation is fully initialized

  constructor(
    private element: HTMLElement,
    private config: {
      speed: number; // pixels per second
      scrollDistance: number; // distance to scroll before resetting (one set of items)
      isHorizontal: boolean;
      isReverse: boolean;
    }
  ) {
    // Set initial transform to position 0
    this.updateTransform();
  }

  /**
   * Mark the animation as initialized. After this, seeks will work normally.
   * This should be called after the timeline item is added.
   */
  markInitialized(): void {
    this.initialized = true;
  }

  resize(scrollDistance: number): void {
    if (scrollDistance <= 0 || !isFinite(scrollDistance)) return;
    this.config.scrollDistance = scrollDistance;
    this.position = this.wrap(this.position);
    this.updateTransform();
  }

  updateOptions(
    speed: number,
    isHorizontal: boolean,
    isReverse: boolean
  ): void {
    this.config.speed = speed;
    this.config.isHorizontal = isHorizontal;
    this.config.isReverse = isReverse;
    this.updateTransform();
  }

  play(): void {
    if (!this._paused) return;
    this._paused = false;
    this.lastTime = null;
    this.tick();
  }

  pause(): void {
    this._paused = true;
    if (this.animationId !== null) {
      cancelAnimationFrame(this.animationId);
      this.animationId = null;
    }
  }

  seek(timeMs: number): void {
    // Ignore seeks before initialization is complete
    // This prevents the initial seek from the parent timeline setting a non-zero position
    // but allows seeks after the widget is fully mounted
    if (!this.initialized && timeMs > 0) {
      return;
    }
    // Calculate position based on time
    this.position = this.wrap((timeMs / 1000) * this.config.speed);
    this.updateTransform();
  }

  get paused(): boolean {
    return this._paused;
  }

  get duration(): number {
    // Duration in seconds for one complete loop
    return this.config.scrollDistance / this.config.speed;
  }

  destroy(): void {
    this.pause();
  }

  private tick = (): void => {
    if (this._paused) return;

    const now = performance.now();
    if (this.lastTime !== null) {
      const deltaMs = now - this.lastTime;
      const deltaPx = (deltaMs / 1000) * this.config.speed;

      // Reset when we've scrolled one full set (seamless loop)
      this.position = this.wrap(this.position + deltaPx);

      this.updateTransform();
    }

    this.lastTime = now;
    this.animationId = requestAnimationFrame(this.tick);
  };

  /**
   * Wraps a position into one loop. Content measured before it has a size
   * (e.g. empty labels with a zero gap) gives a zero distance, so `x % 0`
   * would be NaN and stick through later resizes; stay at 0 instead.
   */
  private wrap(position: number): number {
    const distance = this.config.scrollDistance;
    const wrapped = distance > 0 ? position % distance : 0;
    return isFinite(wrapped) ? wrapped : 0;
  }

  private updateTransform(): void {
    const offset = this.config.isReverse ? this.position : -this.position;

    if (this.config.isHorizontal) {
      this.element.style.transform = `translateX(${offset}px)`;
    } else {
      this.element.style.transform = `translateY(${offset}px)`;
    }
  }
}

interface ScrollerProps extends BaseComponentProps {
  config: TemplateConfig;
  opts: ScrollerComponentOptions;
  component: TemplateComponentTypeUnion;
  resourceManager: ResourceManager;
  globals: PlayerGlobals;
}

/**
 * Scroller renders items in a continuously scrolling container.
 * Uses duplicated content and requestAnimationFrame for seamless infinite scrolling.
 */
export const Scroller: Component<ScrollerProps> = (props) => {
  let containerRef: HTMLDivElement | undefined;
  let contentRef: HTMLDivElement | undefined;
  let scrollAnimation: ScrollAnimation | null = null;
  let disposed = false;
  let timelineItem: TimelineItem | undefined;
  let optionsFrame: number | undefined;
  let stopObservingFonts: (() => void) | undefined;

  // Track ready state for all items (original + duplicates)
  let readyEntries = new Set<object>();
  let initializedGeneration = -1;
  const resolvedItems = createMemo(() => props.opts.items || [], undefined, {
    equals: (previous, next) =>
      previous.length === next.length &&
      previous.every((item, index) => item === next[index]),
  });
  const initialItems = resolvedItems();
  let previousItems = initialItems;
  let totalItems = initialItems.length * 2;
  let generation = 0;
  const [itemsRevision, setItemsRevision] = createSignal(0);
  const duplicatedItems = createMemo(() => {
    const revision = itemsRevision();
    return [...resolvedItems(), ...resolvedItems()].map((item) => ({
      item,
      revision,
    }));
  });

  const onItemReady = (entry: object, itemGeneration: number) => {
    if (itemGeneration !== generation) return;
    if (readyEntries.has(entry)) {
      resizeScroll();
      return;
    }
    readyEntries.add(entry);
    if (
      readyEntries.size >= totalItems &&
      initializedGeneration !== itemGeneration
    ) {
      initializedGeneration = itemGeneration;
      // Wait for fonts to be loaded, then defer to next frames for layout
      const waitForFontsAndInit = async () => {
        // Wait for all fonts to be loaded
        if (document.fonts && document.fonts.ready) {
          await document.fonts.ready;
        }
        // Add a small delay to ensure layout is fully settled
        // This helps with text content that may need extra time to calculate widths
        await new Promise((resolve) => setTimeout(resolve, 50));
        // Then defer to animation frame for final measurement
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            if (itemGeneration === generation) {
              initializeScroll();
            }
          });
        });
      };
      waitForFontsAndInit();
    }
  };

  const measureScrollDistance = () => {
    if (!contentRef) return 0;
    const isHorizontal =
      props.opts.direction === 'left' || props.opts.direction === 'right';
    // One loop is the distance from the first item to its duplicate: n items
    // and the n gaps after them. Layout offsets ignore transforms (the scroll
    // itself and device rotation) and do not depend on the content box, which
    // fills the container rather than wrapping the items.
    const items = contentRef.children;
    const first = items[0] as HTMLElement | undefined;
    const duplicate = items[items.length / 2] as HTMLElement | undefined;
    if (!first || !duplicate) return 0;
    return isHorizontal
      ? Math.abs(duplicate.offsetLeft - first.offsetLeft)
      : Math.abs(duplicate.offsetTop - first.offsetTop);
  };

  const pixelsPerSecond = () => {
    const emSpeed = props.opts.emSpeed;
    if (typeof emSpeed === 'number' && emSpeed > 0 && containerRef) {
      const fontSize = parseFloat(getComputedStyle(containerRef).fontSize);
      if (fontSize > 0) return emSpeed * fontSize;
    }
    return props.opts.speed || 100;
  };

  const initializeScroll = () => {
    if (disposed) return;
    if (!containerRef || !contentRef) {
      props.onReady();
      return;
    }
    const isHorizontal =
      props.opts.direction === 'left' || props.opts.direction === 'right';
    const isReverse =
      props.opts.direction === 'right' || props.opts.direction === 'down';
    measureAxis();
    const oneSetSize = measureScrollDistance();

    const speed = pixelsPerSecond();

    // Create scroll animation
    scrollAnimation = new ScrollAnimation(contentRef, {
      speed,
      scrollDistance: oneSetSize,
      isHorizontal,
      isReverse,
    });

    // Loop duration = time to scroll one complete set of items
    // This is when the animation resets (seamlessly due to duplication)
    const loopDuration = oneSetSize / speed;

    // Create a timeline-compatible child object
    // Note: duration() must return milliseconds for non-GSAP children
    const scrollChild = {
      play: () => scrollAnimation?.play(),
      pause: () => scrollAnimation?.pause(),
      paused: () => scrollAnimation?.paused ?? true,
      seek: (timeMs: number) => scrollAnimation?.seek(timeMs),
      duration: () => (scrollAnimation?.duration ?? 0) * 1000, // Convert to ms
    };

    // Add to parent timeline with repeat: true
    // Start at 0 - the scroller should begin immediately when the timeline starts
    timelineItem = {
      start: 0,
      repeat: true,
      duration: loopDuration * 1000, // Convert to ms
      child: scrollChild,
    };

    props.timeline.add(timelineItem);

    // Mark as initialized - seeks will now work normally
    setTimeout(() => {
      scrollAnimation?.markInitialized();
    }, 0);

    props.onReady();
  };

  const resizeScroll = () => {
    measureAxis();
    if (!scrollAnimation || !timelineItem) return;
    const distance = measureScrollDistance();
    if (distance <= 0) return;
    if (props.opts.emSpeed) {
      // The font size follows the widget's size, and so does an em speed.
      const direction = props.opts.direction || 'left';
      scrollAnimation.updateOptions(
        pixelsPerSecond(),
        direction === 'left' || direction === 'right',
        direction === 'right' || direction === 'down'
      );
    }
    scrollAnimation.resize(distance);
    timelineItem.duration = scrollAnimation.duration * 1000;
  };

  const onResize = () => resizeScroll();
  // The loop distance is the items' extent plus the gaps, so watch the items
  // themselves (the content box fills the container and does not grow with
  // them), the content box (a percentage gap follows its size while
  // fixed-size items do not) and the container (a vertical percentage gap
  // follows its height). Without ResizeObserver (legacy players) window
  // resizes and item layout updates still remeasure.
  const resizeObserver =
    typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(onResize)
      : undefined;
  const observe = (el: HTMLElement) => {
    if (!resizeObserver) return;
    resizeObserver.observe(el);
    onCleanup(() => resizeObserver.unobserve(el));
  };

  onMount(() => {
    window.addEventListener('resize', onResize);
    stopObservingFonts = observeFontMetricsChanged(onResize);
  });

  onCleanup(() => {
    disposed = true;
    resizeObserver?.disconnect();
    generation++;
    window.removeEventListener('resize', onResize);
    stopObservingFonts?.();
    if (optionsFrame !== undefined) {
      cancelAnimationFrame(optionsFrame);
    }
    if (timelineItem) props.timeline.remove(timelineItem);
    scrollAnimation?.destroy();
  });

  let firstItemsEffect = true;
  createEffect(() => {
    const items = resolvedItems();
    if (items === previousItems) {
      if (firstItemsEffect && items.length === 0) props.onReady();
      firstItemsEffect = false;
      return;
    }

    firstItemsEffect = false;
    previousItems = items;
    generation++;
    readyEntries = new Set();
    initializedGeneration = -1;
    totalItems = items.length * 2;
    if (timelineItem) props.timeline.remove(timelineItem);
    timelineItem = undefined;
    scrollAnimation?.destroy();
    scrollAnimation = null;
    setItemsRevision(generation);
    if (totalItems === 0) props.onReady();
  });

  const isHorizontal = createMemo(
    () => props.opts.direction === 'left' || props.opts.direction === 'right'
  );

  // A percentage margin resolves against the containing block's width on
  // both axes, so a vertical percentage gap is converted to px from the
  // container's content height, as CSS resolves row-gap (layout size, so
  // device rotation does not change it).
  const gapOption = () => String(props.opts.gap || '2em');
  const percentGap = () => !isHorizontal() && /%\s*$/.test(gapOption());
  const [verticalGap, setVerticalGap] = createSignal(0);
  const measureAxis = () => {
    const container = containerRef;
    const content = contentRef;
    if (!container || !content || !untrack(percentGap)) return;
    const style = window.getComputedStyle(container);
    const height = () =>
      container.clientHeight -
      (parseFloat(style.paddingTop) || 0) -
      (parseFloat(style.paddingBottom) || 0);
    const applyGap = (px: number) => {
      setVerticalGap(px);
      // Also written directly: inside a Solid batch (e.g. an effect calling
      // onLayoutUpdate) the signal reaches the DOM only after the batch, but
      // the height check below and the loop distance need it now.
      Array.from(content.children).forEach((item) => {
        (item as HTMLElement).style.marginBottom = `${px}px`;
      });
    };
    const before = height();
    applyGap((parseFloat(untrack(gapOption)) * before) / 100 || 0);
    // An auto height grows with the gaps, so a percentage of it never
    // settles: treat it as indefinite (zero), as CSS does for flex gaps. A
    // height capped by max-height settles, so it keeps its gap (CSS would
    // still call it indefinite).
    if (height() !== before) applyGap(0);
  };
  const gap = createMemo(() =>
    percentGap() ? `${verticalGap()}px` : gapOption()
  );

  // Flexbox `gap` is ignored by legacy players (Chrome 38), so the gap is a
  // margin after every item in the scroll axis. Physical sides keep it
  // uniform in RTL too: only the extra gap moves to the other end.
  const itemStyle = createMemo<JSX.CSSProperties>(() => ({
    'flex-shrink': 0,
    display: isHorizontal() ? 'inline-flex' : 'flex',
    [isHorizontal() ? 'margin-right' : 'margin-bottom']: gap(),
  }));

  // Container style with overflow hidden
  const containerStyle = createMemo<JSX.CSSProperties>(() => ({
    ...props.style,
    overflow: 'hidden',
    position: 'relative',
  }));

  // Content wrapper style - flex container for items
  const contentStyle = createMemo<JSX.CSSProperties>(() => ({
    display: 'flex',
    'flex-direction': isHorizontal() ? 'row' : 'column',
    'will-change': 'transform',
    'flex-wrap': 'nowrap',
    'white-space': isHorizontal() ? 'nowrap' : undefined,
    // Set initial transform to prevent clipping before animation initializes
    transform: isHorizontal() ? 'translateX(0px)' : 'translateY(0px)',
  }));

  createEffect(() => {
    const direction = props.opts.direction || 'left';
    void props.opts.speed;
    void props.opts.emSpeed;
    const speed = pixelsPerSecond();
    const horizontal = direction === 'left' || direction === 'right';
    const reverse = direction === 'right' || direction === 'down';
    // Track the gap: changing it resizes the items' spacing.
    void props.opts.gap;

    if (scrollAnimation) {
      scrollAnimation.updateOptions(speed, horizontal, reverse);
      if (optionsFrame !== undefined) {
        cancelAnimationFrame(optionsFrame);
      }
      optionsFrame = requestAnimationFrame(() => {
        optionsFrame = undefined;
        resizeScroll();
      });
    }
  });

  return (
    <div
      ref={(el) => {
        containerRef = el;
        observe(el);
      }}
      data-component="scroller"
      data-name={props.name}
      style={containerStyle()}
    >
      <div
        ref={(el) => {
          contentRef = el;
          observe(el);
        }}
        style={contentStyle()}
      >
        <For each={duplicatedItems()}>
          {(entry) => (
            <div ref={observe} style={itemStyle()}>
              <Item
                config={props.config}
                context={entry.item}
                component={props.component}
                timeline={props.timeline}
                resourceManager={props.resourceManager}
                onReady={() => onItemReady(entry, entry.revision)}
                onLayoutUpdate={() => {
                  resizeScroll();
                  props.onLayoutUpdate?.();
                }}
                globals={props.globals}
              />
            </div>
          )}
        </For>
      </div>
    </div>
  );
};

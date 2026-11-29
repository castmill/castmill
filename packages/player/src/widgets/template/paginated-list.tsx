import gsap from 'gsap';
import { getLogicalSize } from '../../utils/logical-size';
import {
  Component,
  createEffect,
  createMemo,
  createSignal,
  For,
  JSX,
  onCleanup,
  onMount,
  Show,
  untrack,
} from 'solid-js';
import { Item } from './item';
import { resolveOption, TemplateConfig } from './binding';
import {
  TemplateComponent,
  TemplateComponentType,
  TemplateComponentTypeUnion,
} from './template';
import { ResourceManager } from '@castmill/cache';
import { Timeline, TimelineItem } from './timeline';
import type { MotionSchedule } from './motion';
import { ComponentAnimation } from './animation';
import { BaseComponentProps } from './interfaces/base-component-props';
import { PlayerGlobals } from '../../interfaces/player-globals.interface';
import { ActivePages } from './active-pages';

export interface PaginatedListComponentOptions {
  /**
   * Duration in seconds to display each page before transitioning to the next.
   * With `activeOnly`, "auto" makes each page last as long as its content
   * timeline, e.g. the photos of an image carousel.
   */
  pageDuration: number | 'auto';

  /**
   * Maximum number of items to display per page.
   * If not specified, items will be auto-fitted based on container height.
   */
  pageSize?: number;

  /**
   * The array of items to display. Each item will be passed as context
   * to the component template.
   */
  items: any[];

  /** Mount only the current page; required for lists containing videos. */
  activeOnly?: boolean;

  /**
   * With `activeOnly`: a new play continues where the previous play of the
   * same list (same name and widget options) stopped.
   */
  resume?: boolean;

  /** With `activeOnly`: how pages change. Defaults to "none" (a cut). */
  transition?: 'none' | 'slide-left';

  /** Transition duration in seconds. Defaults to 1. */
  transitionDuration?: number;
}

/**
 * PaginatedListComponent displays a list of items in pages, with smooth
 * fade transitions between pages. Ideal for menus, schedules, catalogs,
 * and any content that needs to cycle through groups of items.
 *
 * Each item is rendered using the provided component template, with the
 * item data available as context (accessible via $.fieldName bindings).
 *
 * @example
 * ```json
 * {
 *   "type": "paginated-list",
 *   "opts": {
 *     "items": { "key": "data.menuItems" },
 *     "pageDuration": 5,
 *     "pageSize": 4
 *   },
 *   "component": {
 *     "type": "group",
 *     "components": [
 *       { "type": "text", "opts": { "text": { "key": "$.name" } } },
 *       { "type": "text", "opts": { "text": { "key": "$.price" } } }
 *     ]
 *   }
 * }
 * ```
 */
export class PaginatedListComponent implements TemplateComponent {
  readonly type = TemplateComponentType.PaginatedList;

  constructor(
    public name: string,
    public config: TemplateConfig,
    public opts: PaginatedListComponentOptions,
    public style: JSX.CSSProperties,
    public component: TemplateComponentTypeUnion,
    public animations?: ComponentAnimation[],
    public filter?: Record<string, any>
  ) {}

  resolveDuration(medias: { [index: string]: string }): number {
    // If opts contain bindings (objects with 'key' property), return 0 to indicate dynamic duration
    // The actual duration will be calculated at runtime once data is resolved
    const items = this.opts.items;
    const pageDuration = this.opts.pageDuration;

    // Check if items or pageDuration are unresolved bindings
    if (
      !Array.isArray(items) ||
      typeof pageDuration !== 'number' ||
      items.length === 0
    ) {
      return 0; // Dynamic duration - will be calculated at runtime
    }

    const pageSize = this.opts.pageSize || items.length;
    return (pageDuration * items.length) / pageSize;
  }

  static fromJSON(
    json: any,
    resourceManager: ResourceManager,
    globals: PlayerGlobals
  ): PaginatedListComponent {
    return new PaginatedListComponent(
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
  ): PaginatedListComponentOptions {
    const resolvedItems =
      resolveOption(opts.items, config, context, globals) || [];

    return {
      pageDuration: resolveOption(opts.pageDuration, config, context, globals),
      pageSize: resolveOption(opts.pageSize, config, context, globals),
      items: resolvedItems,
      activeOnly: resolveOption(opts.activeOnly, config, context, globals),
      resume: resolveOption(opts.resume, config, context, globals),
      transition: resolveOption(opts.transition, config, context, globals),
      transitionDuration: resolveOption(
        opts.transitionDuration,
        config,
        context,
        globals
      ),
    };
  }
}

interface PaginatedListProps extends BaseComponentProps {
  config: TemplateConfig;
  opts: PaginatedListComponentOptions;
  component: TemplateComponentTypeUnion;
  resourceManager: ResourceManager;
  globals: PlayerGlobals;
}

/**
 * PaginatedList renders items in pages with fade transitions.
 * Automatically calculates how many items fit per page based on container size.
 */
export const PaginatedList: Component<PaginatedListProps> = (props) => {
  return (
    <Show when={props.opts.activeOnly} fallback={<AllPages {...props} />}>
      <ActivePages {...props} />
    </Show>
  );
};

// "auto" is only supported with activeOnly; the animated list uses the default.
const pageSeconds = (opts: PaginatedListComponentOptions) =>
  opts.pageDuration === 'auto' ? 10 : opts.pageDuration;

const AllPages: Component<PaginatedListProps> = (props) => {
  const [pages, setPages] = createSignal<any[][]>([]);
  const [pageStyle, setPageStyle] = createSignal('');

  let containerRef: HTMLDivElement | undefined;
  let gsapTimeline: GSAPTimeline = gsap.timeline({ repeat: -1, paused: true });
  let timelineItem: TimelineItem | null = null;
  let readyCount = 0;
  let expectedPages = 0;
  let pageGeneration = 0;
  let disposed = false;
  let measuredWidth = 0;
  let measuredHeight = 0;
  let resizeListener: (() => void) | undefined;
  const resolvedItems = createMemo(() => props.opts.items || []);

  const resetTimeline = () => {
    if (timelineItem) {
      props.timeline.remove(timelineItem);
      timelineItem = null;
    }
    gsapTimeline.kill();
    gsapTimeline = gsap.timeline({ repeat: -1, paused: true });
  };

  const buildPages = (itemsPerPage: number): any[][] => {
    const items = resolvedItems();
    if (!items.length) {
      return [];
    }

    const perPage = Math.max(1, Math.floor(itemsPerPage || 1));
    const pagesArray: any[][] = [];
    for (let i = 0; i < items.length; i += perPage) {
      pagesArray.push(items.slice(i, i + perPage));
    }
    return pagesArray;
  };

  const applyPages = (
    pagesArray: any[][],
    containerWidth?: number,
    containerHeight?: number
  ) => {
    // Pages need both width and height for absolute positioning
    if (
      typeof containerWidth === 'number' &&
      typeof containerHeight === 'number'
    ) {
      setPageStyle(
        `position: absolute; width: ${containerWidth}px; height: ${containerHeight}px;`
      );
    } else {
      setPageStyle('position: absolute; width: 100%; height: 100%;');
    }

    const currentPages = pages();
    if (
      currentPages.length > 0 &&
      currentPages.length === pagesArray.length &&
      currentPages.every(
        (page, index) =>
          page.length === pagesArray[index].length &&
          page.every((item, itemIndex) => item === pagesArray[index][itemIndex])
      )
    ) {
      return;
    }
    expectedPages = pagesArray.length;
    pageGeneration++;
    readyCount = 0;
    resetTimeline();
    setPages(pagesArray);

    if (expectedPages === 0) {
      props.onReady();
    }
  };

  const finalizeTimeline = () => {
    const currentPages = pages();
    if (!currentPages.length) {
      return;
    }

    const durationSeconds =
      currentPages.length === 1
        ? pageSeconds(props.opts)
        : gsapTimeline.duration();
    const totalDurationMs = durationSeconds * 1000;

    const repeatTimeline = currentPages.length > 1 && !!gsapTimeline.repeat();

    timelineItem = {
      start: 0,
      duration: totalDurationMs,
      repeat: repeatTimeline,
      child: gsapTimeline,
    };

    props.timeline.add(timelineItem);
    props.onReady();
  };

  const onPageReady = (generation: number) => {
    if (generation !== pageGeneration) return;
    if (!expectedPages) {
      return;
    }
    readyCount++;
    if (readyCount === expectedPages) {
      finalizeTimeline();
    }
  };

  onCleanup(() => {
    disposed = true;
    if (resizeListener) {
      window.removeEventListener('resize', resizeListener);
    }
    if (timelineItem) {
      props.timeline.remove(timelineItem);
    }
    gsapTimeline.kill();
  });

  const setupPages = (
    itemsPerPage: number,
    containerWidth?: number,
    containerHeight?: number
  ) => {
    if (itemsPerPage <= 0) {
      applyPages([]);
      return;
    }
    const pagesArray = buildPages(itemsPerPage);
    applyPages(pagesArray, containerWidth, containerHeight);
  };

  onMount(() => {
    resizeListener = () => measureAndSetupPages();
    window.addEventListener('resize', resizeListener);
    // Defer measurement to ensure layout is computed
    // This is critical for proper autofit text sizing
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        measureAndSetupPages();
      });
    });
  });

  const measureAndSetupPages = (force = false) => {
    if (disposed) return;
    if (!containerRef) {
      const itemsPerPage = props.opts.pageSize || resolvedItems().length || 1;
      setupPages(itemsPerPage);
      return;
    }

    const containerRect = getLogicalSize(containerRef);
    if (containerRect.width === 0 || containerRect.height === 0) {
      // Container still not sized, try again on next frame
      requestAnimationFrame(() => measureAndSetupPages());
      return;
    }
    if (
      containerRect.width === measuredWidth &&
      containerRect.height === measuredHeight &&
      !force
    )
      return;
    measuredWidth = containerRect.width;
    measuredHeight = containerRect.height;

    let itemsPerPage: number;
    if (props.opts.pageSize) {
      itemsPerPage = props.opts.pageSize;
    } else {
      itemsPerPage = Math.min(
        Math.max(calcNumItemsPerPage(containerRef, resolvedItems().length), 1),
        Math.max(resolvedItems().length, 1)
      );
    }

    if (itemsPerPage > 0) {
      setupPages(itemsPerPage, containerRect.width, containerRect.height);
    }
  };

  let previousItems = resolvedItems();
  createEffect(() => {
    const items = resolvedItems();
    if (items === previousItems) return;
    previousItems = items;
    untrack(() => measureAndSetupPages(true));
  });

  return (
    <div
      data-component="paginated-list"
      data-name={props.name}
      style={props.style}
    >
      <div
        ref={containerRef}
        style={{ width: '100%', height: '100%', position: 'relative' }}
      >
        <For each={pages()}>
          {(page, i) => {
            const generation = pageGeneration;
            return (
              <Page
                config={props.config}
                items={page}
                component={props.component}
                style={pageStyle()}
                timeline={props.timeline}
                gsapTimeline={gsapTimeline}
                pageIndex={i()}
                totalPages={pages().length}
                duration={pageSeconds(props.opts)}
                motionSchedule={pageMotionSchedule(
                  pages(),
                  i(),
                  pageSeconds(props.opts)
                )}
                skipAnimation={pages().length === 1}
                resourceManager={props.resourceManager}
                globals={props.globals}
                onReady={() => onPageReady(generation)}
                onLayoutUpdate={props.onLayoutUpdate}
              />
            );
          }}
        </For>
      </div>
    </div>
  );
};

/**
 * Internal Page component - renders a single page of items
 */
const Page: Component<{
  config: TemplateConfig;
  items: any[];
  component: TemplateComponentTypeUnion;
  style: string;
  gsapTimeline: gsap.core.Timeline;
  timeline: Timeline;
  pageIndex: number;
  totalPages: number;
  duration: number;
  motionSchedule: MotionSchedule;
  skipAnimation: boolean;
  resourceManager: ResourceManager;
  globals: PlayerGlobals;
  onReady: () => void;
  onLayoutUpdate?: () => void;
}> = (props) => {
  let pageRef: HTMLDivElement | undefined;

  const readyItems = new Set<number>();
  const onItemReady = (index: number) => {
    if (readyItems.has(index)) {
      props.onLayoutUpdate?.();
      return;
    }
    readyItems.add(index);
    if (readyItems.size === props.items.length) {
      props.onReady();
    }
  };

  onMount(() => {
    if (!pageRef) {
      return;
    }

    // Set initial opacity: first page visible, others hidden
    if (props.pageIndex === 0) {
      gsap.set(pageRef.children, { autoAlpha: 1 });
    } else {
      gsap.set(pageRef.children, { autoAlpha: 0 });
    }

    if (!props.skipAnimation) {
      // For the first page, we don't need to fade in - it starts visible
      // Just add the hold and fade out
      if (props.pageIndex === 0) {
        // Hold for duration then fade out
        props.gsapTimeline.to(
          pageRef.children,
          {
            autoAlpha: 0,
            stagger: 0.1,
            duration: 1,
          },
          `+=${props.duration}`
        );
      } else {
        // For subsequent pages, fade in, hold, then fade out
        props.gsapTimeline.to(
          pageRef.children,
          {
            autoAlpha: 1,
            stagger: 0.1,
            duration: 1,
          },
          `>` // Start after previous animation
        );
        // Hold for duration then fade out
        props.gsapTimeline.to(
          pageRef.children,
          {
            autoAlpha: 0,
            stagger: 0.1,
            duration: 1,
          },
          `>+=${props.duration}`
        );
      }
    }
  });

  return (
    <div ref={pageRef} style={props.style}>
      <For each={props.items}>
        {(item, i) => (
          <Item
            config={props.config}
            context={item}
            component={props.component}
            timeline={props.timeline}
            motionSchedule={props.motionSchedule}
            resourceManager={props.resourceManager}
            onReady={() => onItemReady(i())}
            onLayoutUpdate={props.onLayoutUpdate}
            globals={props.globals}
          />
        )}
      </For>
    </div>
  );
};

function pageMotionSchedule(
  pages: any[][],
  pageIndex: number,
  pageDuration: number
): MotionSchedule {
  const transitionDuration = (page: any[]) =>
    1 + Math.max(0, page.length - 1) * 0.1;
  let startOffset = 0;
  let cycleDuration = pageDuration;

  if (pages.length > 1) {
    if (pageIndex > 0) {
      startOffset = pageDuration + transitionDuration(pages[0]);
    }
    cycleDuration += transitionDuration(pages[0]);
    for (let index = 1; index < pages.length; index++) {
      if (index < pageIndex) {
        startOffset += pageDuration + 2 * transitionDuration(pages[index]);
      }
      cycleDuration += pageDuration + 2 * transitionDuration(pages[index]);
    }
  }

  return {
    displayDuration: pageDuration * 1000,
    startOffset: startOffset * 1000,
    cycleDuration: cycleDuration * 1000,
  };
}

/**
 * Calculates how many items can fit in the container based on height
 */
function calcNumItemsPerPage(div: HTMLDivElement, numItems: number): number {
  const containerRect = getLogicalSize(div.parentElement!);
  if (containerRect.width === 0 || containerRect.height === 0) {
    return 0;
  }

  const maxHeight = Math.ceil(containerRect.height);
  const { height } = getLogicalSize(div);
  const itemHeight = height / numItems;

  return Math.floor(maxHeight / itemHeight);
}

// ============================================================================
// BACKWARD COMPATIBILITY ALIASES
// ============================================================================

/**
 * @deprecated Use PaginatedListComponent instead. This alias is kept for backward compatibility.
 */
export const ListComponent = PaginatedListComponent;

/**
 * @deprecated Use PaginatedListComponentOptions instead. This alias is kept for backward compatibility.
 */
export type ListComponentOptions = PaginatedListComponentOptions;

/**
 * @deprecated Use PaginatedList instead. This alias is kept for backward compatibility.
 */
export const List = PaginatedList;

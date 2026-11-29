import {
  Component,
  createEffect,
  createMemo,
  createSignal,
  JSX,
  mergeProps,
  onCleanup,
  onMount,
  Show,
} from 'solid-js';
import { TemplateConfig, resolveOption } from './binding';
import { TemplateComponent, TemplateComponentType } from './template';
import { ComponentAnimation, applyAnimations } from './animation';
import { BaseComponentProps } from './interfaces/base-component-props';
import { ResourceManager } from '@castmill/cache';
import { PlayerGlobals } from '../../interfaces/player-globals.interface';
import {
  createImageObjectUrl,
  getImageMediaWithTimeout,
  prepareImage,
} from './image-loading';
import {
  applyMotion,
  MotionOptions,
  resolveMotion,
  sameMotion,
} from './motion';

export interface ImageComponentOptions {
  url?: string;
  size?: 'cover' | 'contain';
  duration?: number;
  autozoom?: boolean | 'true' | 'false';
  fallbackUrl?: string;
  /** Slow zoom/pan during the display time. See motion.ts. */
  motion?: MotionOptions;
}

const DEFAULT_IMAGE_DURATION = 10000;

export const getImageBackgroundSize = (opts: ImageComponentOptions) =>
  opts.autozoom === true || opts.autozoom === 'true'
    ? 'cover'
    : opts.size || 'contain';

export class ImageComponent implements TemplateComponent {
  readonly type = TemplateComponentType.Image;

  constructor(
    public name: string,
    public opts: ImageComponentOptions,
    public style: JSX.CSSProperties,
    public animations?: ComponentAnimation[],
    public filter?: Record<string, any>
  ) {}

  resolveDuration(medias: { [index: string]: string }): number {
    return this.opts.duration || DEFAULT_IMAGE_DURATION;
  }

  static fromJSON(json: any): ImageComponent {
    return new ImageComponent(
      json.name,
      json.opts,
      json.style,
      json.animations,
      json.filter
    );
  }

  static resolveOptions(
    opts: any,
    config: TemplateConfig,
    context: any,
    globals: PlayerGlobals
  ): ImageComponentOptions {
    const resolvedUrl =
      resolveOption(opts.url, config, context, globals) ||
      resolveOption(opts.src, config, context, globals) ||
      '';

    const resolvedFallback =
      resolveOption(opts.fallbackUrl, config, context, globals) ||
      resolveOption(opts.fallback, config, context, globals) ||
      '';

    return {
      url: resolvedUrl,
      fallbackUrl: resolvedFallback,
      size: resolveOption(opts.size, config, context, globals),
      duration: resolveOption(opts.duration, config, context, globals),
      autozoom: resolveOption(opts.autozoom, config, context, globals),
      motion: resolveMotion(opts.motion, (option) =>
        resolveOption(option, config, context, globals)
      ),
    };
  }
}

interface ImageProps extends BaseComponentProps {
  opts: ImageComponentOptions;
  resourceManager: ResourceManager;
  globals: PlayerGlobals;
}

export const Image: Component<ImageProps> = (props: ImageProps) => {
  let imageRef: HTMLDivElement | undefined;
  let cleanUpAnimations: () => void;
  let loadId = 0;
  let hasReportedReady = false;
  let preparation: ReturnType<typeof prepareImage> | undefined;
  let pending: 'cache lookup' | 'load/decode' | undefined;
  let pendingSince = 0;
  let backgroundTarget: HTMLDivElement | undefined;
  let displayUrlRelease: (() => void) | undefined;
  const loadBlock = {};

  // Options are resolved again on every binding change; only a different
  // motion may restart it.
  const motion = createMemo(() => props.opts.motion, undefined, {
    equals: sameMotion,
  });
  // With motion, the image is a layer that moves inside this clipping frame.
  const [motionLayer, setMotionLayer] = createSignal<HTMLDivElement>();
  const [timelineDuration, setTimelineDuration] = createSignal(
    props.timeline.duration(true)
  );
  const stopObservingDuration = props.timeline.observeDuration(
    setTimelineDuration,
    true
  );

  const stopObserving = props.globals.observeWidgetPlayback?.(() => {
    if (!pending) return;
    const description = `Image ${pending}`;
    return {
      label: `${description} ${Math.max(0, Date.now() - pendingSince)}ms`,
      pending: description,
    };
  });

  const merged = createMemo(() => {
    const effectiveUrl =
      props.opts.url?.trim?.() || props.opts.fallbackUrl?.trim?.() || '';
    return mergeProps(
      {
        width: '100%',
        height: '100%',
        'background-size': getImageBackgroundSize(props.opts),
        'background-repeat': 'no-repeat',
        'background-position': 'center',
        ...(effectiveUrl ? {} : { 'background-color': 'rgba(0,0,0,0.2)' }),
      },
      props.style
    );
  });

  const style = createMemo((): JSX.CSSProperties => {
    const base = merged();
    if (!motion()) return base;
    return {
      ...base,
      overflow: 'hidden',
      position: base.position || 'relative',
    };
  });

  const layerStyle = createMemo((): JSX.CSSProperties => ({
    position: 'absolute',
    top: '0',
    left: '0',
    width: '100%',
    height: '100%',
    'background-size': merged()['background-size'],
    'background-repeat': merged()['background-repeat'],
    'background-position': merged()['background-position'],
  }));

  onCleanup(() => {
    stopObserving?.();
    stopObservingDuration();
    loadId++;
    preparation?.release();
    displayUrlRelease?.();
    props.globals.setPlaybackBlocked?.(loadBlock);
    cleanUpAnimations?.();
  });

  onMount(() => {
    if (imageRef) {
      if (props.animations) {
        cleanUpAnimations = applyAnimations(
          props.timeline,
          props.animations,
          imageRef,
          props.timeline.duration()
        );
      }
    }
  });

  createEffect(() => {
    const layer = motionLayer();
    const currentMotion = motion();
    if (!layer || !currentMotion) return;
    const duration =
      props.motionSchedule?.displayDuration ||
      timelineDuration() ||
      props.opts.duration ||
      DEFAULT_IMAGE_DURATION;
    onCleanup(
      applyMotion(props.timeline, layer, currentMotion, duration, undefined, {
        displayDuration: duration,
        startOffset: props.motionSchedule?.startOffset,
        cycleDuration: props.motionSchedule?.cycleDuration,
      })
    );
  });

  createEffect(() => {
    const sourceUrl =
      props.opts.url?.trim?.() || props.opts.fallbackUrl?.trim?.() || '';
    const target = motion() ? motionLayer() : imageRef;
    const currentLoad = ++loadId;
    preparation?.release();
    preparation = undefined;
    if (displayUrlRelease) {
      if (backgroundTarget) {
        backgroundTarget.style.backgroundImage = '';
      }
      displayUrlRelease();
      displayUrlRelease = undefined;
    }
    pending = undefined;
    props.globals.setPlaybackBlocked?.(loadBlock);
    if (backgroundTarget && backgroundTarget !== target) {
      backgroundTarget.style.backgroundImage = '';
    }
    backgroundTarget = target;
    if (!target) return;

    if (!sourceUrl) {
      target.style.backgroundImage = '';
      if (!hasReportedReady) {
        hasReportedReady = true;
        props.onReady();
      }
      return;
    }

    pending = 'cache lookup';
    pendingSince = Date.now();
    void getImageMediaWithTimeout(props.resourceManager, sourceUrl)
      .catch(() => undefined)
      .then(async (cachedUrl) => {
        if (currentLoad !== loadId) return;
        pending = 'load/decode';
        pendingSince = Date.now();
        if (!cachedUrl) {
          console.warn(
            'Image unavailable from cache; trying the original source'
          );
        }
        const source = cachedUrl || sourceUrl;
        const renderUrl = motion() ? createImageObjectUrl(source) : undefined;
        displayUrlRelease = renderUrl?.release;
        const imageUrl = renderUrl?.url || source;
        target.style.backgroundImage = `url(${imageUrl})`;
        const loading = prepareImage(imageUrl);
        preparation = loading;
        await loading.ready;
        if (currentLoad !== loadId) return;
        pending = undefined;
        loading.release();
        preparation = undefined;
        if (!hasReportedReady) {
          hasReportedReady = true;
          props.onReady();
        }
      })
      .catch((error) => {
        if (currentLoad !== loadId) return;
        pending = undefined;
        preparation?.release();
        preparation = undefined;
        console.warn('Image could not be loaded', error);
        props.globals.reportError?.({ category: 'media-load', error });
        props.globals.setPlaybackBlocked?.(loadBlock, {
          category: 'media-load',
          error,
        });
      });
  });

  return (
    <div
      ref={imageRef}
      data-component="image"
      data-name={props.name}
      style={style()}
    >
      <Show when={motion()}>
        <div
          ref={setMotionLayer}
          data-motion={motion()?.effect}
          style={layerStyle()}
        ></div>
      </Show>
    </div>
  );
};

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
  getImageMediaWithTimeout,
  prepareImage,
  recacheImage,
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
  /**
   * An optional image reports ready immediately and loads in the background.
   * If it can't be loaded, the component becomes transparent (showing what
   * the template draws behind it, e.g. a placeholder) and the URL is not
   * tried again this session.
   */
  optional?: boolean;
  /** Retry a library background with backoff instead of skipping it for the session. */
  retryOptional?: boolean;
}

const DEFAULT_IMAGE_DURATION = 10000;
const IMAGE_RETRY_MS = 5000;
const IMAGE_RETRY_MAX_MS = 60000;

// Optional images that failed to load; skipped until the player reloads.
const failedOptionalImages = new Set<string>();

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
      optional:
        String(resolveOption(opts.optional, config, context, globals)) ===
        'true',
      retryOptional: opts.retryOptional === true,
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
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const loadBlock = {};

  // Options are resolved again on every binding change; only a different
  // motion restarts it.
  const motion = createMemo(() => props.opts.motion, undefined, {
    equals: sameMotion,
  });
  // With motion, the image is drawn on a layer that moves inside this
  // element, which clips it.
  const [motionLayer, setMotionLayer] = createSignal<HTMLDivElement>();
  const [failed, setFailed] = createSignal(false);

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

  const frameStyle = createMemo((): JSX.CSSProperties => {
    const style = failed()
      ? { ...merged(), 'background-color': 'transparent' }
      : merged();
    return motion()
      ? { ...style, overflow: 'hidden', position: style.position || 'relative' }
      : style;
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

  createEffect(() => {
    const layer = motionLayer();
    const currentMotion = motion();
    if (!layer || !currentMotion) return;
    // The display time: fixed by the widget when it has a duration option.
    // Items accumulated on the timeline (e.g. a sibling's motion) are not
    // the image's display time.
    const duration =
      props.timeline.fixedDuration() ||
      props.opts.duration ||
      DEFAULT_IMAGE_DURATION;
    onCleanup(applyMotion(props.timeline, layer, currentMotion, duration));
  });

  onCleanup(() => {
    stopObserving?.();
    loadId++;
    clearTimeout(retryTimer);
    preparation?.release();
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
    const sourceUrl =
      props.opts.url?.trim?.() || props.opts.fallbackUrl?.trim?.() || '';
    const layer = motion() ? motionLayer() : undefined;
    const target = layer || imageRef;
    const currentLoad = ++loadId;
    clearTimeout(retryTimer);
    retryTimer = undefined;
    preparation?.release();
    preparation = undefined;
    pending = undefined;
    props.globals.setPlaybackBlocked?.(loadBlock);
    setFailed(false);
    if (!target) return;
    // History samples the actual painted layer, not widget readiness (an
    // optional image can report ready before the cache lookup finishes).
    onCleanup(() => target.removeAttribute('data-image-ready'));
    // Only the layer shows the image while there is motion.
    if (layer?.parentElement) layer.parentElement.style.backgroundImage = '';

    if (!sourceUrl) {
      target.style.backgroundImage = '';
      if (!hasReportedReady) {
        hasReportedReady = true;
        props.onReady();
      }
      return;
    }

    const reportReady = () => {
      if (!hasReportedReady) {
        hasReportedReady = true;
        props.onReady();
      }
    };
    const giveUp = () => {
      target.style.backgroundImage = '';
      setFailed(true);
      reportReady();
    };
    const optional = !!props.opts.optional;
    const skipOnFailure = optional && !props.opts.retryOptional;
    if (skipOnFailure && failedOptionalImages.has(sourceUrl)) {
      giveUp();
      return;
    }

    if (optional) reportReady();

    const attempt = (retries: number) => {
      pending = 'cache lookup';
      pendingSince = Date.now();
      void getImageMediaWithTimeout(props.resourceManager, sourceUrl)
        .catch(() => undefined)
        .then(async (cachedUrl) => {
          if (currentLoad !== loadId) return;
          pending = 'load/decode';
          pendingSince = Date.now();
          if (!cachedUrl && !retries) {
            console.warn(
              'Image unavailable from cache; trying the original source'
            );
          }
          const load = async (url: string) => {
            target.style.backgroundImage = `url(${url})`;
            const loading = prepareImage(url);
            preparation = loading;
            try {
              await loading.ready;
            } catch (error) {
              loading.release();
              preparation = undefined;
              throw error;
            }
            return loading;
          };
          let loading: ReturnType<typeof prepareImage>;
          try {
            loading = await load(cachedUrl || sourceUrl);
          } catch (error) {
            // A cache entry can outlive its file (e.g. a stale WebOS native
            // file map), so retry the original source before blocking.
            if (!cachedUrl || cachedUrl === sourceUrl) throw error;
            if (currentLoad !== loadId) return;
            console.warn('Cached image failed; trying the original source');
            recacheImage(props.resourceManager, sourceUrl);
            loading = await load(sourceUrl);
          }
          if (currentLoad !== loadId) return;
          pending = undefined;
          target.setAttribute('data-image-ready', 'true');
          setFailed(false);
          loading.release();
          preparation = undefined;
          if (retries) props.globals.setPlaybackBlocked?.(loadBlock);
          reportReady();
        })
        .catch((error) => {
          if (currentLoad !== loadId) return;
          pending = undefined;
          preparation?.release();
          preparation = undefined;
          if (!retries) {
            console.warn('Image could not be loaded', error);
            props.globals.reportError?.({ category: 'media-load', error });
          }
          if (optional) {
            giveUp();
            if (skipOnFailure) {
              failedOptionalImages.add(sourceUrl);
              return;
            }
          } else {
            props.globals.setPlaybackBlocked?.(loadBlock, {
              category: 'media-load',
              error,
            });
          }
          // The image may become available later, e.g. when a player that
          // started offline reconnects. Without a retry the item stays
          // blocked, which leaves a single-item playlist blank.
          retryTimer = setTimeout(
            () => {
              retryTimer = undefined;
              if (currentLoad === loadId) attempt(retries + 1);
            },
            Math.min(
              IMAGE_RETRY_MAX_MS,
              IMAGE_RETRY_MS * Math.pow(2, Math.min(retries, 8))
            )
          );
        });
    };
    attempt(0);
  });

  return (
    <div
      ref={(node) => (imageRef = node)}
      data-component="image"
      data-name={props.name}
      style={frameStyle()}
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

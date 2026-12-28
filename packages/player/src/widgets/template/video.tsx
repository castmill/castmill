import {
  Component,
  createEffect,
  createMemo,
  JSX,
  mergeProps,
  onCleanup,
  onMount,
  createSignal,
  Show,
} from 'solid-js';
import { TemplateConfig, isString, resolveOption } from './binding';
import {
  Observable,
  Subscription,
  fromEvent,
  map,
  of,
  take,
  timeout,
} from 'rxjs';
import { TemplateComponent, TemplateComponentType } from './template';
import { TimelineItem } from './timeline';
import { ComponentAnimation } from './animation';
import { BaseComponentProps } from './interfaces/base-component-props';
import { ResourceManager } from '@castmill/cache';
import {
  PlayerGlobals,
  VideoPlaybackController,
} from '../../interfaces/player-globals.interface';

enum ReadyState {
  HAVE_NOTHING = 0, // No information is available about the media resource.
  HAVE_METADATA = 1, //	Enough of the media resource has been retrieved that the metadata attributes are initialized. Seeking will no longer raise an exception.
  HAVE_CURRENT_DATA = 2, // Data is available for the current playback position, but not enough to actually play more than one frame.
  HAVE_FUTURE_DATA = 3, // Data for the current playback position as well as for at least a little bit of time into the future is available (in other words, at least two frames of video, for example).
  HAVE_ENOUGH_DATA = 4, // Enough data is available—and the download rate is high enough—that the media can be played through to the end without interruption.
}

export interface VideoComponentOptions {
  url: string;
  size: 'cover' | 'contain';
  muted?: boolean;
  loop?: boolean;
  /** Decorative video: never waits for a decoder or sets the item's length. */
  optional?: boolean;
}

export class VideoComponent implements TemplateComponent {
  readonly type = TemplateComponentType.Video;

  constructor(
    public name: string,
    public opts: VideoComponentOptions,
    public style: JSX.CSSProperties,
    public animations?: ComponentAnimation[],
    public filter?: Record<string, any>
  ) {}

  resolveDuration_old(medias: { [index: string]: string }): Observable<number> {
    const videoUrl = medias[this.opts.url];

    if (!videoUrl) {
      throw new Error(`Video ${this.opts.url} not found in medias`);
    }

    const video = document.createElement('video');
    video.preload = 'metadata';
    video.src = videoUrl;

    return fromEvent(video, 'durationchange').pipe(
      take(1),
      map((evt) => {
        const duration = (video?.duration ?? 0) * 1000;
        video.src = '';
        return duration;
      })
    );
  }

  resolveDuration(medias: { [index: string]: string }): number {
    // Return a default fallback duration. The actual video duration is determined
    // dynamically when the video loads and is added to the timeline.
    // This fallback is only used if the video hasn't loaded yet.
    return this.opts.optional === true ? 0 : 10000;
  }

  static fromJSON(json: any): VideoComponent {
    return new VideoComponent(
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
  ): VideoComponentOptions {
    // Bindings can resolve to any value: only text is a video URL.
    const url = resolveOption(opts.url, config, context, globals);
    return {
      url: isString(url) ? url : '',
      size: resolveOption(opts.size, config, context, globals),
      muted: resolveOption(opts.muted, config, context, globals),
      loop: resolveOption(opts.loop, config, context, globals),
      optional:
        String(resolveOption(opts.optional, config, context, globals)) ===
        'true',
    };
  }
}

interface VideoProps extends BaseComponentProps {
  opts: VideoComponentOptions;
  resourceManager: ResourceManager;
  globals: PlayerGlobals;
}

interface VideoSourceProps extends VideoProps {
  sourceUrl: string;
}

export const Video: Component<VideoProps> = (props) => {
  let hasReportedReady = false;
  const reportReady = () => {
    if (hasReportedReady) return;
    hasReportedReady = true;
    props.onReady();
  };

  createEffect(() => {
    if (!props.opts.url || props.opts.optional) reportReady();
  });

  return (
    <>
      <Show when={props.opts.url} keyed>
        {(sourceUrl) => (
          <VideoSource {...props} onReady={reportReady} sourceUrl={sourceUrl} />
        )}
      </Show>
      <Show when={!props.opts.url && !props.opts.optional}>
        <div
          data-component="video-placeholder"
          data-name={props.name}
          style={{
            width: '100%',
            height: '100%',
            ...props.style,
            display: 'flex',
            'align-items': 'center',
            'justify-content': 'center',
            background: '#1a1a2e',
            color: '#666',
            'font-size': '1.5em',
          }}
        >
          No video selected
        </div>
      </Show>
    </>
  );
};

export function playVideo(
  video: Pick<HTMLVideoElement, 'play'>,
  reportError?: PlayerGlobals['reportError']
): void {
  const handleError = (error: unknown) => {
    console.error('[Video] Failed to start playback', error);
    reportError?.({
      category: 'playback',
      code: 'video-play-rejected',
      error,
    });
  };

  try {
    const playPromise = video.play();
    if (playPromise) {
      void playPromise.catch(handleError);
    }
  } catch (error) {
    handleError(error);
  }
}

const VideoSource: Component<VideoSourceProps> = (props) => {
  let videoRef: HTMLVideoElement | undefined;

  let timelineItem: TimelineItem;
  const optional = props.opts.optional;
  const [visible, setVisible] = createSignal(!optional);

  const merged = createMemo(() =>
    mergeProps(
      {
        width: '100%',
        height: '100%',
      },
      props.style
    )
  );

  let loadingSubscription: Subscription;
  let seekingVideoSubscription: Subscription;
  let playbackController: VideoPlaybackController | undefined;
  let disposed = false;
  const blockSource = {};
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const showFrame = () => {
    clearTimeout(deadline);
    setVisible(true);
  };

  const release = () => {
    if (disposed) return;
    disposed = true;
    clearTimeout(deadline);
    videoRef?.removeEventListener('loadeddata', showFrame);
    videoRef?.removeEventListener('playing', showFrame);
    videoRef?.removeEventListener('error', onPlaybackError);
    playbackController?.dispose();
    if (!optional) props.globals.setPlaybackBlocked?.(blockSource);
    seekingVideoSubscription?.unsubscribe();
    loadingSubscription?.unsubscribe();
    if (!playbackController && videoRef?.hasAttribute('src')) {
      videoRef.pause();
      videoRef.removeAttribute('src');
      videoRef.load();
    }
    if (timelineItem) {
      props.timeline.remove(timelineItem);
    }
    if (optional) setVisible(false);
  };
  const onPlaybackError = () => {
    if (!playbackController?.handlesPlaybackErrors) release();
  };
  onCleanup(release);

  const reportError: PlayerGlobals['reportError'] = (report) => {
    if (disposed) return;
    // A seek or pause can interrupt an outstanding play() without a fault.
    if (
      report.code === 'video-play-rejected' &&
      (report.error as Error | undefined)?.name === 'AbortError'
    )
      return;
    release();
    props.globals.reportError?.(report);
  };
  const playbackError = optional ? reportError : props.globals.reportError;

  const load = async () => {
    if (videoRef) {
      const videoUrl = await props.resourceManager.getMedia(props.sourceUrl);
      if (disposed) return;
      if (!videoUrl) {
        if (optional) release();
        else console.warn('[Video] Video not found in cache');
        props.onReady();
        return;
      }

      playbackController = props.globals.createVideoPlaybackController?.(
        videoRef,
        {
          reportError: playbackError,
          onPreempt: optional ? release : undefined,
          refreshMedia: () =>
            props.resourceManager.refreshMedia(props.sourceUrl),
          setBlocked: (block) => {
            if (!optional)
              props.globals.setPlaybackBlocked?.(blockSource, block);
            // Let the controller finish queueing before disposing it.
            else if (block) void Promise.resolve().then(release);
          },
        }
      );

      if (playbackController?.whenLoadable) {
        await playbackController.whenLoadable();
        if (disposed || !videoRef) return;
      }
      videoRef.src = videoUrl;

      seekingVideoSubscription?.unsubscribe();

      const seekVideo = (time: number): Observable<[number, number]> => {
        if (videoRef && videoRef.readyState >= ReadyState.HAVE_METADATA) {
          // Convert from milliseconds to seconds for HTMLVideoElement.currentTime
          const targetTime = time / 1000;
          videoRef.currentTime = targetTime;

          const slow$ = of([time, 0]);

          return fromEvent(videoRef, 'seeked').pipe(
            take(1),
            // Timeout for slow or video tags not implementing seeked event.
            timeout({
              each: 500,
              with: () => slow$,
            }),
            map((evt) => {
              return [time, 0];
            })
          );
        }
        return of([time, 0]);
      };

      loadingSubscription?.unsubscribe();

      // The WebOS controller can start playback once metadata is available,
      // even when its decoder never reports canplaythrough.

      let timelineAdded = false;

      const addTimelineItem = () => {
        if (timelineAdded || !videoRef) return;
        timelineAdded = true;

        const child = {
          seek: (time: number) => {
            if (playbackController) {
              playbackController.seek(time);
              return;
            }
            seekingVideoSubscription?.unsubscribe();
            seekingVideoSubscription = seekVideo(time).subscribe(
              (evt) => void 0
            );
          },
          play: (offset: number = 0) => {
            if (playbackController) {
              playbackController.play(offset);
              return;
            }
            // Always seek to the offset before playing (offset is in milliseconds)
            // This is important for looping - when offset is 0, we need to reset to start
            if (videoRef!.readyState >= ReadyState.HAVE_METADATA) {
              const targetTime = offset / 1000;
              videoRef!.currentTime = targetTime;
            }
            playVideo(videoRef!, playbackError);
          },
          pause: () => {
            if (playbackController) {
              playbackController.pause();
              return;
            }
            videoRef!.pause();
          },
          duration: () => {
            return videoRef!.duration * 1000;
          },
        };

        timelineItem = {
          start:
            !optional && props.timeline.isRunning() ? props.timeline.time : 0,
          duration: videoRef!.duration * 1000,
          repeat: props.opts.loop === true,
          decorative: optional,
          child,
        };
        props.timeline.add(timelineItem);
      };

      let loading$: Observable<string>;
      if (videoRef.readyState < ReadyState.HAVE_ENOUGH_DATA) {
        loading$ = new Observable<string>((subscriber) => {
          const video = videoRef;
          if (!video) {
            subscriber.error(new Error('Video element is not available'));
            return;
          }
          let readinessTimer: number | undefined;
          let metadataTimer: number | undefined;
          let recovering = false;
          const metadataHandler = () => {
            addTimelineItem();
            if (playbackController) {
              clearTimeout(metadataTimer);
              metadataTimer = window.setTimeout(handler, 1000);
            }
          };

          const handler = () => {
            // Ensure timeline is added (in case canplaythrough fires before/without metadata)
            addTimelineItem();
            subscriber.next('video:loaded');
            subscriber.complete();
          };

          const errorHandler = () => {
            clearTimeout(metadataTimer);
            if (playbackController?.recoverMedia && !recovering) {
              recovering = true;
              clearTimeout(readinessTimer);
              readinessTimer = window.setTimeout(
                () =>
                  subscriber.error(
                    new Error('Timed out recovering video media')
                  ),
                30000
              );
              void playbackController
                .recoverMedia()
                .then((url) => {
                  if (disposed || subscriber.closed) return;
                  if (!url) {
                    subscriber.error(
                      new Error('Failed to recover video media')
                    );
                    return;
                  }
                  video.src = url;
                  clearTimeout(readinessTimer);
                  readinessTimer = window.setTimeout(
                    () =>
                      subscriber.error(
                        new Error('Timed out loading recovered video metadata')
                      ),
                    15000
                  );
                  video.load();
                })
                .catch((error: unknown) => subscriber.error(error));
              return;
            }
            subscriber.error(video.error ?? new Error('Video failed to load'));
          };

          video.addEventListener('loadedmetadata', metadataHandler);
          video.addEventListener('canplaythrough', handler);
          if (playbackController) {
            video.addEventListener('loadeddata', metadataHandler);
            video.addEventListener('canplay', handler);
            readinessTimer = window.setTimeout(() => {
              if (video.readyState >= ReadyState.HAVE_METADATA) {
                handler();
              } else {
                subscriber.error(new Error('Timed out loading video metadata'));
              }
            }, 15000);
          }
          video.addEventListener('error', errorHandler);

          try {
            video.load();
          } catch (error) {
            subscriber.error(error);
          }

          return () => {
            clearTimeout(readinessTimer);
            clearTimeout(metadataTimer);
            video.removeEventListener('loadedmetadata', metadataHandler);
            video.removeEventListener('canplaythrough', handler);
            if (playbackController) {
              video.removeEventListener('loadeddata', metadataHandler);
              video.removeEventListener('canplay', handler);
            }
            video.removeEventListener('error', errorHandler);
          };
        });
      } else {
        // Video is already loaded, add timeline immediately
        addTimelineItem();
        if (optional) showFrame();
        loading$ = of('video:loaded');
      }

      loadingSubscription = loading$.subscribe({
        next: (ev) => {
          // During loading, errorHandler must get a chance to refresh a stale
          // native file before an optional background gives up.
          if (optional) videoRef?.addEventListener('error', onPlaybackError);
          props.onReady();
        },
        error: (err) => {
          if (optional) {
            release();
            return;
          }
          console.error('[Video] Error loading video:', err);
          if (playbackController) {
            props.globals.reportError?.({
              category: 'media-load',
              code: 'video-load-failed',
              error: err,
            });
          }
          props.onReady();
        },
      });
    }
  };

  onMount(() => {
    if (!optional) return load();
    // Keep the theme visible until a frame exists. Bound cache lookup,
    // decoder acquisition and first-frame loading with a single deadline.
    deadline = setTimeout(release, 15000);
    videoRef?.addEventListener('loadeddata', showFrame);
    videoRef?.addEventListener('playing', showFrame);
    return load().catch(release);
  });

  return (
    <>
      <video
        ref={(element) => {
          videoRef = element;
        }}
        data-component="video"
        data-name={props.name}
        style={{
          ...merged(),
          ...(optional && { 'object-fit': props.opts.size }),
          ...(!visible() && { visibility: 'hidden' }),
          display: 'block',
        }}
        playsinline
        muted={props.globals.muted === true || props.opts.muted === true}
        loop={props.opts.loop === true}
      ></video>
    </>
  );
};

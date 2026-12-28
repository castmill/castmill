import gsap from 'gsap';
import { getLogicalSize } from '../../utils/logical-size';

import {
  Component,
  createMemo,
  createEffect,
  createSignal,
  JSX,
  mergeProps,
  on,
  onCleanup,
  onMount,
} from 'solid-js';
import { TemplateConfig, resolveOption } from './binding';
import { TemplateComponent, TemplateComponentType } from './template';
import { TimelineItem } from './timeline';
import { ComponentAnimation, applyAnimations } from './animation';
import { BaseComponentProps } from './interfaces/base-component-props';
import { PlayerGlobals } from '../../interfaces/player-globals.interface';
import { observeFontMetricsChanged } from './font-events';
import {
  AutoFitOpts,
  AutoScrollOpts,
  autoFitText,
  balanceCaption,
  observeTextContainerResize,
  observeTextContentChanges,
} from './text-autofit';

/**
 * Declares a text that users can replace per playlist item (in-place editing).
 * See agents/systems/IN-PLACE-TEXT-EDITING.md.
 */
export interface EditableAttributes {
  /** Override key: a string, or a binding (e.g. for texts inside lists). */
  key: any;
  /** Label shown in the editor: a string or a binding. */
  label?: any;
  multiline?: boolean;
  max_length?: number;
}

/** A stored override in the item's `options.overrides`. */
export interface TextOverride {
  text?: string;
  hidden?: boolean;
}

export interface ResolvedEditable {
  key: string;
  label?: string;
  multiline: boolean;
  maxLength: number;
  /** How the current text is overridden, if it is. */
  overridden?: 'text' | 'hidden';
}

const DEFAULT_MAX_LENGTH = 500;

const toText = (value: unknown): string | undefined =>
  typeof value === 'string'
    ? value
    : typeof value === 'number' && isFinite(value)
      ? String(value)
      : undefined;

/** Resolves an editable attribute; undefined when its key is not a text. */
export const resolveEditable = (
  editable: EditableAttributes | undefined,
  config: TemplateConfig,
  context: any,
  globals: PlayerGlobals
): ResolvedEditable | undefined => {
  if (!editable || typeof editable !== 'object') {
    return undefined;
  }
  const key = toText(resolveOption(editable.key, config, context, globals));
  if (!key) {
    return undefined;
  }
  const label = toText(resolveOption(editable.label, config, context, globals));
  const maxLength = editable.max_length;
  return {
    key,
    label: label || undefined,
    multiline: editable.multiline === true,
    maxLength:
      typeof maxLength === 'number' && maxLength > 0
        ? maxLength
        : DEFAULT_MAX_LENGTH,
  };
};

/** The stored override for a key, if it is a valid one. */
export const getTextOverride = (
  config: TemplateConfig,
  key: string
): TextOverride | undefined => {
  const overrides = config && config.options && config.options.overrides;
  if (
    !overrides ||
    typeof overrides !== 'object' ||
    !Object.prototype.hasOwnProperty.call(overrides, key)
  ) {
    return undefined;
  }
  const override = overrides[key];
  if (override && override.hidden === true) {
    return { hidden: true };
  }
  if (override && typeof override.text === 'string') {
    return { text: override.text };
  }
  return undefined;
};

export interface TextComponentOptions {
  text: string;
  /** Fit and scroll both lines as one reading surface. `text` is the legacy fallback. */
  caption?: {
    index: number;
    title: string;
    support: string;
    inline: boolean;
    rule: string;
    motion: 'still' | 'calm' | 'full';
  };
  /**
   * Fits the text to its container. Without it the text keeps its own size
   * (in `em`, which follows the widget's size) and is never measured.
   * `{}` fills the container; `baseSize`/`maxSize` keep a size and only shrink.
   */
  autofit?: AutoFitOpts;

  /**
   * Scrolls a fitted text slowly upwards when it doesn't fit even at
   * `autoscroll.minSize`, instead of shrinking it further. Players without it
   * keep shrinking the text until it fits, so templates stay readable there.
   */
  autoscroll?: AutoScrollOpts;

  /** Set when the text is editable (resolved key and label). */
  editable?: ResolvedEditable;

  // Break text in chars when animating.
  chars?: boolean;

  // Apply perspective to the text
  perspective?: number;
}

export class TextComponent implements TemplateComponent {
  readonly type = TemplateComponentType.Text;

  constructor(
    public name: string,
    public opts: TextComponentOptions,
    public style: JSX.CSSProperties,
    public animations?: ComponentAnimation[],
    public filter?: Record<string, any>,
    public $styles?: {
      filter: Record<string, any>;
      style: JSX.CSSProperties;
    }[],
    public editable?: EditableAttributes
  ) {}

  resolveDuration(): number {
    return 0;
  }

  static fromJSON(json: any): TextComponent {
    return new TextComponent(
      json.name,
      json.opts,
      json.style,
      json.animations,
      json.filter,
      json.$styles,
      json.editable
    );
  }

  /**
   * An override of an editable text replaces its whole binding: it is shown as
   * typed, without fmt, formatters, surrounding literals or first fallbacks.
   */
  static resolveOptions(
    opts: TextComponentOptions,
    config: TemplateConfig,
    context: any,
    globals: PlayerGlobals,
    editableAttrs?: EditableAttributes
  ): TextComponentOptions {
    const editable = resolveEditable(editableAttrs, config, context, globals);
    const override =
      editable && config.textOverridesEnabled !== false
        ? getTextOverride(config, editable.key)
        : undefined;
    let text: string;
    if (override && override.hidden) {
      text = '';
      editable!.overridden = 'hidden';
    } else if (override) {
      text = override.text!;
      editable!.overridden = 'text';
    } else {
      text = resolveOption(opts.text, config, context, globals);
    }

    return {
      text,
      editable,
      caption:
        opts.caption && !override
          ? {
              index: Array.isArray(config.options?.messages)
                ? config.options.messages.indexOf(context)
                : -1,
              title: resolveOption(
                opts.caption.title,
                config,
                context,
                globals
              ),
              support: resolveOption(
                opts.caption.support,
                config,
                context,
                globals
              ),
              inline: resolveOption(
                opts.caption.inline,
                config,
                context,
                globals
              ),
              rule: resolveOption(opts.caption.rule, config, context, globals),
              motion: resolveOption(
                opts.caption.motion,
                config,
                context,
                globals
              ),
            }
          : undefined,
      autofit: opts.autofit
        ? {
            maxSize: resolveOption(
              opts.autofit.maxSize,
              config,
              context,
              globals
            ),
            minSize: resolveOption(
              opts.autofit.minSize,
              config,
              context,
              globals
            ),
            baseSize: resolveOption(
              opts.autofit.baseSize,
              config,
              context,
              globals
            ),
          }
        : undefined,
      autoscroll: opts.autoscroll
        ? {
            minSize: resolveOption(
              opts.autoscroll.minSize,
              config,
              context,
              globals
            ),
            speed: resolveOption(
              opts.autoscroll.speed,
              config,
              context,
              globals
            ),
            delay: resolveOption(
              opts.autoscroll.delay,
              config,
              context,
              globals
            ),
            hold: resolveOption(opts.autoscroll.hold, config, context, globals),
            duration: resolveOption(
              opts.autoscroll.duration,
              config,
              context,
              globals
            ),
            fade: resolveOption(opts.autoscroll.fade, config, context, globals),
          }
        : undefined,
    };
  }
}

const seconds = (value: unknown, fallback: number) =>
  typeof value === 'number' && isFinite(value) && value >= 0 ? value : fallback;

// Fades the edges of a scrolling text's box. Stops are in px: Chrome 38
// doesn't support calc() in gradients.
const setScrollFade = (
  box: HTMLElement,
  height: number,
  fade: number,
  top: boolean
) => {
  const mask = fade
    ? `linear-gradient(to bottom, rgba(0,0,0,${top ? 0 : 1}) 0px, rgba(0,0,0,1) ${top ? fade : 0}px, rgba(0,0,0,1) ${Math.max(0, height - fade)}px, rgba(0,0,0,0) ${height}px)`
    : '';
  const style = box.style as CSSStyleDeclaration & {
    webkitMaskImage?: string;
  };
  style.webkitMaskImage = mask;
  style.maskImage = mask;
};

// TODO: rename text to value (all components that need a value should have value as prop)

interface TextProps extends BaseComponentProps {
  opts: TextComponentOptions;
}

export const Text: Component<TextProps> = (input) => {
  // JSX option getters otherwise re-resolve every binding on every access.
  const options = createMemo(() => input.opts);
  const props = mergeProps(input, {
    get opts() {
      return options();
    },
  });
  let textRef: HTMLDivElement | undefined;
  const [textElement, setTextElement] = createSignal<HTMLDivElement>();
  let timelineItem: TimelineItem | undefined;
  let scrollTimeline: gsap.core.Timeline | undefined;
  let autoScrollItem: TimelineItem | undefined;
  let autoScrollTimeline: gsap.core.Timeline | undefined;
  let cleanUpAnimations: (() => void) | undefined;
  let previousAnimationInputs:
    | {
        text: string;
        animations: ComponentAnimation[];
        chars?: boolean;
        perspective?: number;
      }
    | undefined;
  let stopObservingResize: (() => void) | undefined;
  let stopObservingFonts: (() => void) | undefined;
  let contentObserver: MutationObserver | null = null;
  let animationFrame: number | undefined;

  // Determine default sizing based on context:
  // 1. Positioned elements (absolute/fixed) - no default size, auto-size to content
  // 2. Flex items (have flex property) - let flex control sizing, don't override with 100%
  // 3. Other elements - apply width/height 100% for autofit to work
  const merged = createMemo(() => {
    const style = props.style;
    const isPositioned =
      style?.position === 'absolute' || style?.position === 'fixed';
    const isFlexItem = style?.flex !== undefined;

    let defaultStyle: JSX.CSSProperties;
    if (isPositioned) {
      defaultStyle = { 'line-height': '1em' };
    } else if (isFlexItem) {
      defaultStyle = { width: '100%', 'line-height': '1em' };
    } else {
      defaultStyle = { width: '100%', height: '100%', 'line-height': '1em' };
    }

    return mergeProps(defaultStyle, style);
  });
  const spanStyle = createMemo(() => ({
    'line-height': merged()['line-height'],
  }));

  onCleanup(() => {
    cleanUpAnimations?.();
    resetScrollTimeline();
    resetAutoScroll();
    stopObservingResize?.();
    stopObservingFonts?.();
    contentObserver?.disconnect();
    if (animationFrame !== undefined) {
      cancelAnimationFrame(animationFrame);
    }
  });

  const resetScrollTimeline = () => {
    const wasScrolling = scrollTimeline !== undefined;
    if (timelineItem) {
      props.timeline.remove(timelineItem);
      timelineItem = undefined;
    }

    if (scrollTimeline) {
      scrollTimeline.kill();
      scrollTimeline = undefined;
    }

    const element = textRef;
    if (!element || !wasScrolling) {
      return;
    }

    gsap.set(element, { x: 0 });
  };

  const resetAutoScroll = () => {
    if (autoScrollItem) {
      props.timeline.remove(autoScrollItem);
      autoScrollItem = undefined;
    }
    if (!autoScrollTimeline) return;
    autoScrollTimeline.kill();
    autoScrollTimeline = undefined;
    const element = textRef;
    if (!element) return;
    gsap.set(element, { y: 0 });
    if (element.parentElement)
      setScrollFade(element.parentElement, 0, 0, false);
  };

  // Glides an overflowing text upwards: waits `delay`, scrolls to its end at
  // `speed` em/s (faster if needed to end `hold` seconds before `duration`)
  // and holds. Decorative, so it never changes how long the item lasts.
  const updateAutoScroll = () => {
    resetAutoScroll();
    const element = textRef;
    const box = element?.parentElement;
    const opts = props.opts.autoscroll;
    if (!element || !box || !opts || !props.opts.text) return;

    // Layout sizes: unaffected by the widget's scale or the screen rotation.
    const boxHeight = box.clientHeight;
    const textHeight = element.offsetHeight;
    if (!boxHeight) return;
    const reportDensity = (dense: boolean) => {
      const caption = props.opts.caption;
      if (!caption) return;
      const event = element.ownerDocument.createEvent('CustomEvent');
      event.initCustomEvent('castmill-message-density', true, false, {
        index: caption.index,
        text: caption.title,
        support: caption.support || '',
        dense,
      });
      element.dispatchEvent(event);
    };
    if (textHeight <= boxHeight + 1) {
      reportDensity(false);
      return;
    }

    const fontSize = parseFloat(getComputedStyle(element).fontSize) || 16;
    const fade = Math.min(boxHeight / 4, seconds(opts.fade, 1.5) * fontSize);
    const distance = textHeight - boxHeight + fade;
    let delay = seconds(opts.delay, 2);
    let hold = seconds(opts.hold, 2);
    const available = seconds(opts.duration, 0);
    // Short items keep at least half their time for scrolling.
    if (available > 0 && delay + hold > available / 2) {
      const scale = available / 2 / (delay + hold);
      delay *= scale;
      hold *= scale;
    }
    let speed = Math.max(0.05, seconds(opts.speed, 1)) * fontSize;
    reportDensity(
      available > 0 && distance > speed * (available - delay - hold)
    );
    if (available > 0) {
      speed = Math.max(speed, distance / (available - delay - hold));
    }
    const scroll = distance / speed;
    const total = Math.max(delay + scroll + hold, available);

    setScrollFade(box, boxHeight, fade, false);
    let scrolled = false;
    const timeline = gsap.timeline({
      paused: true,
      onUpdate: () => {
        const now = timeline.time() > delay;
        if (now !== scrolled) {
          scrolled = now;
          setScrollFade(box, boxHeight, fade, now);
        }
      },
    });
    timeline.to(
      element,
      { y: -distance, duration: scroll, ease: 'sine.inOut' },
      delay
    );
    timeline.set({}, {}, total);
    autoScrollTimeline = timeline;
    autoScrollItem = {
      start: 0,
      duration: total * 1000,
      decorative: true,
      child: timeline,
    };
    props.timeline.add(autoScrollItem);
  };

  const updateScrollTimeline = (size: number) => {
    resetScrollTimeline();

    const element = textRef;
    if (
      !element ||
      !props.opts.text ||
      !props.opts.autofit?.minSize ||
      props.opts.autofit.minSize <= size
    ) {
      return;
    }

    const containerRect = element.parentElement
      ? getLogicalSize(element.parentElement)
      : undefined;
    const textRect = getLogicalSize(element);
    if (!containerRect) {
      return;
    }

    scrollTimeline = gsap.timeline({
      repeat: -1,
      paused: true,
    });

    // Duration should be proportional to the length in chars of the text
    const duration = props.opts.text.length * 0.25;

    const slack = textRect.width * 0.1;
    scrollTimeline.to(
      element,
      {
        duration,
        x: -(textRect.width + slack),
        ease: 'none',
      },
      1 // Wait 1 second before starting the animation
    );

    timelineItem = {
      start: 0, // Text scroll animations should start immediately, not sequentially
      repeat: true,
      duration: scrollTimeline.duration() * 1000,
      child: scrollTimeline,
    };

    props.timeline.add(timelineItem);
  };

  createEffect(() => {
    const text = props.opts.text;
    const animations = props.animations;
    const chars = props.opts.chars;
    const perspective = props.opts.perspective;
    const element = textElement();
    if (!element || !animations || props.opts.caption) {
      return;
    }

    if (
      previousAnimationInputs?.text === text &&
      previousAnimationInputs.animations === animations &&
      previousAnimationInputs.chars === chars &&
      previousAnimationInputs.perspective === perspective
    ) {
      return;
    }

    previousAnimationInputs = { text, animations, chars, perspective };
    cleanUpAnimations?.();
    element.textContent = text;
    const splittedText = splitText(element, chars);

    if (perspective) {
      gsap.set(element, { perspective });
    }

    cleanUpAnimations = applyAnimations(
      props.timeline,
      animations,
      splittedText.chars || splittedText.words,
      props.timeline.duration(),
      props.timeline.isRunning() ? props.timeline.time : 0
    );
  });

  createEffect(
    on(
      () => props.opts.text,
      () => {
        if (!props.opts.autofit) {
          props.onLayoutUpdate?.();
        }
      }
    )
  );

  // Fitting prefers a smaller size to broken words.
  const wrapLongWords = (el: HTMLElement, wrap: boolean) => {
    const style = el.style as CSSStyleDeclaration & { wordWrap: string };
    style.maxWidth = wrap ? '100%' : '';
    style.overflowWrap = wrap ? 'break-word' : 'normal';
    // Chrome 38 (old webOS) knows only the legacy name.
    style.wordWrap = wrap ? 'break-word' : 'normal';
  };

  onMount(() => {
    if (!textRef) {
      return;
    }
    setTextElement(textRef);

    const caption = props.opts.caption;
    if (caption && caption.motion !== 'still') {
      const full = caption.motion === 'full';
      // Animate the lines, not their scrolling parent. Keep the final pose
      // through the slot so the active page's looping timeline won't restart.
      cleanUpAnimations = applyAnimations(
        props.timeline,
        [
          {
            keyframes: [
              {
                from: {
                  opacity: 0,
                  duration: 0.75,
                  ease: 'power2.out',
                  ...(full ? { y: '0.25em', stagger: 0.16 } : {}),
                },
              },
              {
                set: {
                  opacity: 1,
                  delay: props.opts.autoscroll?.duration || 10,
                },
              },
            ],
          },
        ],
        Array.from(textRef.children) as HTMLElement[]
      );
    }

    // Only texts that ask to be fitted are measured; others keep their `em`
    // size, which already follows the widget's size (the template's base).
    if (props.opts?.autofit) {
      const fitText = () => {
        const el = textRef;
        if (!el) return;
        const autoscroll = props.opts.autoscroll;
        const lines = caption
          ? el.querySelectorAll<HTMLElement>('[data-caption-line]')
          : [];
        for (let i = 0; i < lines.length; i++) lines[i].style.width = '100%';
        if (autoscroll) wrapLongWords(el, false);
        const size = autoFitText(
          el,
          autoscroll
            ? { ...props.opts.autofit, minSize: autoscroll.minSize }
            : props.opts.autofit || {}
        );
        for (let i = 0; i < lines.length; i++) balanceCaption(lines[i]);
        if (autoscroll) {
          // A word wider than the box at minSize (e.g. a URL) can't be
          // scrolled into view: break it so only the height overflows.
          const box = el.parentElement;
          if (box && getLogicalSize(el).width > getLogicalSize(box).width) {
            wrapLongWords(el, true);
          }
          updateAutoScroll();
        } else updateScrollTimeline(size);
        props.onLayoutUpdate?.();
        return size;
      };

      fitText();
      const requestFit = () => {
        if (animationFrame !== undefined) return;
        animationFrame = requestAnimationFrame(() => {
          animationFrame = undefined;
          fitText();
        });
      };
      requestFit();
      stopObservingResize = observeTextContainerResize(textRef, requestFit);
      stopObservingFonts = observeFontMetricsChanged(requestFit);
      contentObserver = observeTextContentChanges(textRef, requestFit);
    }

    props.onReady();
  });

  // Line breaks typed into multiline overrides are kept.
  // A scrolling text is an inline block: inline boxes can't be transformed.
  const lineStyle = {
    display: 'inline-block',
    width: '100%',
    'vertical-align': 'top',
  } as const;
  const divided = () => {
    const caption = props.opts.caption;
    return !!(caption?.inline && caption.rule && caption.support);
  };
  const textStyle = () => {
    if (props.opts.caption) {
      return {
        ...spanStyle(),
        display: props.opts.caption.inline ? 'flex' : 'block',
        'align-items': 'center',
        'flex-shrink': 0,
        'margin-top': 'auto',
        'margin-bottom':
          props.opts.caption.rule && !props.opts.caption.inline ? '0' : 'auto',
      } as JSX.CSSProperties;
    }
    const style: JSX.CSSProperties =
      props.opts.editable?.multiline && props.opts.editable.overridden
        ? { ...spanStyle(), 'white-space': 'pre-line' }
        : spanStyle();
    return props.opts.autoscroll && props.opts.autofit
      ? { ...style, display: 'inline-block', 'vertical-align': 'top' }
      : style;
  };

  // The data-editable-* attributes are hooks for the dashboard editor only.
  return (
    <div
      data-component="text"
      data-name={props.name}
      data-editable-key={props.opts.editable?.key}
      data-editable-label={props.opts.editable?.label}
      data-editable-multiline={
        props.opts.editable?.multiline ? 'true' : undefined
      }
      data-editable-max-length={props.opts.editable?.maxLength}
      data-editable-overridden={props.opts.editable?.overridden}
      style={merged()}
    >
      <span
        ref={textRef}
        style={textStyle()}
        dir={props.opts.caption ? 'auto' : undefined}
      >
        {props.opts.caption ? (
          <>
            <span
              style={{
                display: 'block',
                flex: '1 1 0%',
                'text-align': divided() ? 'end' : 'inherit',
                'min-width': 0,
                'word-wrap': 'break-word',
              }}
            >
              {props.opts.caption.rule && !divided() && (
                <span
                  style={{
                    display: 'block',
                    width: '1.2em',
                    height: '0.045em',
                    'margin-bottom': '0.28em',
                    background: props.opts.caption.rule,
                  }}
                />
              )}
              <span data-caption-line="" style={lineStyle}>
                {props.opts.caption.title}
              </span>
            </span>
            {divided() && (
              <span
                aria-hidden="true"
                style={{
                  flex: '0 0 0.045em',
                  height: '1.55em',
                  margin: '0 4%',
                  background: props.opts.caption.rule,
                }}
              />
            )}
            {props.opts.caption.support && (
              <span
                dir="auto"
                style={{
                  display: 'block',
                  'font-size': '0.54em',
                  'font-weight': '400',
                  'font-family':
                    'CastmillMessageRegular, "Noto Sans", Roboto, Arial, sans-serif',
                  'line-height': '1.3',
                  'word-wrap': 'break-word',
                  'min-width': 0,
                  ...(divided()
                    ? { flex: '0 0 36%' }
                    : props.opts.caption.inline
                      ? { flex: '0 0 30%', padding: '0 4%' }
                      : { 'margin-top': '0.8em' }),
                }}
              >
                <span data-caption-line="" style={lineStyle}>
                  {props.opts.caption.support}
                </span>
              </span>
            )}
          </>
        ) : (
          props.opts.text
        )}
      </span>
    </div>
  );
};

function createElementFromHTML(htmlString: string) {
  const div = document.createElement('div');
  div.innerHTML = htmlString.trim();
  return Array.prototype.slice.call(div.children);
}

function splitText(div: HTMLDivElement, splitChars?: boolean) {
  if (splitChars) {
    const chars: HTMLDivElement[] = [];
    const words = div.innerHTML
      .split(' ')
      .map((word, index, arr) =>
        splitInChars(word, chars, index === arr.length - 1)
      );

    div.replaceChildren(...words);

    return { words, chars };
  } else {
    const wordsHTML = div.innerHTML
      .split(' ')
      .map(
        (word) =>
          `<div style="display: inline-block; text-align: start; position: relative;">${word}</div>`
      )
      .join(
        `<div style="display: inline-block; text-align: start; position: relative;">&nbsp;</div>`
      );

    const words = createElementFromHTML(wordsHTML);

    div.replaceChildren(...words);

    return { words };
  }
}

function splitInChars(
  word: string,
  charArray: HTMLDivElement[],
  isLast: boolean
) {
  const div = document.createElement('div');
  div.style.display = 'inline-block';
  div.style.textAlign = 'start';
  div.style.position = 'relative';

  const charElements = createElementFromHTML(
    word
      .split('')
      .map(
        (char) =>
          `<div style="display: inline-block; text-align: start; position: relative;">${char}</div>`
      )
      .join('')
  );

  if (!isLast) {
    const space = document.createElement('div');
    space.style.display = 'inline-block';
    space.style.textAlign = 'start';
    space.style.position = 'relative';
    space.innerHTML = '&nbsp;';
    charElements.push(space);
  }

  div.replaceChildren(...charElements);

  charArray.push.apply(charArray, charElements);

  return div;
}

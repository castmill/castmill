import { getLogicalSize } from '../../utils/logical-size';

export interface AutoFitOpts {
  // Base size of the text (in em). Used if the text fits in the container.
  baseSize?: number;

  // Maximum size the text can have (in em)
  maxSize?: number;

  // Minimum size the text can have (in em) before scroll is enabled.
  minSize?: number;
}

export interface AutoScrollOpts {
  /** Smallest size (in em) the text shrinks to before it scrolls. */
  minSize?: number;
  /** Scroll speed in em of the text per second (default 1). */
  speed?: number;
  /** Seconds before the scroll starts (default 2). */
  delay?: number;
  /** Seconds the end stays visible (default 2). */
  hold?: number;
  /** Seconds the text is shown: the scroll speeds up to end in time. */
  duration?: number;
  /** Size of the faded edges, in em of the text (default 1.5). */
  fade?: number;
}

const limits = {
  max: 10,
};

const maxNumIterations = 10;
const tolerance = 0.001;

// Use the same balancing algorithm on Chrome 38 and modern browsers. Narrow
// short captions only while the line count and whole-word breaks still fit.
export function balanceCaption(line: HTMLElement): void {
  const height = line.offsetHeight;
  if (!height) return;
  const leading = parseFloat(getComputedStyle(line).lineHeight);
  if (
    !leading ||
    height < leading * 1.5 ||
    height > leading * 6.5 ||
    line.textContent?.includes('\n')
  )
    return;

  line.style.wordWrap = 'normal';
  let low = 0;
  let high = 100;
  for (let i = 0; i < 7; i++) {
    const width = (low + high) / 2;
    line.style.width = `${width}%`;
    if (line.offsetHeight <= height && line.scrollWidth <= line.clientWidth) {
      high = width;
    } else {
      low = width;
    }
  }
  line.style.wordWrap = '';
  line.style.width = `${Math.min(100, high + 1)}%`;
}

export function autoFitText(div: HTMLDivElement, options: AutoFitOpts): number {
  if (!div || !div.textContent) {
    return 0;
  }

  const textElement = div;
  textElement.style.overflowWrap = 'normal';

  const setSize = function (size: number) {
    textElement.style.fontSize = `${size}em`;
  };

  const containerElement = div.parentElement;
  if (!containerElement) {
    const fallbackSize = options.baseSize ?? 1;
    setSize(fallbackSize);
    return fallbackSize;
  }

  const containerRect = getLogicalSize(containerElement);
  const maxHeight = containerRect.height;
  const maxWidth = containerRect.width;
  if (maxWidth === 0 || maxHeight === 0) {
    // Container not yet sized - use baseSize as fallback
    if (options.baseSize) {
      setSize(options.baseSize);
      return options.baseSize;
    }
    // Default to 1em if no baseSize specified
    setSize(1);
    return 1;
  }

  const fits = () => {
    const { height, width } = getLogicalSize(textElement);
    return height <= maxHeight && width <= maxWidth;
  };

  if (options.baseSize) {
    setSize(options.baseSize);
    if (fits()) {
      return options.baseSize;
    }
  }

  let l = 0;
  let r = options.maxSize || limits.max;

  let count = 0;
  let lastSize = 0;
  let lastSmallerSize = 0;
  while (r - l > tolerance && count < maxNumIterations) {
    count++;
    const size = (l + r) / 2;

    lastSize = size;

    setSize(size);

    if (fits()) {
      // Make the text larger
      l = size;
      lastSmallerSize = size;
    } else {
      // Make the text smaller
      r = size;
    }
  }

  // When no size fits (e.g. Android WebViews clamp tiny fonts to a minimum
  // size), keep the smallest size tried instead of 0em. A 0em text collapses
  // its container, which triggers a refit at full size and an endless
  // shrink/grow flicker loop.
  if (!fits() && lastSmallerSize > 0) {
    lastSize = lastSmallerSize;
    setSize(lastSmallerSize);
  }

  // If the height of the text is too small, we could enable scrolling (using GSAP for the animation)
  if (options.minSize && lastSize < options.minSize) {
    setSize(options.minSize);
  }

  return lastSize;
}

export function observeTextContainerResize(
  textElement: HTMLDivElement,
  onResize: () => void
): () => void {
  if (typeof ResizeObserver === 'undefined') {
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }

  const parentElement = textElement.parentElement;
  if (!parentElement) {
    return () => {};
  }

  const observer = new ResizeObserver(() => {
    onResize();
  });

  observer.observe(parentElement);
  return () => observer.disconnect();
}

/**
 * Calls `onResize` when `element` changes size. Without ResizeObserver (e.g.
 * Chrome 38 players) it follows window resizes and changes to the element's
 * inline style, which is how the player letterboxes widgets (Layer).
 */
export function observeElementResize(
  element: HTMLElement,
  onResize: () => void
): () => void {
  if (typeof ResizeObserver === 'undefined') {
    window.addEventListener('resize', onResize);
    const styleObserver =
      typeof MutationObserver === 'undefined'
        ? null
        : new MutationObserver(() => onResize());
    styleObserver?.observe(element, {
      attributes: true,
      attributeFilter: ['style'],
    });
    return () => {
      window.removeEventListener('resize', onResize);
      styleObserver?.disconnect();
    };
  }

  const observer = new ResizeObserver(() => onResize());
  observer.observe(element);
  return () => observer.disconnect();
}

export function observeTextContentChanges(
  textElement: HTMLDivElement,
  onChange: () => void
): MutationObserver | null {
  if (typeof MutationObserver === 'undefined') {
    return null;
  }

  const observer = new MutationObserver(() => {
    onChange();
  });

  observer.observe(textElement, {
    childList: true,
    characterData: true,
    subtree: true,
  });

  return observer;
}

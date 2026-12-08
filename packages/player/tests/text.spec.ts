import { expect } from 'chai';
import { afterEach, describe, it } from 'mocha';

import {
  autoFitText,
  observeTextContainerResize,
  observeTextContentChanges,
} from '../src/widgets/template/text-autofit';

const originalResizeObserver = globalThis.ResizeObserver;
const originalMutationObserver = globalThis.MutationObserver;

afterEach(() => {
  globalThis.ResizeObserver = originalResizeObserver;
  globalThis.MutationObserver = originalMutationObserver;
});

describe('observeTextContainerResize', () => {
  it('observes the text parent element and reruns the callback on resize', () => {
    let resizeCallback: ResizeObserverCallback | undefined;
    let observedElement: unknown;
    let callbackCalls = 0;

    (globalThis as any).ResizeObserver = class {
      constructor(callback: ResizeObserverCallback) {
        resizeCallback = callback;
      }

      observe(element: unknown) {
        observedElement = element;
      }

      disconnect() {}
    };

    const parentElement = { id: 'parent' } as unknown as HTMLDivElement;
    const textElement = { parentElement } as unknown as HTMLDivElement;

    const observer = observeTextContainerResize(textElement, () => {
      callbackCalls += 1;
    });

    expect(observer).to.not.equal(null);
    expect(observedElement).to.equal(parentElement);

    resizeCallback?.([], observer as unknown as ResizeObserver);
    expect(callbackCalls).to.equal(1);
  });

  it('returns a no-op cleanup when there is no parent element', () => {
    (globalThis as any).ResizeObserver = class {
      observe() {}
      disconnect() {}
    };

    const textElement = { parentElement: null } as unknown as HTMLDivElement;

    expect(observeTextContainerResize(textElement, () => undefined)).to.be.a(
      'function'
    );
  });
});

describe('observeTextContentChanges', () => {
  it('observes text mutations and reruns the callback', () => {
    let mutationCallback: MutationCallback | undefined;
    let observedElement: unknown;
    let callbackCalls = 0;

    (globalThis as any).MutationObserver = class {
      constructor(callback: MutationCallback) {
        mutationCallback = callback;
      }

      observe(element: unknown) {
        observedElement = element;
      }

      disconnect() {}
    };

    const textElement = { id: 'text' } as unknown as HTMLDivElement;

    const observer = observeTextContentChanges(textElement, () => {
      callbackCalls += 1;
    });

    expect(observer).to.not.equal(null);
    expect(observedElement).to.equal(textElement);

    mutationCallback?.([], observer as MutationObserver);
    expect(callbackCalls).to.equal(1);
  });

  it('returns null when MutationObserver is unavailable', () => {
    (globalThis as any).MutationObserver = undefined;

    const textElement = { id: 'text' } as unknown as HTMLDivElement;

    expect(observeTextContentChanges(textElement, () => undefined)).to.equal(
      null
    );
  });
});

describe('autoFitText', () => {
  // The rendered font never goes below `minFontEm`, like Android WebViews
  // that clamp small fonts to a minimum size.
  const createText = (textHeightPerEm: number, minFontEm = 0) => {
    const container = {
      getAttribute: () => null,
      parentElement: null,
      getBoundingClientRect: () => ({ width: 100, height: 100 }),
    };
    const style: Record<string, string> = {};
    const text = {
      textContent: 'Long description',
      style,
      parentElement: container,
      getAttribute: () => null,
      getBoundingClientRect: () => {
        const size = Math.max(parseFloat(style.fontSize), minFontEm);
        return { width: 100, height: size * textHeightPerEm };
      },
    };
    return text as unknown as HTMLDivElement;
  };

  it('uses the largest size that fits', () => {
    const text = createText(100);

    const size = autoFitText(text, {});

    expect(size).to.be.closeTo(1, 0.02);
    expect(size).to.be.at.most(1);
    expect(text.style.fontSize).to.equal(`${size}em`);
  });

  it('keeps a visible size when the clamped font never fits', () => {
    const text = createText(1000, 0.2);

    const size = autoFitText(text, {});

    expect(size).to.be.greaterThan(0);
    expect(text.style.fontSize).to.not.equal('0em');
    expect(text.style.fontSize).to.equal(`${size}em`);
  });
});

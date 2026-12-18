import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_STARTUP_RETRY_DELAY_MS,
  STARTUP_RETRY_STEP_MS,
  resetStartupRetry,
  scheduleStartupRetry,
} from './startup-retry';
import { setStartupStep, showStartupFailure } from './startup-screen';

beforeEach(() => {
  vi.useFakeTimers();
  sessionStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('startup retry', () => {
  it('backs off by one minute per failure up to nine minutes', () => {
    const reload = vi.fn();
    const delays = Array.from({ length: 11 }, () =>
      scheduleStartupRetry(reload)
    );
    expect(delays.slice(0, 3)).toEqual([
      STARTUP_RETRY_STEP_MS,
      2 * STARTUP_RETRY_STEP_MS,
      3 * STARTUP_RETRY_STEP_MS,
    ]);
    expect(delays[10]).toBe(MAX_STARTUP_RETRY_DELAY_MS);
    vi.advanceTimersByTime(STARTUP_RETRY_STEP_MS);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('reloads the page by default', () => {
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    scheduleStartupRetry();
    vi.advanceTimersByTime(STARTUP_RETRY_STEP_MS);
    expect(reload).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it('starts over after a successful startup', () => {
    const reload = vi.fn();
    scheduleStartupRetry(reload);
    scheduleStartupRetry(reload);
    resetStartupRetry();
    expect(scheduleStartupRetry(reload)).toBe(STARTUP_RETRY_STEP_MS);
  });

  it('ignores corrupt counters', () => {
    sessionStorage.setItem('castmill-tizen-startup-retries', 'nope');
    expect(scheduleStartupRetry(vi.fn())).toBe(STARTUP_RETRY_STEP_MS);
  });

  it('still retries when sessionStorage is unavailable', () => {
    for (const method of ['getItem', 'setItem', 'removeItem'] as const) {
      vi.spyOn(Storage.prototype, method).mockImplementation(() => {
        throw new Error('denied');
      });
    }
    const reload = vi.fn();
    expect(scheduleStartupRetry(reload)).toBe(STARTUP_RETRY_STEP_MS);
    expect(() => resetStartupRetry()).not.toThrow();
    vi.advanceTimersByTime(STARTUP_RETRY_STEP_MS);
    expect(reload).toHaveBeenCalledOnce();
  });
});

describe('startup screen', () => {
  const screen = () => {
    const element = document.createElement('div');
    element.innerHTML =
      '<div class="tizen-startup__track"></div><div class="tizen-startup__label">Starting player</div>';
    return element;
  };

  it('names the current step', () => {
    const element = screen();
    setStartupStep(element, 'Loading settings');
    expect(element.textContent).toBe('Loading settings');
    expect(() => setStartupStep(undefined, 'x')).not.toThrow();
    expect(() =>
      setStartupStep(document.createElement('div'), 'x')
    ).not.toThrow();
  });

  it('replaces the progress with the error', () => {
    const element = screen();
    element.style.display = 'none';
    showStartupFailure(element, { name: 'SecurityError' });
    expect(element.textContent).toBe('SecurityError');
    expect(element.getAttribute('role')).toBe('alert');
    expect(element.style.display).toBe('flex');
    expect(() => showStartupFailure(null, new Error('x'))).not.toThrow();
  });
});

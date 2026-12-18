import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appcommon,
  b2bcontrol,
  callNative,
  describeNativeError,
  disableScreenSaver,
  getTizenVersion,
  network,
  productinfo,
  readNative,
  tizen,
} from './samsung';

describe('Samsung API access', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('returns undefined when the Samsung globals are missing', () => {
    expect(b2bcontrol()).toBeUndefined();
    expect(productinfo()).toBeUndefined();
    expect(network()).toBeUndefined();
    expect(appcommon()).toBeUndefined();
    expect(tizen()).toBeUndefined();
  });

  it('reads the injected Samsung globals', () => {
    const control = {};
    const product = {};
    const net = {};
    const common = {};
    const tz = {};
    vi.stubGlobal('b2bapis', { b2bcontrol: control });
    vi.stubGlobal('webapis', {
      productinfo: product,
      network: net,
      appcommon: common,
    });
    vi.stubGlobal('tizen', tz);
    expect(b2bcontrol()).toBe(control);
    expect(productinfo()).toBe(product);
    expect(network()).toBe(net);
    expect(appcommon()).toBe(common);
    expect(tizen()).toBe(tz);
  });

  it('describes WebAPIException-like errors', () => {
    expect(describeNativeError(new Error('boom'))).toBe('boom');
    expect(describeNativeError({ message: 'denied', name: 'X' })).toBe(
      'denied'
    );
    expect(describeNativeError({ message: '', name: 'SecurityError' })).toBe(
      'SecurityError'
    );
    expect(describeNativeError({ code: 18 })).toBe('18');
    expect(describeNativeError({ code: Number.NaN })).toBe('[object Object]');
    expect(describeNativeError('plain')).toBe('plain');
    expect(describeNativeError(null)).toBe('null');
  });

  it('resolves and rejects callback APIs', async () => {
    await expect(callNative('ok', (ok) => ok(5))).resolves.toBe(5);
    await expect(
      callNative('fail', (_ok, fail) => fail({ name: 'IOError' }))
    ).rejects.toThrow('fail failed: IOError');
    await expect(
      callNative('throws', () => {
        throw new Error('missing privilege');
      })
    ).rejects.toThrow('throws failed: missing privilege');
  });

  it('ignores callbacks after the first settlement', async () => {
    await expect(
      callNative<number>('twice', (ok, fail) => {
        ok(1);
        ok(2);
        fail('late');
      })
    ).resolves.toBe(1);
  });

  it('times out silent callback APIs', async () => {
    vi.useFakeTimers();
    const pending = callNative('silent', () => undefined, 100);
    const assertion = expect(pending).rejects.toThrow('silent timed out');
    await vi.advanceTimersByTimeAsync(100);
    await assertion;
  });

  it('reads getters with their receiver and survives failures', () => {
    const api = {
      value: 'model',
      getModel(this: { value: string }) {
        return this.value;
      },
      getBroken(): string {
        throw new Error('denied');
      },
      notAFunction: 'x',
    };
    expect(readNative(api, 'getModel')).toBe('model');
    expect(readNative(api, 'getBroken')).toBeUndefined();
    expect(console.error).toHaveBeenCalledWith(
      'Samsung API getBroken failed',
      'denied'
    );
    expect(
      readNative(api as Record<string, unknown>, 'notAFunction')
    ).toBeUndefined();
    expect(
      readNative(undefined as { getModel?(): string } | undefined, 'getModel')
    ).toBeUndefined();
  });

  it('parses the Tizen version from the user agent', () => {
    expect(
      getTizenVersion(
        'Mozilla/5.0 (SMART-TV; LINUX; Tizen 4.0) AppleWebKit/537.36'
      )
    ).toBe('4.0');
    expect(getTizenVersion('Mozilla/5.0 (Linux; Tizen/6.5)')).toBe('6.5');
    expect(getTizenVersion('Mozilla/5.0 (X11; Linux)')).toBeUndefined();
    expect(typeof (getTizenVersion() ?? '')).toBe('string');
  });

  describe('disableScreenSaver', () => {
    it('turns the screen saver off', () => {
      const setScreenSaver = vi.fn();
      vi.stubGlobal('webapis', {
        appcommon: {
          setScreenSaver,
          AppCommonScreenSaverState: { SCREEN_SAVER_OFF: 0 },
        },
      });
      disableScreenSaver();
      expect(setScreenSaver).toHaveBeenCalledWith(
        0,
        expect.any(Function),
        expect.any(Function)
      );
      setScreenSaver.mock.calls[0][1]();
      setScreenSaver.mock.calls[0][2]({ message: 'denied' });
      expect(console.error).toHaveBeenCalledWith(
        'Unable to disable the screen saver',
        'denied'
      );
    });

    it('logs synchronous failures', () => {
      vi.stubGlobal('webapis', {
        appcommon: {
          setScreenSaver: () => {
            throw new Error('no privilege');
          },
          AppCommonScreenSaverState: { SCREEN_SAVER_OFF: 0 },
        },
      });
      expect(() => disableScreenSaver()).not.toThrow();
      expect(console.error).toHaveBeenCalledWith(
        'Unable to disable the screen saver',
        'no privilege'
      );
    });

    it('does nothing without the API or the state constant', () => {
      expect(() => disableScreenSaver()).not.toThrow();
      const setScreenSaver = vi.fn();
      vi.stubGlobal('webapis', { appcommon: { setScreenSaver } });
      disableScreenSaver();
      expect(setScreenSaver).not.toHaveBeenCalled();
    });
  });
});

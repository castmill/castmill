import { expect } from 'chai';
import { afterEach, beforeEach, describe, it } from 'mocha';
import { useFakeTimers } from 'sinon';

import { startFrameLoop } from '../src/utils/frame-loop';

const globals = globalThis as any;

describe('startFrameLoop', () => {
  let originalRaf: unknown;
  let originalCancel: unknown;

  beforeEach(() => {
    originalRaf = globals.requestAnimationFrame;
    originalCancel = globals.cancelAnimationFrame;
  });

  afterEach(() => {
    globals.requestAnimationFrame = originalRaf;
    globals.cancelAnimationFrame = originalCancel;
  });

  it('runs once per animation frame until stopped', () => {
    const frames = new Map<number, () => void>();
    let nextId = 0;
    globals.requestAnimationFrame = (callback: () => void) => {
      frames.set(++nextId, callback);
      return nextId;
    };
    globals.cancelAnimationFrame = (id: number) => frames.delete(id);
    const runFrame = () => {
      const pending = [...frames.values()];
      frames.clear();
      pending.forEach((callback) => callback());
    };
    let calls = 0;

    const stop = startFrameLoop(() => calls++);
    expect(calls).to.equal(0);
    runFrame();
    runFrame();
    expect(calls).to.equal(2);

    stop();
    expect(frames.size).to.equal(0);
    runFrame();
    expect(calls).to.equal(2);
  });

  it('falls back to an interval without requestAnimationFrame', () => {
    globals.requestAnimationFrame = undefined;
    const clock = useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      let calls = 0;
      const stop = startFrameLoop(() => calls++);
      clock.tick(48);
      expect(calls).to.equal(3);
      stop();
      clock.tick(48);
      expect(calls).to.equal(3);
    } finally {
      clock.restore();
    }
  });
});

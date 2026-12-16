import { expect } from 'chai';
import { afterEach, beforeEach, describe, it } from 'mocha';
// @ts-ignore jsdom is hoisted from other workspaces without type declarations.
import { JSDOM } from 'jsdom';
import { firstValueFrom, NEVER } from 'rxjs';
import { useFakeTimers } from 'sinon';
import { TemplateWidget, tickClock } from '../dist/index.js';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('active-only paginated lists', () => {
  const globals = globalThis as any;
  const saved: Record<string, unknown> = {};
  const keys = [
    'window',
    'document',
    'Node',
    'HTMLElement',
    'Element',
    'MutationObserver',
    'ResizeObserver',
    'getComputedStyle',
    'requestAnimationFrame',
    'cancelAnimationFrame',
  ];
  let dom: any;
  let widget: TemplateWidget | undefined;
  let clock: ReturnType<typeof useFakeTimers> | undefined;
  let loaded = 0;
  let peak = 0;
  let originalNow: (() => number) | undefined;
  const plays: number[] = [];

  beforeEach(() => {
    dom = new JSDOM('<!doctype html><div id="root"></div>', {
      pretendToBeVisual: true,
    });
    keys.forEach((key) => {
      saved[key] = globals[key];
      globals[key] = key === 'window' ? dom.window : dom.window[key];
    });
    globals.requestAnimationFrame = dom.window.requestAnimationFrame.bind(
      dom.window
    );
    globals.cancelAnimationFrame = dom.window.cancelAnimationFrame.bind(
      dom.window
    );
    loaded = peak = 0;
    plays.length = 0;
  });

  afterEach(async () => {
    widget?.stop();
    await widget?.unload();
    widget = undefined;
    if (originalNow) {
      Date.now = originalNow;
      originalNow = undefined;
    }
    clock?.restore();
    clock = undefined;
    dom.window.close();
    keys.forEach((key) => {
      globals[key] = saved[key];
    });
  });

  async function show(
    entries: unknown[],
    options: Record<string, unknown> = {},
    getMedia: (url: string) => Promise<string> = async (url) => url,
    textAnimations?: any[],
    withPlaybackController = true,
    configureVideo?: (video: HTMLVideoElement) => void,
    widgetOptions: Record<string, unknown> = {}
  ) {
    widget = new TemplateWidget({ getMedia } as any, {
      widget: {
        name: 'posts',
        template: {
          type: 'paginated-list',
          name: 'posts',
          opts: {
            activeOnly: true,
            pageSize: 1,
            pageDuration: 5,
            items: { key: 'data.entries', default: [] },
            ...options,
          },
          style: { width: '100%', height: '100%' },
          component: {
            type: 'group',
            name: 'post',
            components: [
              {
                type: 'text',
                name: 'message',
                opts: { text: { key: '$.message' } },
                animations: textAnimations,
              },
              {
                type: 'video',
                name: 'clip',
                when: { key: '$.video' },
                opts: {
                  url: { key: '$.video' },
                  size: 'contain',
                  muted: true,
                  loop: true,
                },
              },
            ],
          },
        },
      } as any,
      config: { options: widgetOptions, data: { entries } } as any,
      globals: {
        target: 'poster',
        createVideoPlaybackController: (video: HTMLVideoElement) => {
          Object.defineProperty(video, 'readyState', { get: () => 4 });
          Object.defineProperty(video, 'duration', {
            configurable: true,
            get: () => 2,
          });
          configureVideo?.(video);
          if (!withPlaybackController) {
            return undefined as any;
          }
          peak = Math.max(peak, ++loaded);
          return {
            play: (offset: number) => plays.push(offset),
            pause: () => {},
            seek: () => {},
            dispose: () => {
              loaded--;
            },
          };
        },
      },
    });
    await firstValueFrom(
      widget.show(dom.window.document.getElementById('root'), 0)
    );
    await flush();
    return widget;
  }

  const text = () =>
    dom.window.document.querySelector('[data-name="message"]')?.textContent;
  const posts = Array.from({ length: 10 }, (_, i) => ({
    message: `Post ${i}`,
    video: `https://example.test/${i}.mp4`,
  }));

  it('mounts one video out of ten and reports a finite full-cycle duration', async () => {
    const current = await show(posts);
    expect(text()).to.equal('Post 0');
    expect(dom.window.document.querySelectorAll('video')).to.have.length(1);
    expect(loaded).to.equal(1);
    expect(dom.window.document.querySelector('video').muted).to.equal(true);
    expect(dom.window.document.querySelector('video').loop).to.equal(true);
    expect(current.duration()).to.equal(50000);
  });

  it('seeks to the correct page and local video offset, and disposes the previous decoder', async () => {
    const current = await show(posts);
    current.seek(17000);
    await flush();
    expect(text()).to.equal('Post 3');
    current.play(NEVER);
    await flush();
    expect(plays[plays.length - 1]).to.be.within(0, 100);
    expect(peak).to.equal(1);
    current.stop();
    current.seek(11000);
    await flush();
    current.play(NEVER);
    await flush();
    expect(text()).to.equal('Post 2');
    expect(plays[plays.length - 1]).to.be.within(1000, 1100);
    expect(peak).to.equal(1);
  });

  it('keeps pages mounted when a clock-dependent list resolves to the same items', async () => {
    let now = new Date(2026, 0, 1, 10, 0).getTime();
    originalNow = Date.now;
    Date.now = () => now;
    tickClock();
    const current = await show(
      posts.map((post) => ({ ...post, end: '2099-12-31T23:59:00' })),
      {
        items: {
          list: {
            key: 'data.entries',
            where: [{ key: '$.end', gte: '@now' }],
          },
        },
      }
    );
    const video = dom.window.document.querySelector('video');
    now += 60_000;
    tickClock();
    await flush();
    expect(dom.window.document.querySelector('video')).to.equal(video);
    expect(loaded).to.equal(1);
    expect(peak).to.equal(1);
    expect(text()).to.equal('Post 0');
    current.stop();
  });

  it('clears auto-duration measurements when the page contents change', async () => {
    let now = new Date(2026, 0, 1, 10, 0).getTime();
    originalNow = Date.now;
    Date.now = () => now;
    tickClock();
    const entries = [
      { ...posts[0], start: '2026-01-01T09:00:00', end: '2026-01-01T11:00:00' },
      { ...posts[1], start: '2026-01-01T09:00:00', end: '2026-01-01T11:00:00' },
      { ...posts[2], start: '2026-01-01T09:00:00', end: '2026-01-01T10:01:00' },
      { ...posts[3], start: '2026-01-01T10:01:00', end: '2026-01-01T11:00:00' },
    ];
    const current = await show(
      entries,
      {
        pageDuration: 'auto',
        items: {
          list: {
            key: 'data.entries',
            where: [
              { key: '$.start', lte: '@now' },
              { key: '$.end', gte: '@now' },
            ],
          },
        },
      },
      undefined,
      undefined,
      true,
      (video) => {
        Object.defineProperty(video, 'duration', {
          configurable: true,
          get: () => (video.src.endsWith('/2.mp4') ? 10 : 2),
        });
      }
    );

    current.seek(4500);
    await flush();
    expect(text()).to.equal('Post 2');
    expect(current.duration()).to.equal(18000);

    now += 120_000;
    tickClock();
    await flush();

    expect(current.duration()).to.equal(6000);
  });

  it('preserves local elapsed time for pages with repeating children', async () => {
    const current = await show(
      posts.slice(0, 1),
      { pageDuration: 10 },
      undefined,
      [
        {
          init: { repeat: -1 },
          keyframes: [{ to: { x: 1, duration: 3 } }],
        },
      ]
    );
    current.seek(5000);
    current.play(NEVER);
    await flush();
    expect(plays[plays.length - 1]).to.be.within(1000, 1100);
  });

  it('releases the outgoing video source when no playback controller exists', async () => {
    const calls: string[] = [];
    const current = await show(
      posts.slice(0, 2),
      {},
      undefined,
      undefined,
      false,
      (video) => {
        video.pause = () => calls.push('pause');
        video.load = () => {
          calls.push('load');
          expect(video.getAttribute('src')).to.equal(null);
        };
      }
    );
    const outgoing = dom.window.document.querySelector('video');
    expect(outgoing.getAttribute('src')).to.contain('/0.mp4');
    current.seek(5000);
    await flush();
    expect(dom.window.document.querySelector('video')).not.to.equal(outgoing);
    expect(outgoing.getAttribute('src')).to.equal(null);
    expect(calls).to.include('load');
    expect(calls.indexOf('pause')).to.be.lessThan(calls.indexOf('load'));
  });

  it('advances, loops, pauses and resumes without mounting hidden posts', async () => {
    const current = await show(posts.slice(0, 2));
    clock = useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    current.play(NEVER);
    const playCount = plays.length;
    await clock.tickAsync(2300);
    expect(plays.length).to.equal(playCount);
    expect(text()).to.equal('Post 0');
    await clock.tickAsync(2800);
    expect(text()).to.equal('Post 1');
    expect(peak).to.equal(1);
    current.stop();
    await clock.tickAsync(6000);
    expect(text()).to.equal('Post 1');
    current.seek(9900);
    current.play(NEVER);
    await clock.tickAsync(200);
    expect(text()).to.equal('Post 0');
    expect(peak).to.equal(1);
    current.stop();
    await current.unload();
    expect(loaded).to.equal(0);
    expect(clock.countTimers()).to.equal(0);
  });

  it('handles empty, text-only and single-post lists', async () => {
    const empty = await show([]);
    expect(dom.window.document.querySelector('video')).to.equal(null);
    await empty.unload();
    const current = await show([{ message: 'Text only' }], { pageDuration: 0 });
    expect(text()).to.equal('Text only');
    expect(current.duration()).to.equal(10000);
    current.seek(20000);
    expect(text()).to.equal('Text only');
    expect(loaded).to.equal(0);
  });

  it('can seek past a still-loading post without acquiring its decoder later', async () => {
    let resolveFirst: ((url: string) => void) | undefined;
    const getMedia = async (url: string) =>
      url.endsWith('/0.mp4')
        ? new Promise<string>((resolve) => {
            resolveFirst = resolve;
          })
        : url;
    const original = posts[0].video;
    const current = await show([{ message: 'Intro' }, ...posts], {}, getMedia);
    current.seek(5000);
    await flush();
    expect(loaded).to.equal(0);
    current.seek(12000);
    await flush();
    expect(text()).to.equal('Post 1');
    expect(loaded).to.equal(1);
    resolveFirst!(original);
    await flush();
    expect(loaded).to.equal(1);
    expect(peak).to.equal(1);
  });
  const pages = () =>
    Array.from(
      dom.window.document.querySelectorAll(
        '[data-component="paginated-list"] > div > div'
      )
    ) as HTMLElement[];
  const notes = Array.from({ length: 3 }, (_, i) => ({ message: `Note ${i}` }));
  const resumable = (widgetOptions: Record<string, unknown>) =>
    show(
      notes,
      { resume: true },
      undefined,
      undefined,
      true,
      undefined,
      widgetOptions
    );

  it('makes each page last as long as its content with pageDuration auto', async () => {
    const current = await show([posts[0], { message: 'Text only' }, posts[1]], {
      pageDuration: 'auto',
    });
    // The first page is measured (a 2s video); the rest are estimated.
    expect(current.duration()).to.equal(6000);
    current.seek(2500);
    await flush();
    expect(text()).to.equal('Text only');
    // Static content falls back to 10s; the last page is now estimated from
    // the average of both.
    expect(current.duration()).to.equal(18000);
    current.seek(12500);
    await flush();
    expect(text()).to.equal('Post 1');
    expect(peak).to.equal(1);
  });

  it('preserves a measured seek position when playback resumes', async () => {
    const current = await show(
      posts.slice(0, 3),
      { pageDuration: 'auto' },
      undefined,
      undefined,
      true,
      (video) => {
        Object.defineProperty(video, 'duration', {
          configurable: true,
          get: () => (video.src.endsWith('/2.mp4') ? 10 : 2),
        });
      }
    );

    current.seek(4500);
    await flush();
    expect(text()).to.equal('Post 2');
    expect(current.duration()).to.equal(18000);

    current.play(NEVER);
    await flush();
    expect(text()).to.equal('Post 2');
  });

  it('drops the measured position shift on an explicit seek', async () => {
    const current = await show(
      posts.slice(0, 3),
      { pageDuration: 'auto' },
      undefined,
      undefined,
      true,
      (video) => {
        Object.defineProperty(video, 'duration', {
          configurable: true,
          get: () => (video.src.endsWith('/2.mp4') ? 10 : 2),
        });
      }
    );

    current.seek(4500);
    await flush();
    expect(text()).to.equal('Post 2');

    current.seek(0);
    await flush();
    expect(text()).to.equal('Post 0');
    current.seek(2500);
    await flush();
    expect(text()).to.equal('Post 1');
  });

  it('updates its duration when a bound page duration changes', async () => {
    let now = new Date(2026, 0, 1, 10, 0).getTime();
    originalNow = Date.now;
    Date.now = () => now;
    tickClock();
    const current = await show(posts.slice(0, 2), {
      pageDuration: {
        // oxlint-disable-next-line unicorn/no-thenable -- `cond.then` binding
        cond: { key: '@now', gte: now + 60_000, then: 10, else: 5 },
      },
    });
    const video = dom.window.document.querySelector('video');
    expect(current.duration()).to.equal(10000);

    now += 60_000;
    tickClock();
    await flush();

    expect(current.duration()).to.equal(20000);
    expect(dom.window.document.querySelector('video')).to.equal(video);
  });

  it('keeps the current page while auto durations are measured during playback', async () => {
    const current = await show([{ message: 'Intro' }, ...posts.slice(0, 2)], {
      pageDuration: 'auto',
    });
    clock = useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    current.play(NEVER);
    await clock.tickAsync(9000);
    expect(text()).to.equal('Intro');
    await clock.tickAsync(1100);
    await flush();
    expect(text()).to.equal('Post 0');
    // Post 0 measured 2s instead of the 10s estimate: it ends 2s later.
    await clock.tickAsync(1500);
    expect(text()).to.equal('Post 0');
    await clock.tickAsync(600);
    expect(text()).to.equal('Post 1');
  });

  it('keeps an unready auto-duration page mounted and extends its playlist slot', async () => {
    const current = await show(
      posts.slice(0, 3),
      { pageDuration: 'auto' },
      (url) =>
        url.endsWith('/1.mp4')
          ? new Promise<string>(() => {})
          : Promise.resolve(url),
      undefined,
      true
    );
    clock = useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const estimatedDuration = current.duration();
    current.play(NEVER);

    await clock.tickAsync(2200);
    await flush();
    expect(text()).to.equal('Post 1');
    const [waiting] = current.samplePlayback();
    expect(waiting.label).to.equal('Page 2/3 waiting (1 mounted)');
    expect(waiting.deadline).to.be.greaterThan(Date.now());

    await clock.tickAsync(2500);
    await flush();
    expect(text()).to.equal('Post 1');
    expect(current.duration()).to.be.greaterThan(estimatedDuration + 2000);
    expect(current.samplePlayback()[0].deadline).to.equal(waiting.deadline);
    current.stop();
    expect(current.samplePlayback()[0]).to.deep.include({
      pending: 'Page 2/3 awaiting children',
      deadline: undefined,
    });
  });

  [false, true].forEach((resume) => {
    it(`resets readiness delay on a fresh ${resume ? 'resumable' : 'non-resumable'} play`, async () => {
      const current = await show(
        posts.slice(0, 3),
        { pageDuration: 'auto', resume },
        (url) =>
          url.endsWith('/1.mp4')
            ? new Promise<string>(() => {})
            : Promise.resolve(url),
        undefined,
        true,
        undefined,
        { list: `readiness-restart-${resume}` }
      );
      clock = useFakeTimers({
        toFake: ['Date', 'setInterval', 'clearInterval'],
      });
      const estimatedDuration = current.duration();
      current.play(NEVER);

      await clock.tickAsync(4700);
      expect(current.duration()).to.be.greaterThan(estimatedDuration + 2000);

      current.stop();
      current.seek(0);
      current.play(NEVER);
      await flush();
      expect(current.duration()).to.be.closeTo(estimatedDuration, 1);

      await clock.tickAsync(resume ? 1000 : 3200);
      expect(current.duration()).to.be.greaterThan(estimatedDuration);
      current.stop();
      current.seek(2000);
      current.play(NEVER);
      await flush();
      expect(current.duration()).to.be.greaterThan(estimatedDuration);
    });
  });

  it('records the next page when playback stops exactly at its boundary', async () => {
    const current = await show(
      notes,
      { pageDuration: 5, resume: true },
      undefined,
      undefined,
      true,
      undefined,
      { list: 'resume-boundary' }
    );
    clock = useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    current.play(NEVER);
    await clock.tickAsync(10_000);
    current.stop();
    current.seek(0);
    current.play(NEVER);
    await flush();

    expect(text()).to.equal('Note 2');
  });

  it('continues with the interrupted page on the next play when resuming', async () => {
    const key = { list: 'resume-interrupted' };
    let current = await resumable(key);
    clock = useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    current.play(NEVER);
    await clock.tickAsync(6000);
    expect(text()).to.equal('Note 1');
    current.stop();
    await current.unload();
    clock.restore();
    clock = undefined;

    current = await resumable(key);
    expect(text()).to.equal('Note 1');
    // A different list does not share the position.
    await current.unload();
    await resumable({ list: 'other' });
    expect(text()).to.equal('Note 0');
  });

  it('moves past a page that took a whole play when resuming', async () => {
    const key = { list: 'resume-long' };
    let current = await resumable(key);
    current.play(NEVER);
    current.stop();
    await current.unload();
    current = await resumable(key);
    expect(text()).to.equal('Note 1');
    clock = useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    // Pausing and playing again at the same position is the same play.
    current.play(NEVER);
    await clock.tickAsync(100);
    current.stop();
    current.seek(100);
    current.play(NEVER);
    await clock.tickAsync(1000);
    expect(text()).to.equal('Note 1');
    // A new play from the start of a still-mounted list resumes as well.
    current.stop();
    current.seek(0);
    current.play(NEVER);
    await clock.tickAsync(100);
    expect(text()).to.equal('Note 2');
    await clock.tickAsync(1000);
    current.stop();
    current.seek(0);
    current.play(NEVER);
    await clock.tickAsync(100);
    expect(text()).to.equal('Note 0');
  });

  it('preloads the next page and slides it in', async () => {
    const current = await show(notes.slice(0, 2), {
      transition: 'slide-left',
      transitionDuration: 30,
    });
    clock = useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    current.play(NEVER);
    await clock.tickAsync(1000);
    expect(pages().length).to.equal(1);
    await clock.tickAsync(1500);
    // Mounted ahead of time, but hidden.
    expect(pages().length).to.equal(2);
    expect(pages()[1].style.visibility).to.equal('hidden');
    await clock.tickAsync(2600);
    expect(pages().length).to.equal(2);
    expect(pages()[1].style.visibility).to.equal('');
    expect(pages()[0].style.transform).to.contain('translate');
    expect(pages()[1].style.transform).to.contain('translate');
  });

  it('fades the current page out before its time is up', async () => {
    const current = await show(notes.slice(0, 2), {
      transition: 'fade',
      transitionDuration: 5,
    });
    clock = useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    current.play(NEVER);
    await clock.tickAsync(2500);
    expect(pages()[0].style.opacity).to.equal('');
    // Within the last 2s (the fade-out share) of its time.
    await clock.tickAsync(1000);
    expect(pages()[0].style.opacity).to.not.equal('');
    expect(pages()[1].style.visibility).to.equal('hidden');
    await clock.tickAsync(1600);
    expect(pages().length).to.equal(2);
    expect(pages()[1].style.visibility).to.equal('');
    expect(pages()[1].style.opacity).to.equal('0');
    expect(pages()[0].style.transform || '').to.not.contain('translate');
    expect(pages()[1].style.transform || '').to.not.contain('translate');
  });

  it('keeps the current page up while the next one is still loading', async () => {
    const current = await show(
      posts.slice(0, 2),
      { transition: 'fade', transitionDuration: 5 },
      (url) =>
        url.endsWith('/1.mp4')
          ? new Promise<string>(() => {})
          : Promise.resolve(url)
    );
    clock = useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    current.play(NEVER);
    await clock.tickAsync(3500);
    expect(pages().length).to.equal(2);
    expect(pages()[0].style.opacity).to.equal('');
  });

  it('holds a fixed-duration list on a slide until its page is ready', async () => {
    let release: (url: string) => void = () => {};
    const current = await show(
      posts.slice(0, 3),
      { transition: 'fade', transitionDuration: 1 },
      (url) =>
        url.endsWith('/1.mp4')
          ? new Promise<string>((resolve) => (release = resolve))
          : Promise.resolve(url)
    );
    clock = useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const scheduled = current.duration();
    current.play(NEVER);

    // Past the second page's time: the first stays up, and the third waits.
    await clock.tickAsync(10500);
    await flush();
    const shown = () =>
      pages()
        .filter((page) => page.style.visibility !== 'hidden')
        .map((page) => page.textContent);
    expect(shown()).to.deep.equal(['Post 0']);
    expect(current.duration()).to.be.greaterThan(scheduled + 5000);

    release('https://example.test/1.mp4');
    await flush();
    await clock.tickAsync(100);
    await flush();
    // The fade to the second page runs (GSAP keeps its own time).
    expect(shown()).to.deep.equal(['Post 0', 'Post 1']);
  });

  it('fades back to the first page when a sole playlist item loops', async () => {
    const current = await show(notes.slice(0, 2), {
      transition: 'fade',
      transitionDuration: 5,
    });
    clock = useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    current.seek(9000);
    current.play(NEVER);
    await clock.tickAsync(950);
    expect(pages()[0].textContent).to.contain('Note 1');
    // The playlist restarts its only item.
    current.stop();
    current.seek(0);
    current.play(NEVER);
    await clock.tickAsync(100);
    expect(pages().length).to.equal(2);
    expect(pages()[0].textContent).to.contain('Note 1');
    expect(pages()[1].textContent).to.contain('Note 0');
    expect(pages()[1].style.visibility).to.equal('');
    expect(pages()[1].style.opacity).to.equal('0');
  });

  it('unmounts an unrelated preloaded page when a loop continues', async () => {
    const current = await show(notes.slice(0, 3), {
      transition: 'fade',
      transitionDuration: 5,
    });
    clock = useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    current.seek(9000);
    current.play(NEVER);
    await clock.tickAsync(950);
    // Page 2 is preloaded.
    expect(pages().length).to.equal(2);
    current.stop();
    current.seek(0);
    current.play(NEVER);
    await clock.tickAsync(100);
    expect(pages().length).to.equal(2);
    expect(pages()[0].textContent).to.contain('Note 1');
    expect(pages()[1].textContent).to.contain('Note 0');
  });

  it('cuts to the page when a paused seek is not played on', async () => {
    const current = await show(notes.slice(0, 2), {
      transition: 'fade',
      transitionDuration: 5,
    });
    clock = useFakeTimers({
      toFake: [
        'Date',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    });
    current.seek(9000);
    current.play(NEVER);
    await clock.tickAsync(950);
    current.stop();
    current.seek(0);
    await clock.tickAsync(100);
    // Within the time a playlist takes to play on, the transition is kept.
    expect(pages().length).to.equal(2);
    await clock.tickAsync(1000);
    expect(pages().length).to.equal(1);
    expect(text()).to.equal('Note 0');
    expect(pages()[0].style.opacity).to.equal('');
  });

  it('cuts to a page when seeking long after a pause', async () => {
    const current = await show(notes.slice(0, 2), {
      transition: 'fade',
      transitionDuration: 5,
    });
    clock = useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    current.play(NEVER);
    await clock.tickAsync(9950);
    current.stop();
    await clock.tickAsync(5000);
    current.seek(0);
    await flush();
    expect(pages().length).to.equal(1);
    expect(text()).to.equal('Note 0');
    expect(pages()[0].style.opacity).to.equal('');
  });

  it('cuts to the preloaded page without a transition duration', async () => {
    const current = await show(notes.slice(0, 2), {
      transition: 'slide-left',
      transitionDuration: 0,
    });
    clock = useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    current.play(NEVER);
    await clock.tickAsync(2500);
    expect(pages().length).to.equal(2);
    await clock.tickAsync(2600);
    expect(pages().length).to.equal(1);
    expect(pages()[0].style.visibility).to.equal('');
    expect(text()).to.equal('Note 1');
  });

  it('cuts to the page when seeking during a slide', async () => {
    const current = await show(notes.slice(0, 2), {
      transition: 'slide-left',
      transitionDuration: 5,
    });
    clock = useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    current.play(NEVER);
    await clock.tickAsync(5200);
    expect(pages().length).to.equal(2);
    current.stop();
    // Later than a playlist continuing the item.
    await clock.tickAsync(2000);
    current.seek(5200);
    await flush();
    expect(pages().length).to.equal(1);
    expect(text()).to.equal('Note 1');
    expect(pages()[0].style.transform || '').to.not.contain('translate');
  });
});

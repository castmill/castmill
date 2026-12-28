import { expect } from 'chai';
import { afterEach, beforeEach, describe, it } from 'mocha';
// @ts-ignore jsdom is hoisted from other workspaces without type declarations.
import { JSDOM } from 'jsdom';
import {
  BehaviorSubject,
  Observable,
  Subject,
  Subscription,
  firstValueFrom,
  of,
} from 'rxjs';
import { filter, switchMap, take, tap } from 'rxjs/operators';
import { SinonFakeTimers, spy, useFakeTimers } from 'sinon';

import {
  BLOCKED_ITEM_SKIP_MS,
  Layer,
  Player,
  Playlist,
  Renderer,
  TemplateWidget,
  timer,
} from '../dist/index.js';

const TICK_MS = 100;
const BLOCK = {
  category: 'playback' as const,
  code: 'video-decoder-limit',
  error: new Error('blocked'),
};

interface FakeLayer {
  name: string;
  blocked: BehaviorSubject<typeof BLOCK | undefined>;
  readiness: BehaviorSubject<typeof BLOCK | undefined>;
  reportError: ReturnType<typeof spy>;
  duration: () => number;
  setDuration: (value: number) => void;
  blocked$: () => Observable<typeof BLOCK | undefined>;
  readiness$: () => Observable<typeof BLOCK | undefined>;
  debugInfo: {};
}

const fakeLayer = (name: string, duration: number): FakeLayer => {
  const blocked = new BehaviorSubject<typeof BLOCK | undefined>(undefined);
  const readiness = new BehaviorSubject<typeof BLOCK | undefined>(undefined);
  let length = duration;
  return {
    name,
    blocked,
    readiness,
    reportError: spy(),
    duration: () => length,
    setDuration: (value) => {
      length = value;
    },
    blocked$: () => blocked,
    readiness$: () => readiness,
    debugInfo: {},
  };
};

interface Played {
  name: string;
  at: number;
  elapsed: number[];
}

describe('Playlist skipping of blocked items', () => {
  let clock: SinonFakeTimers;
  let timer$: Subject<number>;
  let value: number;
  let played: Played[];
  let blank: ReturnType<typeof spy>;
  let renderer: Renderer;
  let subscription: Subscription | undefined;

  beforeEach(() => {
    clock = useFakeTimers({ now: 0 });
    timer$ = new Subject<number>();
    value = 0;
    played = [];
    blank = spy();
    // Like the real renderer, a blocked layer is not shown before it can
    // play; it then plays for as long as its timer runs.
    renderer = {
      play: (layer: FakeLayer, layerTimer$: Observable<number>) =>
        layer.blocked.pipe(
          filter((block) => !block),
          take(1),
          switchMap(() => {
            const entry: Played = {
              name: layer.name,
              at: Date.now(),
              elapsed: [],
            };
            played.push(entry);
            return layerTimer$.pipe(
              tap((elapsed) => entry.elapsed.push(elapsed))
            );
          })
        ),
      blank,
    } as unknown as Renderer;
  });

  afterEach(() => {
    subscription?.unsubscribe();
    subscription = undefined;
    clock.restore();
  });

  const run = (ms: number) => {
    for (let elapsed = 0; elapsed < ms; elapsed += TICK_MS) {
      clock.tick(TICK_MS);
      value += TICK_MS;
      timer$.next(value);
    }
  };

  const start = (layers: FakeLayer[], loop = true) => {
    const playlist = new Playlist('zone', {} as any);
    layers.forEach((layer) => playlist.add(layer as unknown as Layer));
    subscription = playlist.play(renderer, timer$, { loop }).subscribe();
    timer$.next(value);
    return playlist;
  };

  const names = () => played.map((entry) => entry.name);

  it('skips an item blocked for the skip delay and starts the next at once', () => {
    const a = fakeLayer('a', 5000);
    const b = fakeLayer('b', 3000);
    a.blocked.next(BLOCK);
    start([a, b]);

    run(BLOCKED_ITEM_SKIP_MS - TICK_MS);
    expect(played).to.deep.equal([]);
    expect(a.reportError.called).to.equal(false);

    run(TICK_MS);
    expect(a.reportError.calledOnceWithExactly(BLOCK)).to.equal(true);
    expect(names()).to.deep.equal(['b']);
    expect(played[0].at).to.equal(BLOCKED_ITEM_SKIP_MS);

    // The next item keeps its full slot.
    run(3000);
    expect(played[0].elapsed[0]).to.be.at.most(TICK_MS);
    expect(played[0].elapsed[played[0].elapsed.length - 1]).to.be.at.least(
      3000 - TICK_MS
    );
    expect(blank.called).to.equal(false);
  });

  it('tries a skipped item again on its next turn', () => {
    const a = fakeLayer('a', 2000);
    const b = fakeLayer('b', 2000);
    a.blocked.next(BLOCK);
    start([a, b]);

    run(BLOCKED_ITEM_SKIP_MS + 2000);
    expect(names()).to.deep.equal(['b']);
    // a is blocked again: another report and skip, but no empty zone since b
    // could play in between.
    run(BLOCKED_ITEM_SKIP_MS);
    expect(a.reportError.callCount).to.equal(2);
    expect(names()).to.deep.equal(['b', 'b']);
    expect(blank.called).to.equal(false);

    a.blocked.next(undefined);
    run(2000);
    expect(names()).to.deep.equal(['b', 'b', 'a']);
  });

  it('holds the clock while an item is briefly blocked instead of skipping', () => {
    const a = fakeLayer('a', 3000);
    const b = fakeLayer('b', 3000);
    a.blocked.next(BLOCK);
    start([a, b]);

    run(BLOCKED_ITEM_SKIP_MS / 2);
    a.blocked.next(undefined);
    run(3000 - TICK_MS);

    expect(a.reportError.called).to.equal(false);
    expect(names()).to.deep.equal(['a']);
    expect(played[0].elapsed[0]).to.be.at.most(TICK_MS);
    expect(played[0].elapsed[played[0].elapsed.length - 1]).to.be.at.least(
      3000 - 2 * TICK_MS
    );
    run(2 * TICK_MS);
    expect(names()).to.deep.equal(['a', 'b']);
  });

  it('keeps playlist time continuous when a skipped slot is followed by a duration shrink', () => {
    const a = fakeLayer('a', 5000);
    const b = fakeLayer('b', 20000);
    a.blocked.next(BLOCK);
    const playlist = new Playlist('zone', {} as any);
    [a, b].forEach((layer) => playlist.add(layer as unknown as Layer));
    subscription = playlist
      .play(
        renderer,
        timer(0, 0, TICK_MS, () => playlist.duration()),
        { loop: true }
      )
      .subscribe();

    clock.tick(18_000);
    expect(playlist.time).to.be.within(21_900, 22_100);

    b.setDuration(10_000);
    clock.tick(TICK_MS);

    expect(playlist.time).to.be.within(7100, 7300);
  });

  it('holds finite parent playback for nested readiness without skipping', () => {
    const a = fakeLayer('a', 5000);
    a.readiness.next(BLOCK);
    const playlist = start([a], false);

    run(3 * BLOCKED_ITEM_SKIP_MS);

    expect(playlist.time).to.equal(0);
    expect(a.reportError.called).to.equal(false);
    expect(names()).to.deep.equal(['a']);

    a.readiness.next(undefined);
    run(1000);

    expect(playlist.time).to.be.greaterThan(0);
    expect(a.reportError.called).to.equal(false);
  });

  it('only starts the skip delay once a preloading item becomes current', () => {
    const a = fakeLayer('a', 3000);
    const b = fakeLayer('b', 3000);
    start([a, b]);
    b.blocked.next(BLOCK);

    run(3000);
    expect(b.reportError.called).to.equal(false);
    run(BLOCKED_ITEM_SKIP_MS - TICK_MS);
    expect(b.reportError.called).to.equal(false);
    run(TICK_MS);
    expect(b.reportError.calledOnce).to.equal(true);
    expect(names()).to.deep.equal(['a', 'a']);
  });

  it('waits with an empty area when every item is blocked', () => {
    const a = fakeLayer('a', 3000);
    const b = fakeLayer('b', 3000);
    a.blocked.next(BLOCK);
    b.blocked.next(BLOCK);
    start([a, b]);

    run(2 * BLOCKED_ITEM_SKIP_MS);
    expect(a.reportError.calledOnce).to.equal(true);
    expect(b.reportError.calledOnce).to.equal(true);
    expect(blank.calledOnceWithExactly(b)).to.equal(true);

    // No more skipping back and forth while waiting.
    run(10_000);
    expect(a.reportError.calledOnce).to.equal(true);
    expect(b.reportError.calledOnce).to.equal(true);
    expect(played).to.deep.equal([]);

    // The waiting item plays from its beginning, for its full slot.
    b.blocked.next(undefined);
    run(3000);
    expect(names()).to.deep.equal(['b']);
    expect(played[0].elapsed[0]).to.be.at.most(TICK_MS);
    expect(played[0].elapsed[played[0].elapsed.length - 1]).to.be.at.least(
      3000 - TICK_MS
    );
  });

  it('skips a recovered item again when it is blocked later', () => {
    const a = fakeLayer('a', 3000);
    const b = fakeLayer('b', 3000);
    a.blocked.next(BLOCK);
    b.blocked.next(BLOCK);
    start([a, b]);

    run(2 * BLOCKED_ITEM_SKIP_MS);
    expect(blank.calledOnceWithExactly(b)).to.equal(true);

    b.blocked.next(undefined);
    run(1000);
    expect(names()).to.deep.equal(['b']);

    // b fails again while a has recovered: b is skipped instead of holding.
    a.blocked.next(undefined);
    b.blocked.next(BLOCK);
    run(BLOCKED_ITEM_SKIP_MS + TICK_MS);
    expect(b.reportError.calledTwice).to.equal(true);
    expect(names()).to.deep.equal(['b', 'a']);
  });

  it('waits for a single blocked item without skipping it', () => {
    const a = fakeLayer('a', 3000);
    a.blocked.next(BLOCK);
    const playlist = start([a]);

    run(BLOCKED_ITEM_SKIP_MS - TICK_MS);
    expect(playlist.waitingForPlayableItem).to.equal(false);
    run(4 * BLOCKED_ITEM_SKIP_MS);
    expect(a.reportError.calledOnce).to.equal(true);
    expect(blank.calledOnceWithExactly(a)).to.equal(true);
    // The player may restart with layers queued after the running ones.
    expect(playlist.waitingForPlayableItem).to.equal(true);

    a.blocked.next(undefined);
    run(TICK_MS);
    expect(playlist.waitingForPlayableItem).to.equal(false);
    expect(names()).to.deep.equal(['a']);
    expect(played[0].elapsed[0]).to.be.at.most(TICK_MS);
  });

  it('keeps the start offset of an item blocked before the first tick', () => {
    const a = fakeLayer('a', 5000);
    const b = fakeLayer('b', 5000);
    b.blocked.next(BLOCK);
    const playlist = new Playlist('zone', {} as any);
    [a, b].forEach((layer) => playlist.add(layer as unknown as Layer));
    playlist.time = 7000;
    value = 7000;
    subscription = playlist.play(renderer, timer$, { loop: true }).subscribe();
    timer$.next(value);

    run(3 * TICK_MS);
    b.blocked.next(undefined);
    run(3 * TICK_MS);

    expect(names()).to.deep.equal(['b']);
    expect(played[0].elapsed[0]).to.be.at.least(2000);
    expect(playlist.time).to.be.at.least(7000);
  });

  it('restarts from the original schedule on a new play call', () => {
    const a = fakeLayer('a', 3000);
    const b = fakeLayer('b', 3000);
    a.blocked.next(BLOCK);
    const playlist = start([a, b]);
    run(BLOCKED_ITEM_SKIP_MS + TICK_MS);
    expect(names()).to.deep.equal(['b']);

    subscription!.unsubscribe();
    a.blocked.next(undefined);
    playlist.time = 0;
    value = 0;
    subscription = playlist.play(renderer, timer$, { loop: true }).subscribe();
    timer$.next(value);
    run(TICK_MS);

    expect(names()).to.deep.equal(['b', 'a']);
    expect(played[1].elapsed[0]).to.be.at.most(TICK_MS);
  });

  describe('with a looping player and edited layers', () => {
    const seekable = (name: string, duration: number) => ({
      ...fakeLayer(name, duration),
      seek: () => of([0, duration]),
    });

    const startPlayer = (layers: ReturnType<typeof seekable>[]) => {
      const playlist = new Playlist('zone', {} as any);
      layers.forEach((layer) => playlist.add(layer as unknown as Layer));
      const player = new Player(playlist, renderer);
      player.play({ loop: true });
      return { playlist, player };
    };

    it('moves on to a shorter layer that replaced the running one', () => {
      const a = seekable('a', 10000);
      const { playlist, player } = startPlayer([a]);
      try {
        clock.tick(3000);
        playlist.remove(a as unknown as Layer);
        playlist.add(seekable('c', 7000) as unknown as Layer);
        clock.tick(7500);

        expect(names()).to.deep.equal(['a', 'c']);
        expect(played[1].at).to.be.within(10000, 10000 + 2 * TICK_MS);
      } finally {
        player.stop();
      }
    });

    it('keeps playlist time moving forward after holds and an unequal append', () => {
      const a = seekable('a', 10000);
      const { playlist, player } = startPlayer([a]);
      const times: number[] = [];
      try {
        clock.tick(1000);
        playlist.add(seekable('b', 2000) as unknown as Layer);
        // Holds shorter than the skip delay: the clock falls 2.7 s behind
        // the timer, which then wraps at 12 s before the snapshot ends.
        for (let i = 0; i < 3; i++) {
          a.blocked.next(BLOCK);
          clock.tick(900);
          a.blocked.next(undefined);
          clock.tick(100);
        }
        for (let i = 0; i < 100 && played.length < 2; i++) {
          clock.tick(TICK_MS);
          times.push(playlist.time);
        }

        expect(names()).to.deep.equal(['a', 'b']);
        const beforeB = times.slice(0, -1);
        expect(
          beforeB.every((time, i) => i === 0 || time >= beforeB[i - 1])
        ).to.equal(true);
        expect(played[1].at).to.be.within(12700, 12700 + 2 * TICK_MS);
      } finally {
        player.stop();
      }
    });

    it('moves on to an appended layer when the last item of the pass is skipped', () => {
      const a = seekable('a', 3000);
      const b = seekable('b', 3000);
      b.blocked.next(BLOCK);
      const { playlist, player } = startPlayer([a, b]);
      try {
        clock.tick(1000);
        playlist.add(seekable('c', 2000) as unknown as Layer);
        // b is skipped at about 4 s, which wraps the playlist clock.
        clock.tick(3500);

        expect(names()).to.deep.equal(['a', 'c']);
        expect(played[1].at).to.be.within(
          3000 + BLOCKED_ITEM_SKIP_MS,
          3000 + BLOCKED_ITEM_SKIP_MS + 2 * TICK_MS
        );
      } finally {
        player.stop();
      }
    });

    it('lets a held last item finish before moving on to an appended layer', () => {
      const a = seekable('a', 3000);
      const b = seekable('b', 3000);
      const { playlist, player } = startPlayer([a, b]);
      try {
        clock.tick(1000);
        playlist.add(seekable('c', 2000) as unknown as Layer);
        clock.tick(4950);
        // Held 50 ms before the end of the pass.
        b.blocked.next(BLOCK);
        clock.tick(800);
        b.blocked.next(undefined);
        expect(names()).to.deep.equal(['a', 'b']);

        clock.tick(300);
        expect(names()).to.deep.equal(['a', 'b', 'c']);
        expect(played[2].at).to.be.within(6800, 6800 + 2 * TICK_MS);
      } finally {
        player.stop();
      }
    });

    it('wraps at the length of a layer replaced on recovery', () => {
      const a = seekable('a', 10000);
      const { playlist, player } = startPlayer([a]);
      const times: number[] = [];
      player.on('time', (time: number) => times.push(time));
      try {
        clock.tick(1000);
        const replacement = seekable('a', 7000) as unknown as Layer;
        playlist.layers[0] = replacement;
        playlist.emit('layer:replaced', a, replacement);
        clock.tick(7000);

        expect(Math.max(...times)).to.be.below(7000);
      } finally {
        player.stop();
      }
    });
  });
});

describe('Playlist.show of a blocked item', () => {
  it('completes so that playback can skip the item', async () => {
    const layer = fakeLayer('a', 3000);
    const playlist = new Playlist('zone', {} as any);
    playlist.add(layer as unknown as Layer);
    const renderer = {
      show: () => new Subject<string>(),
    } as unknown as Renderer;

    const shown = firstValueFrom(playlist.show(renderer));
    layer.blocked.next(BLOCK);

    expect(await shown).to.equal('layer:show:blocked');
  });
});

describe('Renderer.blank', () => {
  it('removes the visible layer unless it is the kept one', () => {
    const removeChild = spy();
    const unload = spy();
    const renderer = new Renderer({} as HTMLElement);
    const layer = { el: { parentElement: { removeChild } }, unload };
    (renderer as any).currentLayer = layer;

    renderer.blank(layer as unknown as Layer);
    expect(unload.called).to.equal(false);

    renderer.blank();
    expect(unload.calledOnce).to.equal(true);
    expect(removeChild.calledOnceWithExactly(layer.el)).to.equal(true);
    expect(renderer.getCurrentLayer()).to.equal(undefined);
  });
});

describe('TemplateWidget blocked state', () => {
  const globals = globalThis as any;
  const saved: Record<string, unknown> = {};
  const keys = [
    'window',
    'document',
    'Node',
    'HTMLElement',
    'Element',
    'getComputedStyle',
  ];
  let dom: any;

  beforeEach(() => {
    dom = new JSDOM('<!doctype html><div id="root"></div>');
    keys.forEach((key) => {
      saved[key] = globals[key];
      globals[key] = key === 'window' ? dom.window : dom.window[key];
    });
    globals.document = dom.window.document;
    dom.window.HTMLMediaElement.prototype.load = () => {};
  });

  afterEach(() => {
    keys.forEach((key) => {
      globals[key] = saved[key];
    });
  });

  describe('optional video backgrounds', () => {
    let widget: TemplateWidget;
    let clock: SinonFakeTimers;
    const root = () => dom.window.document.getElementById('root');
    beforeEach(() => {
      clock = useFakeTimers();
    });
    afterEach(async () => {
      widget.stop();
      await widget.unload();
      clock.restore();
    });

    const show = async (
      options: {
        url?: string;
        getMedia?: () => Promise<string | void>;
        blocked?: boolean;
        duration?: number;
        native?: boolean;
        recoverMedia?: () => Promise<string | void>;
      } = {}
    ) => {
      const controller = {
        handlesPlaybackErrors: false,
        seek: spy(),
        play: spy(),
        pause: spy(),
        dispose: spy(),
        whenLoadable: async () => {},
        recoverMedia: options.recoverMedia,
      };
      const blocks: unknown[] = [];
      widget = new TemplateWidget(
        { getMedia: options.getMedia ?? (async () => 'blob:clip') } as any,
        {
          widget: {
            name: 'background',
            template: {
              type: 'group',
              animations: [
                { keyframes: [{ to: { opacity: 1, duration: 30 } }] },
              ],
              components: [
                {
                  type: 'video',
                  opts: {
                    url: options.url ?? 'clip',
                    optional: true,
                    muted: true,
                    loop: true,
                    size: 'cover',
                  },
                },
              ],
            },
          } as any,
          config: { options: {}, data: {} } as any,
          globals: {
            target: 'poster',
            createVideoPlaybackController: options.native
              ? undefined
              : (video, { setBlocked }) => {
                  video.load = () => {};
                  Object.defineProperty(video, 'duration', {
                    value: options.duration ?? 4,
                  });
                  if (options.blocked) {
                    controller.whenLoadable = () => {
                      setBlocked?.(BLOCK);
                      return new Promise<void>(() => {});
                    };
                  }
                  return controller;
                },
          },
        }
      );
      widget.blocked$().subscribe((block) => blocks.push(block));
      const ready = spy();
      widget.show(root(), 0).subscribe(ready);
      await clock.tickAsync(0);
      expect(ready.calledOnce).to.equal(true);
      expect(blocks).to.deep.equal([undefined]);
      return {
        controller,
        video: root().querySelector('video') as HTMLVideoElement,
      };
    };

    it('does not draw a placeholder for a missing binding', async () => {
      await show({ url: '' });
      expect(
        root().querySelector('video,[data-component="video-placeholder"]')
      ).to.equal(null);
    });

    it('leaves the theme visible on offline cache failure', async () => {
      const { video } = await show({
        getMedia: async () => {
          throw new Error('offline');
        },
      });
      expect(video.style.visibility).to.equal('hidden');
      expect(video.hasAttribute('src')).to.equal(false);
    });

    it('withdraws a queued decoder request without blocking the layer', async () => {
      const { controller, video } = await show({ blocked: true });
      expect(video.hasAttribute('src')).to.equal(false);
      expect(controller.dispose.calledOnce).to.equal(true);
    });

    it('releases a decoder that never produces a frame', async () => {
      const { controller, video } = await show();
      await clock.tickAsync(15000);
      expect(controller.dispose.calledOnce).to.equal(true);
      video.dispatchEvent(new dom.window.Event('loadeddata'));
      expect(video.style.visibility).to.equal('hidden');
    });

    it('lets WebOS refresh a broken cached background before giving up', async () => {
      const { video, controller } = await show({
        recoverMedia: async () => 'blob:refreshed',
      });
      video.dispatchEvent(new dom.window.Event('error'));
      await clock.tickAsync(0);
      expect(video.src).to.equal('blob:refreshed');
      expect(controller.dispose.called).to.equal(false);
      video.dispatchEvent(new dom.window.Event('loadeddata'));
      expect(video.style.visibility).to.equal('');
    });

    it('keeps the controller alive during post-load playback recovery', async () => {
      const { video, controller } = await show();
      video.dispatchEvent(new dom.window.Event('canplaythrough'));
      controller.handlesPlaybackErrors = true;
      video.dispatchEvent(new dom.window.Event('error'));
      expect(controller.dispose.called).to.equal(false);
      controller.handlesPlaybackErrors = false;
      video.dispatchEvent(new dom.window.Event('error'));
      expect(controller.dispose.calledOnce).to.equal(true);
    });

    it('releases the decoder if the refreshed background also fails', async () => {
      const { video, controller } = await show({
        recoverMedia: async () => 'blob:refreshed',
      });
      video.dispatchEvent(new dom.window.Event('error'));
      await clock.tickAsync(0);
      video.dispatchEvent(new dom.window.Event('error'));
      expect(controller.dispose.calledOnce).to.equal(true);
      expect(video.style.visibility).to.equal('hidden');
    });

    it('ignores a superseded native play but releases the source on a terminal rejection', async () => {
      const { video } = await show({
        native: true,
        getMedia: async () => {
          const element = root().querySelector('video');
          element.load = element.pause = () => {};
          Object.defineProperty(element, 'duration', { value: 4 });
          return 'blob:video';
        },
      });
      const log = console.error;
      try {
        console.error = () => {};
        video.dispatchEvent(new dom.window.Event('loadedmetadata'));
        video.dispatchEvent(new dom.window.Event('loadeddata'));
        video.play = async () => {
          throw new dom.window.DOMException('paused', 'AbortError');
        };
        widget.play(of(0)).subscribe();
        widget.stop();
        await clock.tickAsync(0);
        expect(video.style.visibility).to.equal('');
        video.play = async () => {
          throw new Error('play failed');
        };
        widget.play(of(0)).subscribe();
        await clock.tickAsync(0);
        expect(video.hasAttribute('src')).to.equal(false);
        expect(video.style.visibility).to.equal('hidden');
      } finally {
        console.error = log;
      }
    });

    for (const duration of [4, 90]) {
      it(`keeps one ${duration}s clip running across the 30s foreground and drops it on failure`, async () => {
        const { video, controller } = await show({ duration });
        expect(video.muted && video.loop).to.equal(true);
        expect(video.style.objectFit).to.equal('cover');
        widget.play(of(0)).subscribe();
        await clock.tickAsync(10500);
        video.dispatchEvent(new dom.window.Event('loadedmetadata'));
        video.dispatchEvent(new dom.window.Event('loadeddata'));
        video.dispatchEvent(new dom.window.Event('canplaythrough'));
        expect(video.style.visibility).to.equal('');
        expect(widget.duration()).to.equal(30000);
        await clock.tickAsync(10000);
        expect(
          controller.play.calledOnceWithExactly(10600 % (duration * 1000))
        ).to.equal(true);
        await clock.tickAsync(9500);
        expect(controller.play.lastCall.args).to.deep.equal([0]);
        video.dispatchEvent(new dom.window.Event('error'));
        expect(controller.dispose.calledOnce).to.equal(true);
        expect(video.style.visibility).to.equal('hidden');
        expect(widget.duration()).to.equal(30000);
      });
    }
  });

  it('marks the layer blocked while one of its videos is blocked', async () => {
    let setBlocked: ((block?: typeof BLOCK) => void) | undefined;
    const widget = new TemplateWidget(
      { getMedia: async (url: string) => url } as any,
      {
        widget: {
          name: 'video',
          template: {
            type: 'video',
            name: 'video',
            opts: { url: 'https://example.com/clip.mp4' },
          },
        } as any,
        config: { options: {}, data: {} } as any,
        globals: {
          target: 'poster',
          createVideoPlaybackController: (_video: unknown, context: any) => {
            setBlocked = context.setBlocked;
            return {
              seek() {},
              play() {},
              pause() {},
              dispose() {},
              whenLoadable: () => new Promise<void>(() => {}),
            };
          },
        },
      }
    );
    const layer = new Layer('video', { widget });
    const states: unknown[] = [];
    layer.blocked$().subscribe((block) => states.push(block));

    widget.show(dom.window.document.getElementById('root'), 0).subscribe();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(setBlocked).to.be.a('function');

    setBlocked!(BLOCK);
    setBlocked!(BLOCK);
    setBlocked!();
    expect(states).to.deep.equal([undefined, BLOCK, undefined]);
  });

  it('keeps nested blocks local while reporting finite playback readiness', async () => {
    const blockedByParent: unknown[] = [];
    const readinessByParent: unknown[] = [];
    const parent = new TemplateWidget(
      { getMedia: async (url: string) => url } as any,
      {
        widget: { name: 'parent', template: { type: 'text', opts: {} } } as any,
        config: { options: {}, data: {} } as any,
        globals: {
          target: 'poster',
          setPlaybackBlocked: (_source: object, block?: any) => {
            blockedByParent.push(block);
          },
          setPlaybackReadinessBlocked: (_source: object, block?: any) => {
            readinessByParent.push(block);
          },
        },
      }
    );
    const nested = new TemplateWidget(
      { getMedia: async (url: string) => url } as any,
      {
        widget: { name: 'nested', template: { type: 'text', opts: {} } } as any,
        config: { options: {}, data: {} } as any,
        globals: (parent as any).globals,
      }
    );
    const source = {};
    const blockedStates: unknown[] = [];
    const parentBlockedStates: unknown[] = [];
    const parentReadinessStates: unknown[] = [];
    nested.blocked$().subscribe((block) => blockedStates.push(block));
    parent.blocked$().subscribe((block) => parentBlockedStates.push(block));
    parent.readiness$().subscribe((block) => parentReadinessStates.push(block));

    (nested as any).setBlocked(source, BLOCK);

    expect(blockedStates).to.deep.equal([undefined, BLOCK]);
    expect(parentBlockedStates).to.deep.equal([undefined]);
    expect(parentReadinessStates).to.deep.equal([undefined, BLOCK]);
    expect(blockedByParent).to.deep.equal([]);
    expect(readinessByParent).to.deep.equal([BLOCK]);

    (nested as any).setBlocked(source);

    expect(parentReadinessStates).to.deep.equal([undefined, BLOCK, undefined]);
    expect(readinessByParent).to.deep.equal([BLOCK, undefined]);
  });

  it('unregisters nested readiness on unload and restores it when shown again', async () => {
    const parent = new TemplateWidget(
      { getMedia: async (url: string) => url } as any,
      {
        widget: { name: 'parent', template: { type: 'text', opts: {} } } as any,
        config: { options: {}, data: {} } as any,
        globals: {
          target: 'poster',
        },
      }
    );
    const nested = new TemplateWidget(
      { getMedia: async (url: string) => url } as any,
      {
        widget: { name: 'nested', template: { type: 'text', opts: {} } } as any,
        config: { options: {}, data: {} } as any,
        globals: (parent as any).globals,
      }
    );
    const source = {};
    const parentReadinessStates: unknown[] = [];
    parent.readiness$().subscribe((block) => parentReadinessStates.push(block));

    (nested as any).setBlocked(source, BLOCK);
    await nested.unload();
    (nested as any).setBlocked(source, BLOCK);
    expect(parentReadinessStates).to.deep.equal([undefined, BLOCK, undefined]);

    await firstValueFrom(
      nested.show(dom.window.document.getElementById('root'), 0)
    );
    expect(parentReadinessStates).to.deep.equal([
      undefined,
      BLOCK,
      undefined,
      BLOCK,
    ]);

    await nested.unload();
    expect(parentReadinessStates).to.deep.equal([
      undefined,
      BLOCK,
      undefined,
      BLOCK,
      undefined,
    ]);
  });
});

import { expect } from 'chai';
import { afterEach, beforeEach, describe, it } from 'mocha';
// @ts-ignore jsdom is hoisted from other workspaces without type declarations.
import { JSDOM } from 'jsdom';
import {
  BehaviorSubject,
  NEVER,
  Observable,
  Subject,
  Subscription,
  of,
} from 'rxjs';
import { SinonFakeTimers, spy, useFakeTimers } from 'sinon';

import {
  CrossFade,
  Cube,
  Flip,
  cubeFaceLimit,
  Layer,
  PAINT_HOLD_MAX_MS,
  PRELOAD_LEAD_MS,
  Playlist,
  Renderer,
  SideScroll,
  SweepRight,
  TRANSITION_DEADLINE_GRACE_MS,
  Transition,
  clampTransitionDuration,
  createPlaylistTransition,
  describeDebugTransition,
  resolveItemTransition,
  resolvePlaylistTransition,
} from '../dist/index.js';

const TICK_MS = 100;
const BLOCK = {
  category: 'playback' as const,
  code: 'video-decoder-limit',
  error: new Error('blocked'),
};

const globals = globalThis as any;
const DOM_KEYS = [
  'window',
  'document',
  'Node',
  'HTMLElement',
  'Element',
  'getComputedStyle',
];

function installDom() {
  const dom = new JSDOM('<!doctype html><div id="root"></div>');
  const saved: Record<string, unknown> = {};
  DOM_KEYS.forEach((key) => {
    saved[key] = globals[key];
    globals[key] = key === 'window' ? dom.window : dom.window[key];
  });
  globals.document = dom.window.document;
  return {
    document: dom.window.document as Document,
    restore: () => DOM_KEYS.forEach((key) => (globals[key] = saved[key])),
  };
}

/** Transition that ends when `end` is called. */
class FakeTransition extends Transition {
  init = spy();
  reset = spy();
  ran: number[] = [];
  private end$ = new Subject<'transition:end'>();

  constructor(duration = 1000) {
    super({ duration });
  }

  run(at: number): Observable<'transition:end'> {
    this.ran.push(at);
    return this.end$;
  }

  seek() {}

  end() {
    this.end$.next('transition:end');
    this.end$.complete();
  }
}

interface FakeLayer {
  name: string;
  el: HTMLElement;
  blocked: BehaviorSubject<typeof BLOCK | undefined>;
  shown: Subject<string>;
  seek: ReturnType<typeof spy>;
  show: ReturnType<typeof spy>;
  unload: ReturnType<typeof spy>;
  play: (timer$: Observable<number>) => Observable<number>;
  blocked$: () => Observable<typeof BLOCK | undefined>;
  readiness$: () => Observable<undefined>;
  duration: () => number;
  canClone: () => boolean;
  clone: () => FakeLayer | undefined;
  reportError: ReturnType<typeof spy>;
  debugInfo: {};
}

/** A layer whose `show` completes when `shown.next` is called, or at once. */
function fakeLayer(
  name: string,
  duration = 3000,
  { manualShow = false, cloneable = false } = {}
): FakeLayer {
  const blocked = new BehaviorSubject<typeof BLOCK | undefined>(undefined);
  const shown = new Subject<string>();
  const layer: FakeLayer = {
    name,
    el: document.createElement('div'),
    blocked,
    shown,
    seek: spy(() => of([0, duration])),
    show: spy(() => (manualShow ? shown : of('shown'))),
    unload: spy(),
    play: (timer$) => timer$,
    blocked$: () => blocked,
    readiness$: () => of(undefined),
    duration: () => duration,
    canClone: () => cloneable,
    clone: () =>
      cloneable
        ? fakeLayer(`${name}'`, duration, { manualShow, cloneable })
        : undefined,
    reportError: spy(),
    debugInfo: {},
  };
  return layer;
}

const asLayer = (layer: FakeLayer) => layer as unknown as Layer;

describe('Playlist transition settings', () => {
  it('resolves the type and duration presets', () => {
    expect(
      resolvePlaylistTransition({
        transition: { type: 'crossfade', duration: 'short' },
      })
    ).to.deep.equal({ type: 'crossfade', preset: 'short', duration: 500 });
    expect(
      resolvePlaylistTransition({
        transition: { type: 'sweep-right', duration: 'long' },
      })
    ).to.deep.equal({ type: 'sweep-right', preset: 'long', duration: 2000 });
    expect(
      resolvePlaylistTransition({ transition: { type: 'crossfade' } })
    ).to.deep.include({ preset: 'medium', duration: 1000 });
    expect(
      createPlaylistTransition('side-scroll', 500) instanceof SideScroll
    ).to.equal(true);
    expect(createPlaylistTransition('flip', 500) instanceof Flip).to.equal(
      true
    );
    expect(createPlaylistTransition('cube', 500) instanceof Cube).to.equal(
      true
    );
  });

  it('disables transitions for none, unknown or missing settings', () => {
    expect(resolvePlaylistTransition(undefined)).to.equal(undefined);
    expect(resolvePlaylistTransition({})).to.equal(undefined);
    expect(
      resolvePlaylistTransition({ transition: { type: 'none' } })
    ).to.equal(undefined);
    expect(
      resolvePlaylistTransition({ transition: { type: 'zoom' } })
    ).to.equal(undefined);
  });

  it('resolves an item override, a cut for none, or the playlist default', () => {
    expect(resolveItemTransition(undefined)).to.equal(undefined);
    expect(resolveItemTransition(null)).to.equal(undefined);
    expect(resolveItemTransition({ type: 'zoom' })).to.equal(undefined);
    expect(resolveItemTransition({ type: 'none' })).to.equal(null);
    expect(
      resolveItemTransition({ type: 'flip', duration: 'long' })
    ).to.deep.equal({ type: 'flip', preset: 'long', duration: 2000 });
  });

  it('limits a transition to half of each slot and cuts when too short', () => {
    expect(clampTransitionDuration(2000, 10000, 10000)).to.equal(2000);
    expect(clampTransitionDuration(2000, 10000, 1000)).to.equal(500);
    expect(clampTransitionDuration(2000, 3000, 10000)).to.equal(1500);
    expect(clampTransitionDuration(1000, 150, 10000)).to.equal(0);
  });

  it('reads the transition from the JSON settings without changing durations', () => {
    const json = (transition?: unknown) => ({
      id: 1,
      name: 'p',
      status: 'live' as const,
      settings: { transition },
      items: [],
    });
    const playlist = Playlist.fromJSON(
      json({ type: 'sweep-right', duration: 'short' }) as any,
      {} as any
    );
    expect(playlist.transition).to.deep.equal({
      type: 'sweep-right',
      preset: 'short',
      duration: 500,
    });
    // Devices play with the 'poster' media target.
    const device = Playlist.fromJSON(
      json({ type: 'crossfade' }) as any,
      {} as any,
      { target: 'poster' }
    );
    expect(device.transition).to.deep.equal({
      type: 'crossfade',
      preset: 'medium',
      duration: 1000,
    });

    const dom = installDom();
    try {
      playlist.add(new Layer('item', { duration: 4000 }));
      expect(playlist.duration()).to.equal(4000);
    } finally {
      dom.restore();
    }
  });
});

describe('Renderer transitions and preloading', () => {
  let dom: ReturnType<typeof installDom>;
  let clock: SinonFakeTimers;
  let root: HTMLElement;
  let renderer: Renderer;
  let subscriptions: Subscription[];

  beforeEach(() => {
    dom = installDom();
    clock = useFakeTimers({ now: 0 });
    root = document.getElementById('root')!;
    renderer = new Renderer(root);
    subscriptions = [];
  });

  afterEach(() => {
    subscriptions.forEach((subscription) => subscription.unsubscribe());
    renderer.clear();
    clock.restore();
    dom.restore();
  });

  const play = (
    layer: FakeLayer,
    opts: { transition?: Transition; elapsed?: () => number } = {},
    onPhase = spy()
  ) => {
    subscriptions.push(
      renderer
        .play(asLayer(layer), NEVER, 0, 100, onPhase, false, opts)
        .subscribe()
    );
    return onPhase;
  };

  const mounted = () =>
    Array.prototype.map.call(
      root.children,
      (el: HTMLElement) => el.dataset.name
    );

  const named = (layer: FakeLayer) => {
    layer.el.dataset.name = layer.name;
    return layer;
  };

  it('loads a prepared layer hidden and plays it without loading it again', () => {
    const a = named(fakeLayer('a'));
    const b = named(fakeLayer('b'));
    play(a);

    renderer.prepare(asLayer(b));
    expect(b.seek.calledOnceWithExactly(0)).to.equal(true);
    // Without load-time compensation, so it starts from the beginning.
    expect(b.show.calledOnceWithExactly(0, true)).to.equal(true);
    expect(b.el.style.visibility).to.equal('hidden');
    expect(mounted()).to.deep.equal(['a', 'b']);
    expect(renderer.getTransitionDebug().prepared).to.deep.include({
      name: 'b',
      state: 'ready',
    });

    const transition = new FakeTransition();
    const onPhase = play(b, { transition, elapsed: () => 0 });
    expect(b.seek.calledOnce).to.equal(true);
    expect(b.show.calledOnce).to.equal(true);
    expect(onPhase.calledWith('seeking')).to.equal(false);
    expect(onPhase.calledWith('transitioning', 1000)).to.equal(true);
    expect(transition.init.calledOnceWith(a, b)).to.equal(true);
    expect(transition.ran).to.deep.equal([0]);
    expect(renderer.getCurrentLayer()).to.equal(b);
    expect(mounted()).to.deep.equal(['a', 'b']);

    transition.end();
    expect(transition.reset.called).to.equal(true);
    expect(a.unload.calledOnce).to.equal(true);
    expect(mounted()).to.deep.equal(['b']);
    expect(onPhase.lastCall.args).to.deep.equal(['playing']);
    expect(renderer.transitionStats).to.deep.include({
      run: 1,
      preloads: 1,
      preloadsUsed: 1,
    });
  });

  it('waits for a layer that is still being prepared', () => {
    const a = fakeLayer('a');
    const b = fakeLayer('b', 3000, { manualShow: true });
    play(a);
    renderer.prepare(asLayer(b));

    const transition = new FakeTransition();
    const onPhase = play(b, { transition, elapsed: () => 0 });
    expect(onPhase.calledWith('showing')).to.equal(true);
    expect(transition.init.called).to.equal(false);

    b.shown.next('shown');
    expect(transition.init.calledOnce).to.equal(true);
    expect(b.show.calledOnce).to.equal(true);
  });

  it('releases an earlier preparation when another layer is prepared', () => {
    const a = named(fakeLayer('a'));
    const b = named(fakeLayer('b', 3000, { manualShow: true }));
    const c = named(fakeLayer('c'));
    play(a);
    renderer.prepare(asLayer(b));
    expect(b.shown.observed).to.equal(true);

    renderer.prepare(asLayer(c));
    expect(b.shown.observed).to.equal(false);
    expect(b.unload.calledOnce).to.equal(true);
    expect(renderer.getPreparedLayer()).to.equal(asLayer(c));
    expect(mounted()).to.deep.equal(['a', 'c']);
  });

  it('prepares another layer after the one playback waits for', () => {
    const a = named(fakeLayer('a'));
    const b = named(fakeLayer('b', 3000, { manualShow: true }));
    const c = named(fakeLayer('c'));
    play(a);
    renderer.prepare(asLayer(b));
    play(b);

    renderer.prepare(asLayer(c));
    expect(c.seek.called).to.equal(false);
    expect(b.unload.called).to.equal(false);

    b.shown.next('shown');
    expect(renderer.getCurrentLayer()).to.equal(b);
    clock.tick(50);
    expect(c.seek.calledOnce).to.equal(true);
    expect(mounted()).to.deep.equal(['b', 'c']);
  });

  it('finishes a transition when its incoming layer is shown', () => {
    const a = named(fakeLayer('a'));
    const b = named(fakeLayer('b'));
    play(a);
    const transition = new FakeTransition();
    play(b, { transition, elapsed: () => 0 });

    subscriptions.push(renderer.show(asLayer(b), 0).subscribe());
    expect(transition.reset.called).to.equal(true);
    expect(a.unload.calledOnce).to.equal(true);
    expect(mounted()).to.deep.equal(['b']);
  });

  it('keeps the outgoing layer on top of a cut until the next has painted', () => {
    const a = named(fakeLayer('a'));
    const b = named(fakeLayer('b'));
    const c = named(fakeLayer('c'));
    const video = document.createElement('video');
    Object.defineProperty(video, 'readyState', { value: 4 });
    b.el.appendChild(video);
    play(a);

    play(b);
    expect(renderer.getCurrentLayer()).to.equal(b);
    expect(b.el.style.visibility).to.equal('visible');
    expect(a.el.style.zIndex).to.equal('1000');
    expect(a.el.style.backgroundColor).to.equal('black');
    renderer.prepare(asLayer(c));
    clock.tick(100);
    // No video frame yet: a stays and nothing else is loaded meanwhile.
    expect(mounted()).to.deep.equal(['a', 'b']);
    expect(c.seek.called).to.equal(false);

    video.currentTime = 0.1;
    video.dispatchEvent(new window.Event('timeupdate'));
    clock.tick(50);
    expect(a.unload.calledOnce).to.equal(true);
    expect(a.el.style.backgroundColor).to.equal('');
    expect(mounted()).to.deep.equal(['b', 'c']);
    expect(renderer.transitionStats.lastHold).to.be.at.least(100);
  });

  it('removes a held layer at the deadline or when another layer plays', () => {
    const a = named(fakeLayer('a'));
    const b = named(fakeLayer('b'));
    const c = named(fakeLayer('c'));
    b.el.appendChild(document.createElement('video'));
    play(a);
    play(b);
    clock.tick(PAINT_HOLD_MAX_MS);
    expect(mounted()).to.deep.equal(['b']);

    c.el.appendChild(document.createElement('video'));
    play(c);
    expect(mounted()).to.deep.equal(['b', 'c']);
    play(a);
    expect(b.unload.calledOnce).to.equal(true);
    expect(mounted()).to.deep.equal(['c', 'a']);
  });

  it('only prepares the next layer after the running transition', () => {
    const a = named(fakeLayer('a'));
    const b = named(fakeLayer('b'));
    const c = named(fakeLayer('c'));
    play(a);
    const transition = new FakeTransition();
    play(b, { transition, elapsed: () => 0 });

    renderer.prepare(asLayer(c));
    expect(c.seek.called).to.equal(false);
    expect(mounted()).to.deep.equal(['a', 'b']);

    transition.end();
    expect(c.seek.calledOnce).to.equal(true);
    expect(mounted()).to.deep.equal(['b', 'c']);
  });

  it('finishes the running transition before another layer is played', () => {
    const a = named(fakeLayer('a'));
    const b = named(fakeLayer('b'));
    const c = named(fakeLayer('c'));
    play(a);
    const first = new FakeTransition();
    play(b, { transition: first, elapsed: () => 0 });

    const second = new FakeTransition();
    play(c, { transition: second, elapsed: () => 0 });
    expect(first.reset.called).to.equal(true);
    expect(a.unload.calledOnce).to.equal(true);
    expect(second.init.calledOnceWith(b, c)).to.equal(true);
    expect(mounted()).to.deep.equal(['b', 'c']);
    expect(renderer.transitionStats.forced).to.equal(1);
  });

  it('runs a late transition part way and cuts when it would have ended', () => {
    const a = fakeLayer('a');
    const b = fakeLayer('b');
    const c = fakeLayer('c');
    play(a);
    const partWay = new FakeTransition();
    play(b, { transition: partWay, elapsed: () => 400 });
    expect(partWay.ran).to.deep.equal([400]);
    partWay.end();

    const late = new FakeTransition();
    const onPhase = play(c, { transition: late, elapsed: () => 1000 });
    expect(late.init.called).to.equal(false);
    expect(onPhase.calledWith('playing')).to.equal(true);
    expect(renderer.getCurrentLayer()).to.equal(c);
    clock.tick(50);
    expect(b.unload.calledOnce).to.equal(true);
    expect(renderer.transitionStats.cut).to.equal(1);
  });

  it('ends a transition that does not finish in time', () => {
    const a = fakeLayer('a');
    const b = fakeLayer('b');
    play(a);
    const transition = new FakeTransition(500);
    const onPhase = play(b, { transition, elapsed: () => 0 });

    clock.tick(500 + TRANSITION_DEADLINE_GRACE_MS - 1);
    expect(a.unload.called).to.equal(false);
    clock.tick(1);
    expect(a.unload.calledOnce).to.equal(true);
    expect(onPhase.lastCall.args).to.deep.equal(['playing']);
    expect(renderer.transitionStats.forced).to.equal(1);
  });

  it('unmounts a discarded layer but keeps the visible one', () => {
    const a = named(fakeLayer('a'));
    const b = named(fakeLayer('b'));
    play(a);
    renderer.prepare(asLayer(b));
    expect(mounted()).to.deep.equal(['a', 'b']);

    renderer.discard(asLayer(a));
    renderer.discard(asLayer(b));
    expect(a.unload.called).to.equal(false);
    expect(b.unload.calledOnce).to.equal(true);
    expect(renderer.getPreparedLayer()).to.equal(undefined);
    expect(mounted()).to.deep.equal(['a']);
  });

  it('drops a prepared layer that gets blocked and loads it again later', () => {
    const a = named(fakeLayer('a'));
    const b = named(fakeLayer('b', 3000, { manualShow: true }));
    play(a);
    renderer.prepare(asLayer(b));
    expect(mounted()).to.deep.equal(['a', 'b']);

    b.blocked.next(BLOCK);
    expect(b.unload.calledOnce).to.equal(true);
    expect(mounted()).to.deep.equal(['a']);
    expect(renderer.getPreparedLayer()).to.equal(undefined);

    b.blocked.next(undefined);
    play(b);
    expect(b.seek.calledTwice).to.equal(true);
  });

  it('does not transition a layer into itself', () => {
    const a = fakeLayer('a');
    play(a);
    const transition = new FakeTransition();
    play(a, { transition, elapsed: () => 0 });
    expect(transition.init.called).to.equal(false);
    expect(a.unload.called).to.equal(false);
  });
});

describe('Playlist transitions', () => {
  let dom: ReturnType<typeof installDom>;
  let clock: SinonFakeTimers;
  let timer$: Subject<number>;
  let value: number;
  let subscription: Subscription | undefined;
  let played: { layer: FakeLayer; transition?: Transition; at: number }[];
  let prepared: { layer: FakeLayer; at: number }[];
  let current: FakeLayer | undefined;
  let renderer: Renderer;

  beforeEach(() => {
    dom = installDom();
    clock = useFakeTimers({ now: 0 });
    timer$ = new Subject<number>();
    value = 0;
    played = [];
    prepared = [];
    current = undefined;
    renderer = {
      play: (
        layer: FakeLayer,
        layerTimer$: Observable<number>,
        _offset: number,
        _volume: number,
        onPhase: (phase: string) => void,
        _retry: boolean,
        opts: { transition?: Transition }
      ) => {
        played.push({ layer, transition: opts.transition, at: value });
        current = layer;
        onPhase('playing');
        return layerTimer$;
      },
      prepare: (layer: FakeLayer) => prepared.push({ layer, at: value }),
      getCurrentLayer: () => current,
      getTransitionDebug: () => ({ stats: {} }),
      blank: spy(),
    } as unknown as Renderer;
  });

  afterEach(() => {
    subscription?.unsubscribe();
    subscription = undefined;
    clock.restore();
    dom.restore();
  });

  let total = 0;

  const run = (ms: number) => {
    for (let elapsed = 0; elapsed < ms; elapsed += TICK_MS) {
      clock.tick(TICK_MS);
      value += TICK_MS;
      // Like the player's timer, the time wraps at the playlist duration.
      timer$.next(value % total);
    }
  };

  const start = (
    layers: FakeLayer[],
    duration = 'short',
    type = 'crossfade',
    preloadItems = false
  ) => {
    const playlist = new Playlist('zone', {} as any);
    playlist.transition = resolvePlaylistTransition({
      transition: { type, duration },
    });
    playlist.preloadItems = preloadItems;
    layers.forEach((layer) => playlist.add(asLayer(layer)));
    total = playlist.duration();
    subscription = playlist.play(renderer, timer$, { loop: true }).subscribe();
    timer$.next(0);
    return playlist;
  };

  it('transitions between items and from the last item to the first', () => {
    const a = fakeLayer('a', 3000);
    const b = fakeLayer('b', 2000);
    start([a, b]);

    run(5000);
    expect(played.map(({ layer }) => layer.name)).to.deep.equal([
      'a',
      'b',
      'a',
    ]);
    expect(played[1].transition?.duration).to.equal(500);
    expect(played[2].transition?.duration).to.equal(500);
  });

  it('transitions into the first item when looping playback restarts', () => {
    const a = fakeLayer('a', 3000);
    const b = fakeLayer('b', 2000);
    const playlist = start([a, b]);

    run(4900);
    // The player restarts at the loop boundary when item durations change.
    subscription!.unsubscribe();
    playlist.time = 0;
    subscription = playlist.play(renderer, timer$, { loop: true }).subscribe();
    timer$.next(0);

    expect(played.map(({ layer }) => layer.name)).to.deep.equal([
      'a',
      'b',
      'a',
    ]);
    expect(played[2].transition?.duration).to.equal(500);
  });

  it('prepares the next item ahead of its slot, including the first one', () => {
    const a = fakeLayer('a', 8000);
    const b = fakeLayer('b', 8000);
    start([a, b]);

    run(16000);
    expect(prepared.map(({ layer, at }) => [layer.name, at])).to.deep.equal([
      ['b', 8000 - PRELOAD_LEAD_MS],
      ['a', 16000 - PRELOAD_LEAD_MS],
    ]);
  });

  it('alternates a single item with a copy of itself', () => {
    const a = fakeLayer('a', 3000, { cloneable: true });
    const playlist = start([a]);

    run(9000);
    const names = played.map(({ layer }) => layer.name);
    expect(names).to.deep.equal(['a', "a'", 'a', "a'"]);
    expect(played[1].transition?.duration).to.equal(500);
    expect(played[1].layer).to.equal(played[3].layer);
    expect(prepared.map(({ layer }) => layer.name).slice(0, 2)).to.deep.equal([
      "a'",
      'a',
    ]);
    expect(playlist.duration()).to.equal(3000);
  });

  it('preloads the next item without a transition and cuts to it', () => {
    const a = fakeLayer('a', 8000);
    const b = fakeLayer('b', 8000);
    start([a, b], 'short', 'none', true);

    run(16000);
    expect(prepared.map(({ layer, at }) => [layer.name, at])).to.deep.equal([
      ['b', 8000 - PRELOAD_LEAD_MS],
      ['a', 16000 - PRELOAD_LEAD_MS],
    ]);
    expect(played.map(({ layer }) => layer.name)).to.deep.equal([
      'a',
      'b',
      'a',
    ]);
    expect(played.every(({ transition }) => !transition)).to.equal(true);
  });

  it('only preloads without a transition in JSON playlists', () => {
    expect(
      Playlist.fromJSON({ name: 'p', items: [] } as any, {} as any).preloadItems
    ).to.equal(true);
    // Queues of whole playlists (the device content queue) never preload.
    start([fakeLayer('a', 8000), fakeLayer('b', 8000)], 'short', 'none');
    run(16000);
    expect(prepared).to.deep.equal([]);
  });

  it('uses the transition of the incoming item before the playlist one', () => {
    const a = fakeLayer('a', 3000);
    const b = fakeLayer('b', 3000);
    const c = fakeLayer('c', 3000);
    (b as any).transition = null;
    (a as any).transition = resolveItemTransition({
      type: 'flip',
      duration: 'medium',
    });
    const playlist = start([a, b, c]);

    run(9000);
    expect(played.map(({ layer }) => layer.name)).to.deep.equal([
      'a',
      'b',
      'c',
      'a',
    ]);
    expect(played[1].transition).to.equal(undefined);
    expect(played[2].transition?.duration).to.equal(500);
    expect(played[3].transition?.duration).to.equal(1000);
    expect(played[3].transition instanceof Flip).to.equal(true);
    expect(playlist.transitionInto(asLayer(b))).to.equal(undefined);
  });

  it('prepares only items with a transition when it does not preload', () => {
    const a = fakeLayer('a', 8000);
    const b = fakeLayer('b', 8000);
    (b as any).transition = resolveItemTransition({ type: 'crossfade' });
    start([a, b], 'short', 'none');

    run(16000);
    expect(prepared.map(({ layer, at }) => [layer.name, at])).to.deep.equal([
      ['b', 8000 - PRELOAD_LEAD_MS],
    ]);
    expect(played[1].transition instanceof CrossFade).to.equal(true);
    expect(played[2].transition).to.equal(undefined);
  });

  it('loops a single item inside its slot when it overrides with none', () => {
    const a = fakeLayer('a', 3000, { cloneable: true });
    (a as any).transition = null;
    start([a]);

    run(9000);
    expect(played.map(({ layer }) => layer.name)).to.deep.equal(['a']);
  });

  it('keeps looping a single item that cannot be copied', () => {
    const a = fakeLayer('a', 3000);
    start([a]);

    run(9000);
    expect(played.map(({ layer }) => layer.name)).to.deep.equal(['a']);
  });
});

describe('Transition animations', () => {
  let dom: ReturnType<typeof installDom>;

  beforeEach(() => {
    dom = installDom();
  });

  afterEach(() => dom.restore());

  const layers = () => {
    const parent = document.createElement('div');
    parent.style.overflow = 'visible';
    document.body.appendChild(parent);
    const src = { el: document.createElement('div') } as unknown as Layer;
    const dst = { el: document.createElement('div') } as unknown as Layer;
    src.el.style.position = 'absolute';
    dst.el.style.position = 'absolute';
    parent.appendChild(src.el);
    parent.appendChild(dst.el);
    return { parent, src, dst };
  };

  it('sweeps the outgoing layer off to the right over the incoming one', () => {
    const { parent, src, dst } = layers();
    const sweep = new SweepRight({ duration: 1000 });
    sweep.init(src, dst);
    expect(parent.style.overflow).to.equal('hidden');
    expect(Number(src.el.style.zIndex)).to.be.greaterThan(
      Number(dst.el.style.zIndex)
    );

    sweep.seek(1000);
    expect(src.el.style.transform).to.match(/translate.*100%/);
    expect(dst.el.style.opacity).to.equal('1');

    sweep.reset();
    expect(parent.style.overflow).to.equal('visible');
    expect(src.el.getAttribute('style')).to.equal('position: absolute;');
    expect(dst.el.getAttribute('style')).to.equal('position: absolute;');
  });

  it('moves the letterbox area together with the item', () => {
    const { parent, src, dst } = layers();
    parent.style.backgroundColor = 'rgb(10, 20, 30)';
    const sweep = new SweepRight({ duration: 1000 });
    sweep.init(src, dst);
    expect(src.el.style.backgroundColor).to.equal('rgb(10, 20, 30)');
    expect(dst.el.style.backgroundColor).to.equal('rgb(10, 20, 30)');
    sweep.reset();
    expect(src.el.style.backgroundColor).to.equal('');

    // Defaults to the black player canvas.
    parent.style.removeProperty('background-color');
    sweep.init(src, dst);
    expect(src.el.style.backgroundColor).to.equal('black');
    sweep.reset();

    // A background image behind the playlist must stay visible.
    parent.style.backgroundImage = 'url(bg.png)';
    sweep.init(src, dst);
    expect(src.el.style.backgroundColor).to.equal('');
    sweep.reset();
  });

  it('promotes the fading layers during a crossfade and releases them', () => {
    const { parent, src, dst } = layers();
    const fade = new CrossFade({ duration: 1000 });
    fade.init(src, dst);
    // Over an opaque backdrop only the incoming layer fades.
    expect(dst.el.style.willChange).to.equal('opacity');
    expect(src.el.style.willChange).to.equal('');
    fade.reset();
    expect(dst.el.getAttribute('style')).to.equal('position: absolute;');

    parent.style.backgroundImage = 'url(bg.png)';
    fade.init(src, dst);
    expect(src.el.style.willChange).to.equal('opacity');
    expect(dst.el.style.willChange).to.equal('opacity');
    fade.reset();
    expect(src.el.getAttribute('style')).to.equal('position: absolute;');
  });

  it('pushes the outgoing layer out to the left with side scroll', () => {
    const { parent, src, dst } = layers();
    const scroll = new SideScroll({ duration: 1000 });
    scroll.init(src, dst);
    expect(parent.style.overflow).to.equal('hidden');
    scroll.seek(0);
    expect(dst.el.style.transform).to.match(/translate.*100%/);
    scroll.seek(1000);
    expect(src.el.style.transform).to.match(/translate.*-100%/);
    expect(dst.el.style.transform).not.to.match(/100%/);
    expect(src.el.style.left).to.equal('');
    scroll.reset();
    expect(parent.style.overflow).to.equal('visible');
    expect(src.el.getAttribute('style')).to.equal('position: absolute;');
    expect(dst.el.getAttribute('style')).to.equal('position: absolute;');
  });

  it('flips to the incoming layer and restores the perspective', () => {
    const { parent, src, dst } = layers();
    const flip = new Flip({ duration: 1000 });
    flip.init(src, dst);
    expect(parent.style.perspective).to.match(/px$/);
    // The incoming item (for example a video, which ignores backface
    // visibility) stays hidden until the outgoing one is edge-on.
    // Opacity, not visibility, keeps the hidden layer painted so that the
    // switch at the midpoint does not stall slow players.
    expect(dst.el.style.opacity).to.equal('0');
    flip.seek(250);
    expect(dst.el.style.opacity).to.equal('0');
    expect(src.el.style.opacity).not.to.equal('0');
    flip.seek(750);
    expect(src.el.style.opacity).to.equal('0');
    expect(dst.el.style.opacity).to.equal('1');
    expect(dst.el.style.visibility).to.equal('');
    flip.seek(250);
    expect(dst.el.style.opacity).to.equal('0');
    flip.seek(1000);
    expect(dst.el.style.transform).not.to.match(/rotateY\((-)?[1-9]/);
    flip.reset();
    expect(parent.getAttribute('style')).to.equal('overflow: visible;');
    expect(src.el.getAttribute('style')).to.equal('position: absolute;');
    expect(dst.el.getAttribute('style')).to.equal('position: absolute;');
  });

  it('turns both layers up like the faces of a cube', () => {
    const { parent, src, dst } = layers();
    Object.defineProperty(src.el, 'offsetHeight', { value: 400 });
    const cube = new Cube({ duration: 1000 });
    cube.init(src, dst);
    expect(parent.style.perspective).to.match(/px$/);
    // The incoming layer starts on the bottom face, before the first frame.
    expect(dst.el.style.transform).to.equal(
      'translate3d(0px, 200px, -200px) rotateX(-90deg)'
    );
    // Both turn about the cube's centre, half the height behind the screen:
    // the outgoing face moves up and the incoming one rises from below.
    cube.seek(500);
    expect(src.el.style.transform).to.equal(
      'translate3d(0px, -141.42136px, -58.57864px) rotateX(45deg)'
    );
    expect(dst.el.style.transform).to.equal(
      'translate3d(0px, 141.42136px, -58.57864px) rotateX(-45deg)'
    );
    expect(src.el.style.opacity).to.equal('1');
    expect(dst.el.style.opacity).to.equal('1');
    cube.seek(1000);
    expect(src.el.style.transform).to.match(/rotateX\(90deg\)/);
    expect(dst.el.style.transform).to.equal('translate3d(0px, 0px, 0px)');
    // The outgoing face ends as the top face, seen from below: its back
    // would cover the incoming item, so it is hidden once it turns away.
    expect(src.el.style.opacity).to.equal('0');
    expect(dst.el.style.opacity).to.equal('1');
    cube.seek(0);
    expect(dst.el.style.opacity).to.equal('0');
    cube.reset();
    expect(parent.getAttribute('style')).to.equal('overflow: visible;');
    expect(src.el.getAttribute('style')).to.equal('position: absolute;');
    expect(dst.el.getAttribute('style')).to.equal('position: absolute;');
  });

  it('does not carry a cube turn into the next transition of a layer', () => {
    const { src, dst } = layers();
    const cube = new Cube({ duration: 1000 });
    cube.init(src, dst);
    cube.seek(1000);
    cube.reset();

    // The playlist loops: the layer that turned away comes back in.
    const scroll = new SideScroll({ duration: 1000 });
    scroll.init(dst, src);
    scroll.seek(1000);
    expect(src.el.style.transform).not.to.match(/rotate/);
    scroll.reset();

    const sweep = new SweepRight({ duration: 1000 });
    sweep.init(src, dst);
    sweep.seek(500);
    expect(src.el.style.transform).not.to.match(/rotate/);
    sweep.reset();
  });

  it('hides a cube face from the angle where it shows its back', () => {
    // 360px high area, viewer 1280px in front: cos(limit) = 360 / 2920.
    expect(cubeFaceLimit(360, 1280)).to.be.closeTo(82.92, 0.01);
    expect(cubeFaceLimit(360, undefined)).to.equal(90);
  });

  it('fades the incoming layer in over the outgoing one', () => {
    const { src, dst } = layers();
    const fade = new CrossFade({ duration: 1000 });
    fade.init(src, dst);
    fade.seek(500);
    const opacity = Number(dst.el.style.opacity);
    expect(opacity).to.be.greaterThan(0).and.lessThan(1);
    expect(Number(dst.el.style.zIndex)).to.be.greaterThan(
      Number(src.el.style.zIndex)
    );
    fade.seek(1000);
    // Opaque layers: the outgoing one stays put instead of dipping to black.
    expect(src.el.style.opacity).to.equal('1');
    expect(dst.el.style.opacity).to.equal('1');
    fade.reset();
    expect(dst.el.getAttribute('style')).to.equal('position: absolute;');
  });
});

describe('describeDebugTransition', () => {
  const base = {
    type: 'crossfade',
    preset: 'medium',
    duration: 1000,
    run: 3,
    cut: 1,
    forced: 0,
    preloads: 4,
    peakPreload: 820,
  };

  it('describes the transition, its state and counters', () => {
    expect(describeDebugTransition(undefined)).to.deep.equal([]);
    expect(describeDebugTransition({ ...base, lastHold: 80.4 })[3]).to.equal(
      'preloads 4 · peak 820ms · hold 80ms'
    );
    expect(describeDebugTransition({ ...base, twin: true })).to.deep.equal([
      'Transition crossfade · medium 1000ms · twin',
      'state idle',
      'runs 3 · cut 1 · forced 0',
      'preloads 4 · peak 820ms',
    ]);
    expect(
      describeDebugTransition({
        ...base,
        active: { elapsed: 340.4, duration: 1000 },
      })[1]
    ).to.equal('state running 340/1000ms');
    expect(
      describeDebugTransition({
        ...base,
        next: { name: 'clip', state: 'preparing', ms: 120 },
      })[1]
    ).to.equal('state preload "clip" 120ms');
    expect(
      describeDebugTransition({
        ...base,
        next: { name: 'clip', state: 'ready', ms: 300 },
      })[1]
    ).to.equal('state ready "clip" prep 300ms');
    expect(
      describeDebugTransition({
        ...base,
        type: 'none',
        preset: undefined,
        duration: undefined,
      })[0]
    ).to.equal('Transition none · cut');
  });
});

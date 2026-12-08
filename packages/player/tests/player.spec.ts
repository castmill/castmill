import { expect } from 'chai';
import { describe, it, afterEach } from 'mocha';
import { firstValueFrom, NEVER, of, ReplaySubject, Subscription } from 'rxjs';
import { take, tap } from 'rxjs/operators';
import { spy, stub, restore, useFakeTimers } from 'sinon';

import {
  getImageBackgroundSize,
  Layer,
  Player,
  Playlist,
  playVideo,
  Renderer,
  timer,
  Widget,
} from '../dist/index.js';

describe('Layer aspect ratio sizing', () => {
  it('forwards layout layer errors through the global reporter', () => {
    const originalDocument = globalThis.document;
    const originalWindow = globalThis.window;
    const reportError = spy();
    const error = new Error('Nested widget failed');

    try {
      (globalThis as any).document = {
        createElement: () => ({ style: {}, dataset: {} }),
      };
      (globalThis as any).window = {};
      const layer = Layer.fromPlaylist(
        { name: 'layout', items: [] } as any,
        {} as any,
        { target: 'poster', reportError }
      );

      layer.emit('error', error);

      expect(
        reportError.calledOnceWithExactly({ category: 'playback', error })
      ).to.equal(true);
    } finally {
      (globalThis as any).document = originalDocument;
      (globalThis as any).window = originalWindow;
    }
  });

  it('falls back to window resize events when ResizeObserver is unavailable', () => {
    const originalDocument = globalThis.document;
    const originalWindow = globalThis.window;
    const originalResizeObserver = globalThis.ResizeObserver;
    const widgetStyle: Record<string, string> = {};
    let resizeListener: (() => void) | undefined;
    let removedListener: (() => void) | undefined;

    const layerElement = {
      style: {},
      dataset: {},
      firstElementChild: { style: widgetStyle },
      getBoundingClientRect: () => ({ width: 1920, height: 1080 }),
      getAttribute: () => null,
      parentElement: null,
    };

    try {
      (globalThis as any).document = {
        createElement: () => layerElement,
      };
      (globalThis as any).window = {
        addEventListener: (_event: string, listener: () => void) => {
          resizeListener = listener;
        },
        removeEventListener: (_event: string, listener: () => void) => {
          removedListener = listener;
        },
      };
      (globalThis as any).ResizeObserver = undefined;

      const layer = new Layer('layout', { widgetAspectRatio: '1:1' });

      expect(resizeListener).to.be.a('function');
      expect(widgetStyle.width).to.equal('1080px');
      expect(widgetStyle.height).to.equal('1080px');

      layer.unload();
      expect(removedListener).to.equal(resizeListener);
    } finally {
      (globalThis as any).document = originalDocument;
      (globalThis as any).window = originalWindow;
      (globalThis as any).ResizeObserver = originalResizeObserver;
    }
  });

  it('reattaches the resize fallback when a reused layer is shown again', () => {
    const originalDocument = globalThis.document;
    const originalWindow = globalThis.window;
    const originalResizeObserver = globalThis.ResizeObserver;
    const listeners: Array<() => void> = [];

    const layerElement = {
      style: {},
      dataset: {},
      firstElementChild: { style: {} },
      getBoundingClientRect: () => ({ width: 1920, height: 1080 }),
      getAttribute: () => null,
      parentElement: null,
    };

    try {
      (globalThis as any).document = {
        createElement: () => layerElement,
      };
      (globalThis as any).window = {
        addEventListener: (_event: string, listener: () => void) => {
          listeners.push(listener);
        },
        removeEventListener: () => {},
      };
      (globalThis as any).ResizeObserver = undefined;

      const layer = new Layer('layout', { widgetAspectRatio: '1:1' });
      layer.unload();
      layer.show(0);

      expect(listeners).to.have.length(2);
    } finally {
      (globalThis as any).document = originalDocument;
      (globalThis as any).window = originalWindow;
      (globalThis as any).ResizeObserver = originalResizeObserver;
    }
  });
});

describe('Playlist.seek', () => {
  it('should wrap an end-of-playlist offset to the first layer', async () => {
    const seek = spy((offset: number) => of([offset, 1000]));
    const playlist = new Playlist('test', {} as any);
    playlist.add({ duration: () => 1000, seek } as any);

    const [offset, duration] = await firstValueFrom(playlist.seek(1000));

    expect(offset).to.equal(0);
    expect(duration).to.equal(1000);
    expect(playlist.position).to.equal(0);
    expect(seek.calledOnceWithExactly(0)).to.equal(true);
  });
});

describe('Playlist.layerDurations', () => {
  it('returns the current duration of every layer in order', () => {
    const playlist = new Playlist('test', {} as any);
    let videoDuration = 10000;
    playlist.add({ duration: () => 5000 } as any);
    playlist.add({ duration: () => videoDuration } as any);

    expect(playlist.layerDurations()).to.eql([5000, 10000]);
    videoDuration = 8000;
    expect(playlist.layerDurations()).to.eql([5000, 8000]);
  });

  it('changes the revision when layers are added or removed', () => {
    const playlist = new Playlist('test', {} as any);
    const layer = { duration: () => 5000 } as any;
    const start = playlist.revision;
    playlist.add(layer);
    playlist.remove(layer);
    playlist.remove(layer);

    expect(playlist.revision).to.equal(start + 2);
  });
});

describe('Player.play', () => {
  it('should ignore redundant non-synced play calls while active', () => {
    const seek = spy((_: number) => NEVER);
    const play = spy((_: any, __: any, ___: any) => NEVER);

    const playlist = {
      time: 5300,
      seek,
      play,
      toggleDebug: () => {},
    } as any;

    const renderer = {
      toggleDebug: () => {},
      setViewport: () => {},
    } as any;

    const player = new Player(playlist, renderer);
    const stopSpy = spy(player, 'stop');

    player.timerSubscription = new Subscription();
    player.playing = new Subscription();

    player.play({ loop: true, synced: false });

    expect(stopSpy.called).to.equal(false);
    expect(seek.called).to.equal(false);
    expect(play.called).to.equal(false);

    player.timerSubscription.unsubscribe();
    player.playing.unsubscribe();
  });

  it('should allow synced play calls while active', () => {
    const seek = spy((_: number) => NEVER);
    const play = spy((_: any, __: any, ___: any) => NEVER);

    const playlist = {
      time: 5300,
      seek,
      play,
      toggleDebug: () => {},
    } as any;

    const renderer = {
      toggleDebug: () => {},
      setViewport: () => {},
    } as any;

    const player = new Player(playlist, renderer);
    const stopSpy = spy(player, 'stop');

    player.timerSubscription = new Subscription();
    player.playing = new Subscription();

    player.play({ loop: true, synced: true, baseline: 12345 });

    expect(stopSpy.calledOnce).to.equal(true);
    expect(seek.calledOnce).to.equal(true);
    expect(seek.firstCall.args[0]).to.equal(12345);
    expect(play.calledOnce).to.equal(true);

    player.stop();
  });
});

describe('Player loop duration refresh', () => {
  const setup = (durations: () => number | number[]) => {
    const layerDurations = () => {
      const value = durations();
      return Array.isArray(value) ? value : [value];
    };
    const seek = spy((offset: number) => of([offset, 1000]));
    const play = spy((_: any, timer$: any) => timer$);
    const playlist = {
      time: 0,
      seek,
      play,
      layerDurations,
      duration: () =>
        layerDurations().reduce((acc: number, value: number) => acc + value, 0),
      toggleDebug: () => {},
    } as any;
    const renderer = {
      toggleDebug: () => {},
      setViewport: () => {},
    } as any;
    return { player: new Player(playlist, renderer), playlist, seek, play };
  };

  it('keeps looping without a restart when item durations change', () => {
    const clock = useFakeTimers({ now: 1_000_000 });
    let duration = 1000;
    const { player, seek, play } = setup(() => duration);
    const times: number[] = [];
    player.on('time', (time: number) => times.push(time));
    try {
      player.play({ loop: true });
      clock.tick(500);
      // A video item finished loading and reported its real length. The
      // playlist reads offsets live, so restarting would only re-seek the
      // layers and cut the transition from the last item to the first.
      duration = 1500;
      clock.tick(1100);
      // The loop boundary moved with the new duration.
      expect(times.some((time) => time >= 1500)).to.equal(false);
      expect(times.some((time) => time > 1000)).to.equal(true);
      clock.tick(500);

      expect(play.calledOnce).to.equal(true);
      expect(seek.calledOnce).to.equal(true);
      expect(times.some((time, i) => i > 0 && time < times[i - 1])).to.equal(
        true
      );
    } finally {
      player.stop();
      clock.restore();
    }
  });

  it('reads the item durations only at loop boundaries', () => {
    const clock = useFakeTimers({ now: 1_000_000 });
    const { player, playlist } = setup(() => [500, 500]);
    const layerDurations = spy(playlist, 'layerDurations');
    try {
      player.play({ loop: true });
      clock.tick(900);
      // Only the snapshot taken when playback starts.
      expect(layerDurations.callCount).to.equal(1);
      clock.tick(200);
      expect(layerDurations.callCount).to.equal(2);
    } finally {
      player.stop();
      clock.restore();
    }
  });

  it('keeps looping when item offsets change but the total does not', () => {
    const clock = useFakeTimers({ now: 1_000_000 });
    let durations = [500, 500];
    const { player, play } = setup(() => durations);
    try {
      player.play({ loop: true });
      clock.tick(500);
      durations = [400, 600];
      clock.tick(600);

      expect(play.calledOnce).to.equal(true);
    } finally {
      player.stop();
      clock.restore();
    }
  });

  it('restarts finite playback with fresh offsets when durations change', () => {
    const clock = useFakeTimers({ now: 1_000_000 });
    let durations = [500, 500];
    const { player, play } = setup(() => durations);
    try {
      player.play();
      clock.tick(100);
      durations = [400, 600];
      clock.tick(100);

      expect(play.calledTwice).to.equal(true);
    } finally {
      player.stop();
      clock.restore();
    }
  });

  it('restarts when the number of items changes but the total does not', () => {
    const clock = useFakeTimers({ now: 1_000_000 });
    let durations = [1000];
    const { player, playlist, play } = setup(() => durations);
    try {
      player.play({ loop: true });
      durations = [500, 500];
      playlist.time = 900;
      clock.tick(1100);

      expect(play.calledTwice).to.equal(true);
    } finally {
      player.stop();
      clock.restore();
    }
  });

  it('restarts at the loop boundary when a layer is replaced', () => {
    const clock = useFakeTimers({ now: 1_000_000 });
    let durations = [500, 500];
    const { player, playlist, play } = setup(() => durations);
    playlist.revision = 1;
    try {
      player.play({ loop: true });
      clock.tick(500);
      // One layer removed and another added before the next wrap.
      playlist.revision = 3;
      durations = [500, 700];
      clock.tick(400);
      expect(play.calledOnce).to.equal(true);
      clock.tick(800);

      expect(play.calledTwice).to.equal(true);
    } finally {
      player.stop();
      clock.restore();
    }
  });

  it('plays an appended layer when the running snapshot ends', () => {
    const clock = useFakeTimers({ now: 1_000_000 });
    const layer = (duration: number) => ({ duration: () => duration });
    const first = layer(10000);
    const layers: any[] = [first];
    const seek = spy((offset: number) => of([offset, 1000]));
    const playlist: any = {
      time: 0,
      revision: 1,
      layers,
      seek,
      // Like the playlist clock: the snapshot wraps at its own duration.
      play: (_: any, timer$: any) =>
        timer$.pipe(
          tap((value: number) => (playlist.time = value % first.duration()))
        ),
      layerDurations: () => layers.map((entry) => entry.duration()),
      duration: () =>
        layers.reduce((acc: number, entry: any) => acc + entry.duration(), 0),
      toggleDebug: () => {},
    };
    const player = new Player(playlist, {
      toggleDebug: () => {},
      setViewport: () => {},
    } as any);
    try {
      player.play({ loop: true });
      clock.tick(5000);
      layers.push(layer(10000));
      playlist.revision = 2;
      clock.tick(4900);
      expect(seek.calledOnce).to.equal(true);
      clock.tick(200);

      // Resumed at the new layer after 10 s, not when the 20 s timer wraps.
      expect(seek.calledTwice).to.equal(true);
      expect(seek.secondCall.args[0]).to.equal(10000);
    } finally {
      player.stop();
      clock.restore();
    }
  });

  describe('with layers appended to a running snapshot', () => {
    const layer = (duration: number) => ({ duration: () => duration });
    const setupSnapshot = () => {
      const first = layer(10000);
      const layers: any[] = [first];
      const seek = spy((offset: number) => of([offset, 1000]));
      // Like the playlist clock: the snapshot wraps at its own duration and
      // stands still while an item is held.
      const state = { held: false, mapped: 0 };
      const playlist: any = {
        time: 0,
        revision: 1,
        layers,
        seek,
        waitingForPlayableItem: false,
        play: (_: any, timer$: any) =>
          timer$.pipe(
            tap(() => {
              if (!state.held) {
                state.mapped = (state.mapped + 50) % first.duration();
              }
              playlist.time = state.mapped;
            })
          ),
        layerDurations: () => layers.map((entry) => entry.duration()),
        duration: () =>
          layers.reduce((acc: number, entry: any) => acc + entry.duration(), 0),
        toggleDebug: () => {},
      };
      const player = new Player(playlist, {
        toggleDebug: () => {},
        setViewport: () => {},
      } as any);
      return { player, playlist, layers, seek, state };
    };

    it('ends the snapshot on the playlist clock, including holds', () => {
      const clock = useFakeTimers({ now: 1_000_000 });
      const { player, playlist, layers, seek, state } = setupSnapshot();
      try {
        player.play({ loop: true });
        clock.tick(5000);
        layers.push(layer(10000));
        playlist.revision = 2;
        state.held = true;
        clock.tick(12000);
        state.held = false;
        // The 20 s timer wraps while the first layer is at about 8 s.
        clock.tick(3000);
        expect(seek.calledOnce).to.equal(true);

        clock.tick(2100);
        expect(seek.calledTwice).to.equal(true);
        expect(seek.secondCall.args[0]).to.equal(10000);
      } finally {
        player.stop();
        clock.restore();
      }
    });

    it('moves on when every item of the snapshot is blocked', () => {
      const clock = useFakeTimers({ now: 1_000_000 });
      const { player, playlist, layers, seek, state } = setupSnapshot();
      try {
        player.play({ loop: true });
        clock.tick(2000);
        state.held = true;
        playlist.waitingForPlayableItem = true;
        clock.tick(1000);
        // Nothing else to play yet.
        expect(seek.calledOnce).to.equal(true);

        layers.push(layer(10000));
        playlist.revision = 2;
        clock.tick(100);
        expect(seek.calledTwice).to.equal(true);
        expect(seek.secondCall.args[0]).to.equal(10000);
      } finally {
        player.stop();
        clock.restore();
      }
    });
  });

  it('does not restart while an item duration is not finite', () => {
    const clock = useFakeTimers({ now: 1_000_000 });
    let durations = [500, 500];
    const { player, play } = setup(() => durations);
    try {
      player.play({ loop: true });
      durations = [500, Infinity];
      clock.tick(1100);

      expect(play.calledOnce).to.equal(true);
    } finally {
      player.stop();
      clock.restore();
    }
  });

  it('does not restart for sub-millisecond duration differences', () => {
    const clock = useFakeTimers({ now: 1_000_000 });
    let durations = [500, 500];
    const { player, play } = setup(() => durations);
    try {
      player.play({ loop: true });
      durations = [500.4, 499.6];
      clock.tick(1100);

      expect(play.calledOnce).to.equal(true);
    } finally {
      player.stop();
      clock.restore();
    }
  });

  it('keeps the timer running across loops when durations are unchanged', () => {
    const clock = useFakeTimers({ now: 1_000_000 });
    const { player, play } = setup(() => 1000);
    const times: number[] = [];
    player.on('time', (time: number) => times.push(time));
    try {
      player.play({ loop: true });
      clock.tick(2600);

      expect(play.calledOnce).to.equal(true);
      expect(times.some((time, i) => i > 0 && time < times[i - 1])).to.equal(
        true
      );
    } finally {
      player.stop();
      clock.restore();
    }
  });

  it('does not restart synced playback, whose position is shared', () => {
    const clock = useFakeTimers({ now: 1_000_000 });
    let duration = 1000;
    const { player, play } = setup(() => duration);
    try {
      player.play({ loop: true, synced: true, baseline: 1_000_000 });
      duration = 1500;
      clock.tick(1100);

      expect(play.calledOnce).to.equal(true);
    } finally {
      player.stop();
      clock.restore();
    }
  });

  it('starts finite playback from the normalized seek position', () => {
    const clock = useFakeTimers({ now: 1_000_000 });
    const { player, playlist } = setup(() => 1000);
    playlist.time = 1000;
    playlist.seek = () => of([0, 1000]);
    const times: number[] = [];
    player.on('time', (time: number) => times.push(time));
    try {
      player.play();
      expect(times[0]).to.equal(0);
    } finally {
      player.stop();
      clock.restore();
    }
  });
});

describe('timer with a dynamic period', () => {
  it('wraps at the current period while keeping the time continuous', () => {
    const clock = useFakeTimers({ now: 0 });
    const values: number[] = [];
    let period = 1000;
    const sub = timer(0, 0, 100, () => period).subscribe((value) =>
      values.push(value)
    );
    try {
      clock.tick(700);
      period = 3000;
      clock.tick(600);
      expect(values[values.length - 1]).to.equal(1300);
      clock.tick(1800);
      expect(values[values.length - 1]).to.equal(100);
      clock.tick(1000);
      period = 500;
      clock.tick(100);
      // A shorter period wraps the existing position instead of resetting it.
      expect(values[values.length - 1]).to.equal(200);
    } finally {
      sub.unsubscribe();
      clock.restore();
    }
  });
});

describe('timer teardown', () => {
  it('does not schedule another tick after the subscriber closes', () => {
    const clock = useFakeTimers({ now: 0 });
    try {
      timer(0, 0, 50, 1000).pipe(take(1)).subscribe();
      expect(clock.countTimers()).to.equal(0);
    } finally {
      clock.restore();
    }
  });
});

describe('Player.clear', () => {
  it('stops playback and clears the rendered layer', () => {
    const renderer = {
      clear: spy(),
      setViewport: () => {},
    } as any;
    const player = new Player({} as any, renderer);
    const stopSpy = spy(player, 'stop');

    player.clear();

    expect(stopSpy.calledOnce).to.equal(true);
    expect(renderer.clear.calledOnce).to.equal(true);
  });
});

describe('Template video playback', () => {
  it('reports rejected autoplay promises without leaving them unhandled', async () => {
    const rejection = new Error('User activation is required');
    const reports: unknown[] = [];
    const errorSpy = stub(console, 'error');
    const video = {
      play: () => Promise.reject(rejection),
    };

    try {
      playVideo(video, (report) => reports.push(report));
      await Promise.resolve();

      expect(
        errorSpy.calledWith('[Video] Failed to start playback', rejection)
      ).to.equal(true);
      expect(reports).to.deep.equal([
        {
          category: 'playback',
          code: 'video-play-rejected',
          error: rejection,
        },
      ]);
    } finally {
      errorSpy.restore();
    }
  });
});

describe('Widget messaging', () => {
  it('posts widget responses back to the parent origin from document.referrer', () => {
    const originalDocument = globalThis.document;
    const originalWindow = globalThis.window;
    const parent = { postMessage: spy() };
    let messageHandler: ((event: MessageEvent) => void) | undefined;

    try {
      (globalThis as any).document = {
        referrer: 'https://parent.example/dashboard',
      };
      (globalThis as any).window = {
        location: { origin: 'https://player.example' },
        parent,
        addEventListener: (
          _event: string,
          listener: (event: MessageEvent) => void
        ) => {
          messageHandler = listener;
        },
        removeEventListener: () => {},
      };

      class TestWidget extends Widget {}

      const widget = new TestWidget({} as any);
      widget.show({} as HTMLElement, 0);

      messageHandler?.({
        data: JSON.stringify({ counter: 1, method: 'show', args: [] }),
        origin: 'https://parent.example',
        source: parent,
      } as unknown as MessageEvent);

      expect(parent.postMessage.calledOnce).to.equal(true);
      expect(parent.postMessage.firstCall.args[1]).to.equal(
        'https://parent.example'
      );
    } finally {
      (globalThis as any).document = originalDocument;
      (globalThis as any).window = originalWindow;
    }
  });

  it('ignores widget messages from unexpected origins', () => {
    const originalDocument = globalThis.document;
    const originalWindow = globalThis.window;
    const parent = { postMessage: spy() };
    let messageHandler: ((event: MessageEvent) => void) | undefined;

    try {
      (globalThis as any).document = {
        referrer: 'https://parent.example/dashboard',
      };
      (globalThis as any).window = {
        location: { origin: 'https://player.example' },
        parent,
        addEventListener: (
          _event: string,
          listener: (event: MessageEvent) => void
        ) => {
          messageHandler = listener;
        },
        removeEventListener: () => {},
      };

      class TestWidget extends Widget {}

      const widget = new TestWidget({} as any);
      widget.show({} as HTMLElement, 0);

      messageHandler?.({
        data: JSON.stringify({ counter: 1, method: 'show', args: [] }),
        origin: 'https://other.example',
        source: parent,
      } as unknown as MessageEvent);

      expect(parent.postMessage.called).to.equal(false);
    } finally {
      (globalThis as any).document = originalDocument;
      (globalThis as any).window = originalWindow;
    }
  });

  it('ignores widget messages that do not come from the parent window', () => {
    const originalDocument = globalThis.document;
    const originalWindow = globalThis.window;
    const parent = { postMessage: spy() };
    const otherWindow = {};
    let messageHandler: ((event: MessageEvent) => void) | undefined;

    try {
      (globalThis as any).document = {
        referrer: 'https://parent.example/dashboard',
      };
      (globalThis as any).window = {
        location: { origin: 'https://player.example' },
        parent,
        addEventListener: (
          _event: string,
          listener: (event: MessageEvent) => void
        ) => {
          messageHandler = listener;
        },
        removeEventListener: () => {},
      };

      class TestWidget extends Widget {}

      const widget = new TestWidget({} as any);
      widget.show({} as HTMLElement, 0);

      messageHandler?.({
        data: JSON.stringify({ counter: 1, method: 'show', args: [] }),
        origin: 'https://parent.example',
        source: otherWindow,
      } as unknown as MessageEvent);

      expect(parent.postMessage.called).to.equal(false);
    } finally {
      (globalThis as any).document = originalDocument;
      (globalThis as any).window = originalWindow;
    }
  });
});

describe('Renderer.clear', () => {
  it('does not unload the visible layer when a single-item zone retries it', async () => {
    const layer = {
      el: { style: {}, parentElement: { removeChild: spy() } },
      unload: spy(),
      seek: () => of([0, 1000]),
      show: () => of('shown'),
      play: () => NEVER,
    };
    const renderer = new Renderer({ appendChild: spy() } as any);
    await firstValueFrom(renderer.show(layer as any, 0));

    layer.show = () => NEVER;
    renderer.resetStalledLayer(layer as any);
    const retry = renderer.play(layer as any, NEVER, 0, 100).subscribe();
    try {
      expect(renderer.getCurrentLayer()).to.equal(layer);
      expect(layer.el.style).to.have.property('visibility', 'visible');
      expect(layer.unload.called).to.equal(false);
      expect(layer.el.parentElement.removeChild.called).to.equal(false);
    } finally {
      retry.unsubscribe();
      renderer.clear();
    }
  });

  it('unloads and removes the current layer', () => {
    const removeChild = spy();
    const unload = spy();
    const reset = spy();
    const renderer = new Renderer({} as HTMLElement);
    const layer = {
      el: { parentElement: { removeChild } },
      unload,
    };

    (renderer as any).currentLayer = layer;
    (renderer as any).activeTransition = {
      transition: { reset },
      outgoing: layer,
      incoming: layer,
      done$: new ReplaySubject(1),
    };

    renderer.clear();

    expect(reset.calledOnce).to.equal(true);
    expect(unload.calledOnce).to.equal(true);
    expect(removeChild.calledOnceWithExactly(layer.el)).to.equal(true);
    expect((renderer as any).currentLayer).to.equal(undefined);
    expect((renderer as any).activeTransition).to.equal(undefined);
  });

  it('also unloads and removes a pending layer', () => {
    const currentRemoveChild = spy();
    const pendingRemoveChild = spy();
    const currentLayer = {
      el: { parentElement: { removeChild: currentRemoveChild } },
      unload: spy(),
    };
    const pendingLayer = {
      el: { parentElement: { removeChild: pendingRemoveChild } },
      unload: spy(),
    };
    const renderer = new Renderer({} as HTMLElement);

    (renderer as any).currentLayer = currentLayer;
    (renderer as any).pendingLayer = pendingLayer;

    renderer.clear();

    expect(currentLayer.unload.calledOnce).to.equal(true);
    expect(pendingLayer.unload.calledOnce).to.equal(true);
    expect(currentRemoveChild.calledOnceWithExactly(currentLayer.el)).to.equal(
      true
    );
    expect(pendingRemoveChild.calledOnceWithExactly(pendingLayer.el)).to.equal(
      true
    );
    expect((renderer as any).pendingLayer).to.equal(undefined);
  });

  it('unloads the previous pending layer before replacing it', () => {
    const firstRemoveChild = spy();
    const secondRemoveChild = spy();
    const appendChild = spy();
    const firstPendingLayer = {
      el: { style: {}, parentElement: { removeChild: firstRemoveChild } },
      unload: spy(),
      show: () => NEVER,
    };
    const secondPendingLayer = {
      el: { style: {}, parentElement: { removeChild: secondRemoveChild } },
      unload: spy(),
      show: () => NEVER,
    };
    const renderer = new Renderer({ appendChild } as any);

    renderer.show(firstPendingLayer as any, 0);
    renderer.show(secondPendingLayer as any, 0);

    expect(firstPendingLayer.unload.calledOnce).to.equal(true);
    expect(
      firstRemoveChild.calledOnceWithExactly(firstPendingLayer.el)
    ).to.equal(true);
    expect(secondPendingLayer.unload.called).to.equal(false);
    expect(secondRemoveChild.called).to.equal(false);
    expect(appendChild.calledTwice).to.equal(true);
    expect((renderer as any).pendingLayer).to.equal(secondPendingLayer);
  });

  it('clears a stale pending layer when showing the current layer again', async () => {
    const pendingRemoveChild = spy();
    const currentLayer = {
      el: { style: {}, parentElement: { removeChild: spy() } },
      unload: spy(),
    };
    const pendingLayer = {
      el: { style: {}, parentElement: { removeChild: pendingRemoveChild } },
      unload: spy(),
      show: () => NEVER,
    };
    const renderer = new Renderer({ appendChild: spy() } as any);

    (renderer as any).currentLayer = currentLayer;
    (renderer as any).pendingLayer = pendingLayer;

    await firstValueFrom(renderer.show(currentLayer as any, 0));

    expect(pendingLayer.unload.calledOnce).to.equal(true);
    expect(pendingRemoveChild.calledOnceWithExactly(pendingLayer.el)).to.equal(
      true
    );
    expect((renderer as any).pendingLayer).to.equal(undefined);
  });
});

describe('Image autozoom', () => {
  it('uses contain for serialized false and cover for serialized true', () => {
    expect(getImageBackgroundSize({ autozoom: 'false' })).to.equal('contain');
    expect(getImageBackgroundSize({ autozoom: 'true' })).to.equal('cover');
  });
});

describe('timer', () => {
  afterEach(() => restore());
  it('should keep a stable interval after delayed callbacks', () => {
    let now = 0;
    const delays: number[] = [];
    let scheduled: (() => void) | undefined;

    stub(Date, 'now').callsFake(() => now);
    stub(globalThis, 'setTimeout').callsFake(((
      fn: () => void,
      delay?: number
    ) => {
      delays.push((delay ?? 0) as number);
      scheduled = fn;
      return 1 as unknown as ReturnType<typeof setTimeout>;
    }) as any);
    stub(globalThis, 'clearTimeout').callsFake((() => {}) as any);

    const values: number[] = [];
    const sub = timer(0, 0, 100, 1000).subscribe((value) => {
      values.push(value);
    });

    // First scheduling is always the configured interval.
    expect(delays[0]).to.equal(100);
    expect(values[0]).to.equal(0);

    // Simulate callback being delayed for a long background period.
    now = 10_000;
    scheduled?.();

    // Timer should not try to "catch up" by scheduling immediate callbacks.
    expect(delays[1]).to.equal(100);
    expect(values[1]).to.equal(0);

    sub.unsubscribe();
    restore();
  });
});

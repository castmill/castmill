import { expect } from 'chai';
import { afterEach, beforeEach, describe, it } from 'mocha';
// @ts-ignore jsdom is hoisted from other workspaces without type declarations.
import { JSDOM } from 'jsdom';
import { NEVER, Subject } from 'rxjs';
import { switchMap, take } from 'rxjs/operators';
import { SinonFakeTimers, spy, stub, useFakeTimers } from 'sinon';
import {
  Layer,
  LayoutComponent,
  Player,
  Playlist,
  Renderer,
  setDebugOverlay,
  TemplateComponentType,
  tickClock,
} from '../dist/index.js';

const fakePlaylist = (duration: () => number) => ({ duration }) as any;

describe('LayoutComponent.resolveDuration', () => {
  const create = () =>
    LayoutComponent.fromJSON(
      { name: 'layout', opts: { containers: [] }, style: {} },
      {} as any,
      { target: 'poster' }
    );

  it('uses the live duration of rendered playlists', () => {
    const layout = create();
    let duration = 30000;
    layout.attachRenderedPlaylist(fakePlaylist(() => duration));
    expect(layout.resolveDuration({})).to.equal(30000);

    // Video items report their real length once metadata loads.
    duration = 37946;
    expect(layout.resolveDuration({})).to.equal(37946);
  });

  it('uses the longest rendered playlist and ignores invalid durations', () => {
    const layout = create();
    layout.attachRenderedPlaylist(fakePlaylist(() => 12000));
    layout.attachRenderedPlaylist(fakePlaylist(() => NaN));
    layout.attachRenderedPlaylist(fakePlaylist(() => 20000));
    expect(layout.resolveDuration({})).to.equal(20000);
  });

  it('keeps the last live duration after the playlist is unmounted', () => {
    const layout = create();
    const detach = layout.attachRenderedPlaylist(fakePlaylist(() => 37946));
    expect(layout.resolveDuration({})).to.equal(37946);
    detach();
    expect(layout.resolveDuration({})).to.equal(37946);
  });

  it('returns 0 without playlists', () => {
    expect(create().resolveDuration({})).to.equal(0);
  });
});

describe('Layout widget duration before rendering', () => {
  const globals = globalThis as any;
  const keys = ['window', 'document', 'Node', 'HTMLElement', 'Element'];
  const saved: Record<string, unknown> = {};
  let dom: any;
  let clock: SinonFakeTimers | undefined;

  beforeEach(() => {
    dom = new JSDOM('<!doctype html><div id="root"></div>', {
      pretendToBeVisual: true,
    });
    keys.forEach((key) => {
      saved[key] = globals[key];
      globals[key] = key === 'window' ? dom.window : dom.window[key];
    });
    globals.document = dom.window.document;
  });

  afterEach(() => {
    clock?.restore();
    clock = undefined;
    keys.forEach((key) => {
      globals[key] = saved[key];
    });
  });

  const videoItem = (name: string, duration: number) => ({
    name,
    duration,
    widget: {
      name: 'Video',
      template: {
        name: 'video',
        type: 'video',
        opts: { url: { key: 'options.video.files[@target].uri' } },
      },
    },
    config: {
      options: {
        video: {
          files: {
            poster: { uri: `https://media.test/${name}.mp4` },
            preview: { uri: `https://media.test/${name}.mp4` },
          },
        },
      },
      data: {},
    },
  });

  // Mirrors the JSON of a "Layout Widget" item whose zones bind playlists
  // through the `layoutRef` option.
  const layoutItem = () => ({
    name: 'layout',
    duration: 0,
    widget: {
      name: 'Layout Widget',
      template: {
        name: 'layout-ref-widget',
        type: 'layout',
        opts: { layoutRef: { key: 'options.layoutRef' } },
        style: { width: '100%', height: '100%' },
      },
    },
    config: {
      data: {},
      options: {
        layoutRef: {
          layoutId: 2,
          aspectRatio: '16:9',
          zones: {
            zones: [
              { id: 'z1', rect: { x: 0, y: 0, width: 50, height: 100 } },
              { id: 'z2', rect: { x: 50, y: 0, width: 50, height: 100 } },
              { id: 'z3', rect: { x: 0, y: 0, width: 10, height: 10 } },
            ],
          },
          zonePlaylistMap: {
            z1: {
              playlistId: 1,
              playlist: {
                name: 'left',
                items: [videoItem('a', 20800), videoItem('b', 6976)],
              },
            },
            z2: {
              playlistId: 2,
              playlist: { name: 'right', items: [videoItem('c', 11979)] },
            },
            // A zone without a playlist must not break the resolution.
            z3: { playlistId: 3 },
          },
        },
      },
    },
  });

  const resources = {
    getMedia: async (url: string) => url,
    refreshMedia: async (url: string) => url,
  } as any;

  it('resolves layoutRef playlists so the layout duration is known up front', () => {
    const layer = Layer.fromJSON(layoutItem() as any, resources, {
      target: 'poster',
    });
    expect(layer.duration()).to.equal(27776);
  });

  it('reports an empty layout ready without waiting for media', () => {
    const item = layoutItem();
    item.config.options.layoutRef.zones.zones = [];
    const layer = Layer.fromJSON(item as any, resources, { target: 'poster' });
    const renderer = new Renderer(dom.window.document.getElementById('root'));
    let ready = false;
    const subscription = renderer.show(layer, 0).subscribe(() => {
      ready = true;
    });
    try {
      expect(ready).to.equal(true);
    } finally {
      subscription.unsubscribe();
      renderer.clear();
      layer.unload();
    }
  });

  for (const target of ['preview', 'poster'] as const) {
    it(`only reports a ${target} layout ready after all populated zones initialize`, async () => {
      clock = useFakeTimers({
        shouldClearNativeTimers: true,
        toFake: ['setTimeout', 'clearTimeout', 'Date'],
      });
      const item = layoutItem();
      item.config.options.layoutRef.zonePlaylistMap.z1.playlist.items = [
        videoItem('a', 0),
      ];
      item.config.options.layoutRef.zonePlaylistMap.z2.playlist.items = [
        videoItem('c', 0),
      ];
      let ready = false;
      const layer = Layer.fromJSON(item as any, resources, {
        target,
        createVideoPlaybackController: (video: HTMLVideoElement) => {
          video.load = () => {
            setTimeout(
              () => {
                Object.defineProperty(video, 'duration', { value: 26 });
                Object.defineProperty(video, 'readyState', { value: 4 });
                const event = video.ownerDocument.createEvent('Event');
                event.initEvent('canplaythrough', false, false);
                video.dispatchEvent(event);
              },
              video.src.includes('/a.mp4') ? 100 : 700
            );
          };
          return {
            play: () => {},
            pause: () => {},
            seek: () => {},
            dispose: () => {},
          };
        },
      });
      const renderer = new Renderer(dom.window.document.getElementById('root'));
      const previousItem = layoutItem();
      previousItem.config.options.layoutRef.zones.zones = [];
      const previousLayer = Layer.fromJSON(previousItem as any, resources, {
        target,
      });
      renderer.show(previousLayer, 0).subscribe();
      const subscription = renderer.show(layer, 0).subscribe(() => {
        ready = true;
      });
      try {
        await clock.tickAsync(200);
        expect(ready).to.equal(false);
        expect(previousLayer.el.isConnected).to.equal(true);
        await clock.tickAsync(500);
        expect(ready).to.equal(true);
        expect(previousLayer.el.isConnected).to.equal(false);
        expect(layer.duration()).to.equal(26000);
      } finally {
        subscription.unsubscribe();
        renderer.clear();
        layer.unload();
      }
    });
  }

  // Shows a legacy layout whose containers follow "@now" through `phases`
  // (a container list per phase, switched at the given times by
  // tickClock()). Each video "name" becomes ready after loadTimes[name] ms.
  // Returns when the layout reported ready, or undefined if it never did.
  const readyTimeWithPhases = async (
    phases: { until?: number; containers: string[] }[],
    loadTimes: Record<string, number>,
    // Options of playlists without videos (e.g. an empty playlist).
    extraOptions: Record<string, unknown> = {}
  ) => {
    clock = useFakeTimers({
      now: 0,
      shouldClearNativeTimers: true,
      toFake: [
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'Date',
      ],
    });
    // The "@now" clock is shared across tests: restart it so each phase
    // switch below changes it.
    tickClock();
    const container = (zone: string) => ({
      playlist: { key: `options.${zone}` },
      style: { width: '50%', height: '100%' },
    });
    const containers = phases.reduceRight<any>(
      (rest, phase) =>
        rest === undefined
          ? phase.containers.map(container)
          : {
              cond: {
                key: '@now',
                lt: phase.until,
                // oxlint-disable-next-line unicorn/no-thenable
                then: phase.containers.map(container),
                else: rest,
              },
            },
      undefined
    );
    const options: Record<string, unknown> = { ...extraOptions };
    Object.keys(loadTimes).forEach((name) => {
      options[name] = { name, items: [videoItem(name, 0)] };
    });
    const item = {
      name: 'layout',
      duration: 0,
      widget: {
        name: 'layout',
        template: { name: 'layout', type: 'layout', opts: { containers } },
      },
      config: { data: {}, options },
    };
    const layer = Layer.fromJSON(item as any, resources, {
      target: 'poster',
      createVideoPlaybackController: (video: HTMLVideoElement) => {
        video.load = () => {
          const name = /\/(\w+)\.mp4$/.exec(video.src)![1];
          setTimeout(() => {
            Object.defineProperty(video, 'duration', { value: 30 });
            Object.defineProperty(video, 'readyState', { value: 4 });
            const event = video.ownerDocument.createEvent('Event');
            event.initEvent('canplaythrough', false, false);
            video.dispatchEvent(event);
          }, loadTimes[name]);
        };
        return {
          play: () => {},
          pause: () => {},
          seek: () => {},
          dispose: () => {},
        };
      },
    });
    const renderer = new Renderer(dom.window.document.getElementById('root'));
    let readyAt: number | undefined;
    const subscription = renderer.show(layer, 0).subscribe(() => {
      readyAt ??= Date.now();
    });
    try {
      for (const phase of phases) {
        if (phase.until === undefined) break;
        await clock.tickAsync(phase.until - Date.now());
        tickClock();
      }
      await clock.tickAsync(10000);
      return readyAt;
    } finally {
      subscription.unsubscribe();
      renderer.clear();
      layer.unload();
    }
  };

  it("does not keep a zone's readiness after its playlist is replaced", async () => {
    // Zone 0 ("a") is ready at 100ms and is replaced by "d" at 500ms while
    // zone 1 ("c") still loads until 2000ms; "d" loads until 3500ms.
    const readyAt = await readyTimeWithPhases(
      [{ until: 500, containers: ['a', 'c'] }, { containers: ['d', 'c'] }],
      { a: 100, c: 2000, d: 3000 }
    );
    expect(readyAt).to.equal(3500);
  });

  it('does not keep the readiness of a removed zone', async () => {
    // Zone 1 ("b") is ready at 100ms, removed at 500ms and refilled with
    // "c" at 1000ms, which loads until 6000ms; zone 0 ("a") is ready at
    // 3000ms.
    const readyAt = await readyTimeWithPhases(
      [
        { until: 500, containers: ['a', 'b'] },
        { until: 1000, containers: ['a'] },
        { containers: ['a', 'c'] },
      ],
      { a: 3000, b: 100, c: 5000 }
    );
    expect(readyAt).to.equal(6000);
  });

  it('reports ready when the only loading zone is removed', async () => {
    // Zone 0 ("a") is ready at 100ms; zone 1 ("c") never loads and is
    // removed at 500ms.
    const readyAt = await readyTimeWithPhases(
      [{ until: 500, containers: ['a', 'c'] }, { containers: ['a'] }],
      { a: 100, c: 60000 }
    );
    expect(readyAt).to.equal(500);
  });

  it('reports ready when all of its loading zones are removed', async () => {
    const readyAt = await readyTimeWithPhases(
      [{ until: 500, containers: ['c'] }, { containers: [] }],
      { c: 60000 }
    );
    expect(readyAt).to.equal(500);
  });

  it("reports ready when a loading zone's playlist is replaced with an empty one", async () => {
    const readyAt = await readyTimeWithPhases(
      [{ until: 500, containers: ['a', 'c'] }, { containers: ['a', 'empty'] }],
      { a: 100, c: 60000 },
      { empty: { name: 'empty', items: [] } }
    );
    expect(readyAt).to.equal(500);
  });

  it('reports ready when loading zones are reordered after loading', async () => {
    // Swapping the zones replaces both slots' playlists; both are ready
    // again once their new videos load.
    const readyAt = await readyTimeWithPhases(
      [{ until: 500, containers: ['a', 'c'] }, { containers: ['c', 'a'] }],
      { a: 100, c: 1000 }
    );
    expect(readyAt).to.equal(1500);
  });

  it('does not restart the layout videos after a 10s default duration', async () => {
    clock = useFakeTimers({
      now: 0,
      shouldClearNativeTimers: true,
      toFake: [
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'Date',
      ],
    });
    const plays: string[] = [];
    const name = (video: HTMLVideoElement) =>
      /\/(\w+)\.mp4$/.exec(video.src)![1];
    // Solid clones cached template nodes, which may belong to another test's
    // document, so the media behavior is stubbed per element.
    const globalsWithVideo = {
      target: 'poster' as const,
      createVideoPlaybackController: (video: HTMLVideoElement) => {
        video.load = () => {
          setTimeout(() => {
            const seconds = { a: 20.8, b: 6.976, c: 11.979 }[name(video)];
            Object.defineProperty(video, 'duration', { value: seconds });
            Object.defineProperty(video, 'readyState', { value: 4 });
            const event = video.ownerDocument.createEvent('Event');
            event.initEvent('canplaythrough', false, false);
            video.dispatchEvent(event);
          }, 500);
        };
        return {
          play: () => plays.push(name(video)),
          pause: () => {},
          seek: () => {},
          dispose: () => {},
        };
      },
    };

    // The device wraps each channel playlist in a layout layer.
    const queue = new Playlist('queue', resources);
    queue.add(
      Layer.fromPlaylist(
        { name: 'channel', items: [layoutItem()] } as any,
        resources,
        globalsWithVideo
      )
    );
    const player = new Player(
      queue,
      new Renderer(dom.window.document.getElementById('root'))
    );
    player.play({ loop: true });
    await clock.tickAsync(19000);
    player.stop();

    // Before the fix the layout was scheduled for 10s, so the player
    // restarted it and "a" played again at 10s.
    expect(plays.filter((name) => name === 'a')).to.have.length(1);
    expect(plays.filter((name) => name === 'b')).to.have.length(0);
  });

  it('keeps container media playing when only the container style changes', async () => {
    clock = useFakeTimers({
      now: 0,
      shouldClearNativeTimers: true,
      toFake: [
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'Date',
      ],
    });
    const plays: string[] = [];
    const loads: string[] = [];
    const name = (video: HTMLVideoElement) =>
      /\/(\w+)\.mp4$/.exec(video.src)![1];
    const globalsWithVideo = {
      target: 'poster' as const,
      createVideoPlaybackController: (video: HTMLVideoElement) => {
        video.load = () => {
          loads.push(name(video));
          setTimeout(() => {
            Object.defineProperty(video, 'duration', { value: 60 });
            Object.defineProperty(video, 'readyState', { value: 4 });
            const event = video.ownerDocument.createEvent('Event');
            event.initEvent('canplaythrough', false, false);
            video.dispatchEvent(event);
          }, 100);
        };
        return {
          play: () => plays.push(name(video)),
          pause: () => {},
          seek: () => {},
          dispose: () => {},
        };
      },
    };
    // The container's rect and style follow a reactive binding ("@now"), so
    // they re-resolve while its playlist stays the same.
    const item = {
      name: 'layout',
      duration: 0,
      widget: {
        name: 'layout',
        template: {
          name: 'layout',
          type: 'layout',
          opts: {
            containers: [
              {
                playlist: { key: 'options.zone' },
                style: { 'z-index': { key: '@now' } },
                rect: { width: '50%', height: '100%', top: '0%', left: '0%' },
              },
            ],
          },
        },
      },
      config: {
        data: {},
        options: { zone: { name: 'zone', items: [videoItem('a', 60000)] } },
      },
    };
    const queue = new Playlist('queue', resources);
    queue.add(
      Layer.fromPlaylist(
        { name: 'channel', items: [item] } as any,
        resources,
        globalsWithVideo
      )
    );
    const root = dom.window.document.getElementById('root')!;
    const player = new Player(queue, new Renderer(root));
    try {
      player.play({ loop: true });
      await clock.tickAsync(1000);
      const video = root.querySelector('video');
      expect(video).to.not.equal(null);
      expect(plays).to.deep.equal(['a']);

      tickClock();
      await clock.tickAsync(1000);

      expect(root.querySelector('video')).to.equal(video);
      expect(video!.isConnected).to.equal(true);
      expect(loads).to.deep.equal(['a']);
      expect(plays).to.deep.equal(['a']);
    } finally {
      player.stop();
    }
  });

  it('keeps the last visible layer through failed retries in a nested layout', async () => {
    clock = useFakeTimers({
      now: 0,
      toFake: [
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'Date',
      ],
    });
    const textItem = (name: string, duration: number) => ({
      name,
      duration,
      widget: { name, template: { type: 'text', opts: { text: name } } },
      config: { options: {}, data: {} },
    });
    const channel = {
      name: 'channel',
      items: [
        {
          ...textItem('layout', 0),
          widget: {
            name: 'layout',
            template: {
              type: 'layout',
              opts: {
                containers: [
                  {
                    playlist: {
                      id: 41,
                      name: 'Zone A',
                      items: [
                        textItem('first', 2000),
                        textItem('stalled', 8000),
                      ],
                    },
                  },
                  {
                    playlist: {
                      id: 42,
                      name: 'Zone B',
                      items: [textItem('sibling B', 300_000)],
                    },
                  },
                  {
                    playlist: {
                      id: 43,
                      name: 'Zone C',
                      items: [textItem('sibling C', 300_000)],
                    },
                  },
                ],
              },
            },
          },
        },
      ],
    };
    const show = Layer.prototype.show;
    const sample = Layer.prototype.samplePlayback;
    const monitor = stub(Layer.prototype, 'samplePlayback').callsFake(function (
      this: Layer
    ) {
      if (this.name === 'stalled')
        return [
          {
            label: 'Image cache lookup 45000ms',
            pending: 'Image cache lookup',
          },
          { label: 'Carousel photo 1/3 (2 prepared)' },
        ];
      return sample.call(this);
    });
    const siblings = new Map<string, HTMLElement>();
    let previous: HTMLElement | undefined;
    let replacement: HTMLElement | undefined;
    let attempts = 0;
    const intercept = stub(Layer.prototype, 'show').callsFake(function (
      this: Layer,
      offset: number,
      retry?: boolean
    ) {
      if (this.name === 'first') previous = this.el;
      if (this.name === 'stalled') {
        replacement = this.el;
        if (++attempts < 3) return NEVER;
      }
      if (this.name.indexOf('sibling') === 0) siblings.set(this.name, this.el);
      return show.call(this, offset, retry);
    });
    const reportError = spy();
    const queue = new Playlist('queue', resources);
    queue.add(
      Layer.fromPlaylist(channel as any, resources, {
        target: 'poster',
        recoverStalledPlayback: true,
        reportError,
      })
    );
    const document: Document = dom.window.document;
    const root = document.getElementById('root')!;
    const player = new Player(queue, new Renderer(root));

    try {
      setDebugOverlay(true);
      player.play({ loop: true });
      await clock.tickAsync(4000);
      const healthy = [...siblings.values()];
      const lastGood = previous!;
      expect(healthy).to.have.length(2);
      expect(attempts).to.equal(1);
      expect(reportError.called).to.equal(false);
      expect(root.textContent).to.contain('showing');
      expect(lastGood.style.visibility).to.equal('visible');

      await clock.tickAsync(45_000);
      expect(attempts).to.equal(2);
      expect(reportError.calledOnce).to.equal(true);
      expect(reportError.firstCall.args[0]).to.deep.include({
        code: 'playlist-stall-restart',
        error: 'Restarting stalled playlist item (showing): Image cache lookup',
        context: { playlistId: 41, layerName: 'stalled' },
      });
      expect(lastGood.isConnected).to.equal(true);
      expect(lastGood.style.visibility).to.equal('visible');
      expect(replacement?.style.visibility).to.equal('hidden');
      expect([...siblings.values()]).to.deep.equal(healthy);
      healthy.forEach((el) => expect(el.isConnected).to.equal(true));
      const visible = Array.from(
        root.querySelectorAll<HTMLElement>('[data-castmill-debug-overlay]')
      ).filter((el) => el.style.display === 'block');
      expect(visible).to.have.length(3);
      expect(
        visible
          .map((el) => el.textContent)
          .filter((text) => text?.includes('Last restart: showing'))
      ).to.have.length(1);

      await clock.tickAsync(115_000);
      expect(reportError.calledOnce).to.equal(true);
      expect(lastGood.isConnected).to.equal(true);
      await clock.tickAsync(5000);
      expect(reportError.callCount).to.equal(2);
      expect(attempts).to.equal(3);
      expect(replacement?.style.visibility).to.equal('visible');
      expect(lastGood.isConnected).to.equal(false);
      expect([...siblings.values()]).to.deep.equal(healthy);

      player.clear();
      await clock.tickAsync(130_000);
      expect(reportError.callCount).to.equal(2);
      expect(attempts).to.equal(3);
    } finally {
      setDebugOverlay(false);
      player.clear();
      intercept.restore();
      monitor.restore();
    }
  });

  it('replaces a visible item whose refreshed page is stuck without blanking it', async () => {
    clock = useFakeTimers({
      now: 0,
      toFake: ['setInterval', 'clearInterval', 'Date'],
    });
    const reportError = spy();
    const playlist = Playlist.fromJSON(
      {
        id: 41,
        name: 'Zone',
        status: 'live',
        items: [
          {
            id: 1,
            name: 'item',
            duration: 300_000,
            offset: 0,
            slack: 0,
            widget: {
              id: 1,
              name: 'text',
              template: {
                name: 'text',
                type: TemplateComponentType.Text,
                opts: { text: 'Page' },
              },
            },
            config: { widget_id: 1, options: {}, data: {} },
          },
        ],
      },
      resources,
      { target: 'poster', recoverStalledPlayback: true, reportError }
    );
    const [outgoing] = playlist.layers;
    const replaced = spy();
    playlist.on('layer:replaced', replaced);
    const renderer = new Renderer(dom.window.document.getElementById('root'));
    const ticks = new Subject<number>();
    const playback = playlist.play(renderer, ticks, { loop: true }).subscribe();
    try {
      expect(renderer.getCurrentLayer()).to.equal(outgoing);
      stub(outgoing, 'samplePlayback').returns([
        { label: 'Page 1/1 waiting', deadline: 45_000 },
      ]);
      stub(outgoing, 'seek').returns(NEVER);
      const ready = new Subject<void>();
      const show = Layer.prototype.show;
      const prepare = stub(Layer.prototype, 'show').callsFake(function (
        this: Layer,
        offset: number,
        retry?: boolean
      ) {
        return ready.pipe(
          take(1),
          switchMap(() => show.call(this, offset, retry))
        );
      });
      try {
        await clock.tickAsync(45_000);

        const [replacement] = playlist.layers;
        expect(replacement).not.to.equal(outgoing);
        expect(replaced.calledOnceWithExactly(outgoing, replacement)).to.equal(
          true
        );
        expect(reportError.firstCall.args[0]).to.deep.include({
          code: 'playlist-stall-restart',
          context: { playlistId: 41, layerName: 'item' },
        });
        expect(renderer.getCurrentLayer()).to.equal(outgoing);
        expect(outgoing.el.isConnected).to.equal(true);
        expect(outgoing.el.style.visibility).to.equal('visible');
        expect(replacement.el.style.visibility).to.equal('hidden');

        ready.next();
        expect(renderer.getCurrentLayer()).to.equal(replacement);
        // The outgoing item stays on top until the replacement has painted.
        expect(outgoing.el.isConnected).to.equal(true);
        await clock.tickAsync(100);
        expect(outgoing.el.isConnected).to.equal(false);
        expect(replacement.el.style.visibility).to.equal('visible');
      } finally {
        prepare.restore();
      }
    } finally {
      playback.unsubscribe();
      renderer.clear();
    }
  });

  it('waits for blocked nested playlist content before finite completion', async () => {
    clock = useFakeTimers({
      now: 0,
      shouldClearNativeTimers: true,
      toFake: [
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'Date',
      ],
    });
    const block = {
      category: 'playback' as const,
      code: 'video-decoder-limit',
      error: new Error('blocked'),
    };
    let blocked = false;
    let finished = false;
    const globalsWithVideo = {
      target: 'poster' as const,
      createVideoPlaybackController: (
        video: HTMLVideoElement,
        context: { setBlocked?: (value?: typeof block) => void }
      ) => {
        video.load = () => {
          setTimeout(() => {
            Object.defineProperty(video, 'duration', { value: 10 });
            Object.defineProperty(video, 'readyState', { value: 4 });
            const event = video.ownerDocument.createEvent('Event');
            event.initEvent('canplaythrough', false, false);
            video.dispatchEvent(event);
          }, 500);
        };
        return {
          play: () => {
            if (blocked) return;
            blocked = true;
            context.setBlocked?.(block);
            setTimeout(() => context.setBlocked?.(), 15000);
          },
          pause: () => {},
          seek: () => {},
          dispose: () => {},
        };
      },
    };

    const queue = new Playlist('interruption', resources);
    queue.add(
      Layer.fromPlaylist(
        { name: 'channel', items: [videoItem('blocked', 10000)] } as any,
        resources,
        globalsWithVideo
      )
    );
    const player = new Player(
      queue,
      new Renderer(dom.window.document.getElementById('root'))
    );
    player.on('completed', () => (finished = true));

    try {
      player.play({ loop: false });
      await clock.tickAsync(12000);
      expect(finished).to.equal(false);

      await clock.tickAsync(14000);
      expect(finished).to.equal(true);
    } finally {
      player.stop();
    }
  });
});

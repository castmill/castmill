import { cleanup, render, waitFor } from '@solidjs/testing-library';
import type {
  JsonPlaylist,
  JsonWidget,
  JsonWidgetConfig,
  PlayerGlobals,
} from '@castmill/player';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WidgetView } from './widget-view';

const mocks = vi.hoisted(() => ({
  fromJSON: vi.fn(
    (
      _playlist: JsonPlaylist,
      _resourceManager?: unknown,
      _globals?: unknown
    ) => ({})
  ),
  cacheInit: vi.fn(async () => {}),
  playerHosts: [] as unknown[],
  controlsHosts: [] as unknown[],
}));

vi.mock('@castmill/cache', () => ({
  Cache: class {
    init = mocks.cacheInit;
  },
  ResourceManager: class {},
  StorageDummy: class {},
}));

vi.mock('@castmill/player', async () => {
  const actual =
    await vi.importActual<typeof import('@castmill/player')>(
      '@castmill/player'
    );
  return {
    ...actual,
    Playlist: { fromJSON: mocks.fromJSON },
    PlayerUIControls: class {
      constructor(host: unknown) {
        mocks.controlsHosts.push(host);
      }
      destroy() {}
    },
    PlayerUI: class {
      ui = document.createElement('div');
      shown$ = {
        subscribe: (next: () => void) => {
          next();
          return { unsubscribe() {} };
        },
      };
      constructor(host: unknown) {
        mocks.playerHosts.push(host);
      }
      seek() {
        return {
          subscribe: ({ complete }: { complete: () => void }) => complete(),
        };
      }
      stop() {}
      destroy() {}
    },
  };
});

afterEach(() => {
  mocks.playerHosts.length = 0;
  mocks.controlsHosts.length = 0;
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

// A minimal widget and config for the preview.
const widget = { id: 1, name: 'Image', template: {} } as unknown as JsonWidget;
const config = { options: {} } as unknown as JsonWidgetConfig;

describe('WidgetView', () => {
  it.each([
    { id: 1, name: 'Image', template: {}, options_schema: {} },
    {
      id: 2,
      name: 'Listing',
      template: {},
      options_schema: { estate_id: { type: 'string' as const } },
    },
  ])('renders the preview for $name widgets', async (widget) => {
    vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);

    const { container } = render(() => (
      <WidgetView widget={widget} config={{ options: {} }} options={{}} />
    ));

    expect(container.querySelector('[data-preview-player]')).not.toBeNull();
    await waitFor(() => expect(mocks.fromJSON).toHaveBeenCalled());
    expect(mocks.fromJSON.mock.calls[0][0].items[0].widget).toEqual(widget);
    expect(mocks.fromJSON.mock.calls[0][2]).toMatchObject({
      target: 'preview',
      freezePreviewDuringLoad: true,
    });
    // Widgets pick the design of a full 1080p screen, not of the preview.
    const player = container.querySelector(
      '[data-preview-player]'
    ) as HTMLElement;
    Object.defineProperty(player, 'clientWidth', { value: 640 });
    Object.defineProperty(player, 'clientHeight', { value: 360 });
    const globals = mocks.fromJSON.mock.calls[0][2] as PlayerGlobals;
    expect(globals.screenScale?.()).toBe(3);
    // The paused editor shows the widget's settled preview frame.
    expect((globals.showPreviewFrames as () => boolean)()).toBe(true);
  });

  it('loads widget fonts from the Castmill server', async () => {
    vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
    const widget = {
      id: 3,
      name: 'Weather',
      template: {},
      fonts: [
        { name: 'Numerals', url: '/widgets/weather/fonts/numerals.woff2' },
        { name: 'Remote', url: 'https://cdn.test/remote.woff2' },
      ],
    };

    render(() => (
      <WidgetView
        widget={widget}
        config={{ options: {} }}
        options={{}}
        baseUrl="http://localhost:4000"
      />
    ));

    await waitFor(() => expect(mocks.fromJSON).toHaveBeenCalled());
    // The player resolves root-relative font URLs against the server.
    expect(mocks.fromJSON.mock.calls[0][2].baseUrl).toBe(
      'http://localhost:4000'
    );
    // The widget being edited keeps its stored, server-relative URL.
    expect(mocks.fromJSON.mock.calls[0][0].items[0].widget).toBe(widget);
    expect(widget.fonts[0].url).toBe('/widgets/weather/fonts/numerals.woff2');
  });

  it.each([
    { aspect: '16:9', width: 600, height: 337.5 },
    { aspect: '9:16', width: 207, height: 368 },
    { aspect: undefined, width: 600, height: 368 },
  ])(
    'reserves toolbar height when fitting aspect ratio $aspect',
    async ({ aspect, width, height }) => {
      let raf: FrameRequestCallback | undefined;
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation(
        (callback) => {
          raf = callback;
          return 1;
        }
      );
      const observe = vi.fn();
      vi.stubGlobal(
        'ResizeObserver',
        class {
          observe = observe;
          disconnect() {}
        }
      );
      const { container } = render(() => (
        <WidgetView
          widget={{
            id: 1,
            name: 'Preview',
            template: {},
            aspect_ratio: aspect,
          }}
          config={{ options: {} }}
          options={{}}
        />
      ));
      const player = container.querySelector<HTMLElement>(
        '[data-preview-player]'
      )!;
      const controls = container.querySelector<HTMLElement>(
        '[data-preview-controls]'
      )!;
      const frame = player.parentElement!;
      const available = frame.parentElement!;
      frame.style.paddingBottom = '32px';
      available.style.padding = '0px';
      vi.spyOn(available, 'getBoundingClientRect').mockReturnValue({
        width: 600,
        height: 400,
      } as DOMRect);
      raf?.(0);

      expect(observe).toHaveBeenCalledWith(available);
      expect(frame.style.width).toBe(`${width}px`);
      expect(frame.style.height).toBe(`${height}px`);
      expect(frame.style.getPropertyValue('--preview-available-width')).toBe(
        '600px'
      );
      expect(controls.parentElement).toBe(frame);
    }
  );

  it('mounts each preview in its own elements, so previews can share a page', async () => {
    vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);

    const { container } = render(() => (
      <>
        <WidgetView widget={widget} config={config} options={{}} />
        <WidgetView widget={widget} config={config} options={{}} />
      </>
    ));

    await waitFor(() => expect(mocks.playerHosts).toHaveLength(2));
    const players = container.querySelectorAll('[data-preview-player]');
    const controls = container.querySelectorAll('[data-preview-controls]');
    expect(mocks.playerHosts).toEqual([...players]);
    expect(mocks.controlsHosts).toEqual([...controls]);
    expect(container.querySelector('[id]')).toBeNull();
  });

  it('renders designer node ids and reports each shown render', async () => {
    vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
    const onRendered = vi.fn();

    render(() => (
      <WidgetView
        widget={widget}
        config={config}
        options={{}}
        designer
        onRendered={onRendered}
      />
    ));

    await waitFor(() => expect(onRendered).toHaveBeenCalledTimes(1));
    expect(mocks.fromJSON.mock.calls[0][2]).toMatchObject({ designer: true });
    expect(onRendered.mock.calls[0][0]).toBeInstanceOf(HTMLElement);
  });

  it('leaves the designer global off for other previews', async () => {
    vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
    render(() => <WidgetView widget={widget} config={config} options={{}} />);
    await waitFor(() => expect(mocks.fromJSON).toHaveBeenCalled());
    expect(
      (mocks.fromJSON.mock.calls[0][2] as PlayerGlobals).designer
    ).toBeFalsy();
  });
});

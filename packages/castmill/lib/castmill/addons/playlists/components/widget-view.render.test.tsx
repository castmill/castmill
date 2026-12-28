import { cleanup, render, waitFor } from '@solidjs/testing-library';
import { createSignal } from 'solid-js';
import type { JsonPlaylist, PlayerGlobals } from '@castmill/player';
import { TemplateComponentType } from '@castmill/player';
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
  seek: vi.fn(),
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
      destroy() {}
    },
    PlayerUI: class {
      seek(position: number) {
        mocks.seek(position);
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
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('WidgetView', () => {
  it('uses the entire Messages pass and seeks to the selected page', () => {
    vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
    const [index, select] = createSignal(0);
    const options = {
      messages: [{ text: 'A' }, { text: 'B' }, { text: 'C' }],
      page_duration: 7.5,
    };
    render(() => (
      <WidgetView
        widget={{
          name: 'Messages',
          slug: 'messages',
          template: {
            type: TemplateComponentType.Group,
            name: 'messages',
            previewTime: 1500,
            opts: {},
          },
        }}
        config={{ widget_id: 1, data: {}, options }}
        options={options}
        messageIndex={index()}
      />
    ));
    expect(mocks.fromJSON.mock.calls[0][0].items[0].duration).toBe(22500);
    expect(mocks.seek).toHaveBeenLastCalledWith(0);
    select(2);
    expect(mocks.seek).toHaveBeenLastCalledWith(15000);
  });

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

    expect(container.querySelector('#player-widget')).not.toBeNull();
    await waitFor(() => expect(mocks.fromJSON).toHaveBeenCalled());
    expect(mocks.fromJSON.mock.calls[0][0].items[0].widget).toEqual(widget);
    expect(mocks.fromJSON.mock.calls[0][2]).toMatchObject({
      target: 'preview',
      freezePreviewDuringLoad: true,
    });
    // Widgets pick the design of a full 1080p screen, not of the preview.
    const player = container.querySelector('#player-widget') as HTMLElement;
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
      const player = container.querySelector<HTMLElement>('#player-widget')!;
      const controls =
        container.querySelector<HTMLElement>('#controls-widget')!;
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
});

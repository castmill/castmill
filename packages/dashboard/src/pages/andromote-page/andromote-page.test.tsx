import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@solidjs/testing-library';
import { PHONE_LANDSCAPE_QUERY, ToastProvider } from '@castmill/ui-common';
import { mockMatchMedia } from '@castmill/ui-common/testing';
import { I18nProvider } from '../../i18n';
import AndromotePage, {
  AndromoteViewer,
  QUALITY_PRESETS,
  UnregisteredAndromotePage,
} from './andromote-page';
import { FrameType, encodeVideoFrame } from './protocol';
import { asWebSocket, MockWebSocket } from './test-helpers';

const permissions = vi.hoisted(() => ({
  isLoaded: vi.fn(() => true),
  canPerformAction: vi.fn(() => true),
  hasAnyRole: vi.fn((_roles: string[]) => true),
}));

const unregisteredApi = vi.hoisted(() => ({
  createSession: vi.fn(() => new Promise(() => undefined)),
  refreshToken: vi.fn(),
  endSession: vi.fn(),
}));

vi.mock('../../hooks/usePermissions', () => ({
  usePermissions: () => permissions,
}));

vi.mock('@solidjs/router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@solidjs/router')>()),
  useParams: () => ({
    orgId: 'o1',
    deviceId: 'page-device',
    installationId: 'inst-1',
  }),
}));

vi.mock('../../services/andromote.service', () => ({
  AndromoteService: {
    createSession: vi.fn(() => new Promise(() => undefined)),
    refreshToken: vi.fn(),
    endSession: vi.fn(),
  },
  unregisteredAndromoteApi: vi.fn(() => unregisteredApi),
}));

const grant = {
  session: { id: 's1', status: 'requested' },
  token: 'tok-1',
  relay_path: '/andromote/relay/websocket',
};

const httpError = (status: number) =>
  Object.assign(new Error(`HTTP ${status}`), { status });

describe('AndromoteViewer', () => {
  let api: {
    createSession: Mock<any[], any>;
    refreshToken: Mock<any[], any>;
    endSession: Mock<any[], any>;
  };
  let jpegBlobs: Blob[];

  const renderViewer = () =>
    render(() => (
      <I18nProvider>
        <ToastProvider>
          <AndromoteViewer
            deviceId="d1"
            api={api}
            baseUrl="https://api.test"
            WebSocketImpl={asWebSocket}
            videoEnvironment={{
              createImageBitmap: async (blob: Blob) => {
                jpegBlobs.push(blob);
                return { width: 10, height: 20, close: vi.fn() } as any;
              },
            }}
          />
        </ToastProvider>
      </I18nProvider>
    ));

  const connect = async () => {
    renderViewer();
    await waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    const ws = MockWebSocket.last;
    ws.open();
    ws.system({ t: 'peer', role: 'device', state: 'connected' });
    await screen.findByText('Connected');
    return ws;
  };

  beforeEach(() => {
    MockWebSocket.reset();
    localStorage.clear();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    jpegBlobs = [];
    api = {
      createSession: vi.fn().mockResolvedValue(grant),
      refreshToken: vi.fn().mockResolvedValue({ token: 'tok-2' }),
      endSession: vi.fn().mockResolvedValue(undefined),
    };
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('connects, falls back to JPEG and renders frames', async () => {
    const ws = await connect();
    expect(api.createSession).toHaveBeenCalledWith('d1');
    expect(document.title).toBe('Andromote remote session');
    expect(screen.getByText('Waiting for the device screen…')).toBeVisible();

    ws.event({ t: 'hello', model: 'Pixel 8' });
    expect(await screen.findByText('Andromote on Pixel 8')).toBeInTheDocument();

    ws.receiveJson(FrameType.VideoConfig, {
      codec: 'h264',
      codec_string: 'avc1.42E01F',
      width: 720,
      height: 1280,
    });
    await waitFor(() =>
      expect(ws.controls()).toContainEqual({ t: 'video', codec: 'jpeg' })
    );
    await waitFor(() =>
      expect(screen.queryByTestId('andromote-overlay')).toBeNull()
    );

    ws.receiveJson(FrameType.VideoConfig, {
      codec: 'jpeg',
      width: 720,
      height: 1280,
    });
    ws.receive(
      encodeVideoFrame({
        key: true,
        config: false,
        ptsUs: 1,
        data: new Uint8Array([0xff, 0xd8, 0xff]),
      })
    );
    await waitFor(() => expect(jpegBlobs.length).toBe(1));
    expect(jpegBlobs[0].type).toBe('image/jpeg');
    await waitFor(() =>
      expect(screen.getByText(/\d+ fps/)).toBeInTheDocument()
    );
  });

  it('names the window after the device and uses the Andromote favicon', async () => {
    const icon = document.createElement('link');
    icon.rel = 'shortcut icon';
    icon.setAttribute('href', '/castmill.png');
    document.head.appendChild(icon);
    document.title = 'Castmill';
    api.createSession.mockResolvedValue({ ...grant, device_name: ' Lobby ' });

    const ws = await connect();
    expect(icon.getAttribute('href')).toMatch(/andromote_favicon/);
    expect(document.title).toBe('Lobby - remote session');
    expect(screen.getByText('Remote session to Lobby')).toBeInTheDocument();

    ws.event({ t: 'hello', model: 'Pixel 8' });
    await waitFor(() =>
      expect(screen.getByText('Remote session to Lobby')).toBeInTheDocument()
    );
    expect(screen.queryByText('Andromote on Pixel 8')).toBeNull();

    cleanup();
    expect(icon.getAttribute('href')).toBe('/castmill.png');
    expect(document.title).toBe('Castmill');
    icon.remove();
  });

  it('adds a favicon when the document has none', async () => {
    await connect();
    const icon = document.head.querySelector('link[rel="icon"]');
    expect(icon?.getAttribute('href')).toMatch(/andromote_favicon/);
    cleanup();
    expect(document.head.querySelector('link[rel="icon"]')).toBeNull();
  });

  it('hides the controls behind a toggle on phones in landscape', async () => {
    const media = mockMatchMedia((query) => query === PHONE_LANDSCAPE_QUERY);
    try {
      await connect();
      const header = document.getElementById('andromote-controls')!;
      expect(header).toHaveAttribute('hidden');

      const toggle = screen.getByRole('button', { name: 'Show controls' });
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      fireEvent.click(toggle);
      expect(header).not.toHaveAttribute('hidden');
      expect(toggle).toHaveAttribute('aria-expanded', 'true');
      expect(toggle).toHaveAccessibleName('Hide controls');

      fireEvent.click(toggle);
      expect(header).toHaveAttribute('hidden');

      // Rotating back to portrait shows the controls without the toggle.
      media.set(false);
      await waitFor(() =>
        expect(
          screen.queryByRole('button', { name: 'Show controls' })
        ).toBeNull()
      );
      expect(header).not.toHaveAttribute('hidden');
    } finally {
      media.restore();
    }
  });

  it('sends navigation buttons and quality changes', async () => {
    const ws = await connect();
    fireEvent.click(screen.getByRole('button', { name: 'Home' }));
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(ws.controls()).toContainEqual({ t: 'nav', action: 'home' });
    expect(ws.controls()).toContainEqual({ t: 'nav', action: 'back' });

    fireEvent.change(screen.getByLabelText('Quality'), {
      target: { value: 'high' },
    });
    expect(ws.controls()).toContainEqual({
      t: 'video',
      auto: false,
      ...QUALITY_PRESETS.high,
    });
    expect(localStorage.getItem('castmill.andromote.quality')).toBe('high');
  });

  it('applies the stored quality when connecting', async () => {
    localStorage.setItem('castmill.andromote.quality', 'low');
    const ws = await connect();
    expect(ws.controls()).toContainEqual({
      t: 'video',
      auto: false,
      ...QUALITY_PRESETS.low,
    });
  });

  it('applies the stored very low preset', async () => {
    localStorage.setItem('castmill.andromote.quality', 'veryLow');
    const ws = await connect();
    expect(ws.controls()).toContainEqual({
      t: 'video',
      auto: false,
      ...QUALITY_PRESETS.veryLow,
    });
  });

  it('uses automatic quality by default and for unknown stored values', async () => {
    localStorage.setItem('castmill.andromote.quality', 'constructor');
    const ws = await connect();
    expect(ws.controls()).toContainEqual({
      t: 'video',
      auto: true,
      ...QUALITY_PRESETS.medium,
    });
    const select = screen.getByLabelText('Quality') as HTMLSelectElement;
    expect(select.value).toBe('auto');
    expect(select.selectedOptions[0].textContent).toBe(
      'Automatic (recommended)'
    );
  });

  it('shows the level picked by automatic quality', async () => {
    const ws = await connect();
    ws.receiveJson(FrameType.VideoConfig, {
      codec: 'jpeg',
      width: 405,
      height: 720,
      auto_quality: 'low',
    });
    const select = screen.getByLabelText('Quality') as HTMLSelectElement;
    await waitFor(() =>
      expect(select.selectedOptions[0].textContent).toBe(
        'Automatic: Low (720p)'
      )
    );

    fireEvent.change(select, { target: { value: 'high' } });
    fireEvent.change(select, { target: { value: 'auto' } });
    expect(select.selectedOptions[0].textContent).toBe(
      'Automatic (recommended)'
    );
    expect(
      ws
        .controls()
        .filter((c) => c.t === 'video')
        .pop()
    ).toEqual({
      t: 'video',
      auto: true,
      ...QUALITY_PRESETS.medium,
    });
    expect(localStorage.getItem('castmill.andromote.quality')).toBe('auto');
  });

  it('shows the device clipboard, errors and toggles panels', async () => {
    const ws = await connect();
    fireEvent.click(screen.getByRole('button', { name: 'Clipboard' }));
    await waitFor(() =>
      expect(ws.controls()).toContainEqual({ t: 'clipboard_get' })
    );
    ws.event({ t: 'clipboard', text: 'remote text' });
    expect(await screen.findByTestId('device-clipboard')).toHaveTextContent(
      'remote text'
    );
    fireEvent.click(screen.getByRole('button', { name: 'Files' }));
    await waitFor(() =>
      expect(ws.controls().some((m) => m.t === 'fs_list')).toBe(true)
    );
    const listReq = ws.controls().find((m) => m.t === 'fs_list');
    ws.event({
      t: 'fs_result',
      req: listReq.req,
      ok: true,
      entries: [{ name: 'movie.mp4', dir: false, size: 10, mtime: 0 }],
    });
    expect(await screen.findByText('movie.mp4')).toBeInTheDocument();

    ws.event({ t: 'error', code: 'input_failed' });
    expect(
      await screen.findByText('The device reported an error (input_failed).')
    ).toBeInTheDocument();
  });

  it('shows the latency from pong events', async () => {
    const ws = await connect();
    ws.event({ t: 'pong', ts: Date.now() - 42 });
    expect(await screen.findByText(/Latency \d+ ms/)).toBeInTheDocument();
  });

  it('shows the device offline state', async () => {
    const ws = await connect();
    ws.system({ t: 'peer', role: 'device', state: 'disconnected' });
    expect(
      await screen.findByText(
        'The device lost its connection. The session resumes when it reconnects.'
      )
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Home' })).toBeDisabled();
  });

  it('shows the ended state and starts a new session', async () => {
    const ws = await connect();
    ws.system({ t: 'ended', reason: 'max_duration' });
    expect(
      await screen.findByText('The session reached its maximum duration.')
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'End session' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Start new session' }));
    await waitFor(() => expect(MockWebSocket.instances.length).toBe(2));
    expect(api.createSession).toHaveBeenCalledTimes(2);
  });

  it('maps unknown end reasons to a generic message', async () => {
    const ws = await connect();
    ws.system({ t: 'ended', reason: 'something_new' });
    expect(
      await screen.findByText('The session is no longer available.')
    ).toBeInTheDocument();
  });

  it('shows start errors with a retry button', async () => {
    api.createSession.mockRejectedValueOnce(httpError(409));
    renderViewer();
    expect(
      await screen.findByText(/The device is not ready for remote sessions/)
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
  });

  it('does not offer retry when access is forbidden', async () => {
    api.createSession.mockRejectedValueOnce(httpError(403));
    renderViewer();
    expect(
      await screen.findByText(
        'You are not allowed to start a remote session on this device.'
      )
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('ends the session after confirmation', async () => {
    await connect();
    fireEvent.click(screen.getByRole('button', { name: 'End session' }));
    expect(
      await screen.findByText('The connection to the device will be closed.')
    ).toBeInTheDocument();
    let buttons: HTMLElement[] = [];
    await waitFor(() => {
      buttons = screen.getAllByRole('button', { name: 'End session' });
      expect(buttons.length).toBe(2);
    });
    fireEvent.click(buttons[1]);
    await waitFor(() =>
      expect(api.endSession).toHaveBeenCalledWith('d1', 's1')
    );
    expect(
      await screen.findByText('The session was ended.')
    ).toBeInTheDocument();
  });

  it('toggles full screen and reports failures', async () => {
    await connect();
    const request = vi.fn().mockRejectedValue(new Error('denied'));
    (HTMLElement.prototype as any).requestFullscreen = request;
    fireEvent.click(screen.getByRole('button', { name: 'Full screen' }));
    expect(
      await screen.findByText('Full screen is not available.')
    ).toBeInTheDocument();

    const exit = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      get: () => document.body,
    });
    (document as any).exitFullscreen = exit;
    document.dispatchEvent(new Event('fullscreenchange'));
    fireEvent.click(
      await screen.findByRole('button', { name: 'Exit full screen' })
    );
    expect(exit).toHaveBeenCalled();
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      get: () => null,
    });
    delete (HTMLElement.prototype as any).requestFullscreen;
  });

  it('toggles keyboard capture from the toolbar', async () => {
    await connect();
    const keyboard = screen.getByRole('button', { name: 'Keyboard' });
    fireEvent.click(keyboard);
    expect(
      await screen.findByText(/Press Ctrl\+Alt\+Shift to release it/)
    ).toBeInTheDocument();
    fireEvent.click(keyboard);
    await waitFor(() =>
      expect(screen.queryByText(/Press Ctrl\+Alt\+Shift/)).toBeNull()
    );
  });

  it('ends the session when the page is hidden or unmounted', async () => {
    const view = await (async () => {
      const result = renderViewer();
      await waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
      return result;
    })();
    MockWebSocket.last.open();
    window.dispatchEvent(new Event('pagehide'));
    await waitFor(() =>
      expect(api.endSession).toHaveBeenCalledWith('d1', 's1', true)
    );
    view.unmount();
  });
});

describe('AndromotePage', () => {
  beforeEach(() => {
    permissions.isLoaded.mockReturnValue(true);
    permissions.canPerformAction.mockReturnValue(true);
  });

  afterEach(() => cleanup());

  const renderPage = () =>
    render(() => (
      <I18nProvider>
        <ToastProvider>
          <AndromotePage />
        </ToastProvider>
      </I18nProvider>
    ));

  it('waits for permissions to load', () => {
    permissions.isLoaded.mockReturnValue(false);
    renderPage();
    expect(screen.getByRole('status')).toHaveTextContent('Loading');
  });

  it('blocks users without remote access', () => {
    permissions.canPerformAction.mockReturnValue(false);
    renderPage();
    expect(screen.getByRole('alert')).toHaveTextContent(
      "You don't have permission to control devices remotely with Andromote."
    );
    expect(permissions.canPerformAction).toHaveBeenCalledWith(
      'devices',
      'remote_access'
    );
  });

  it('renders the viewer for the device in the URL', async () => {
    const { AndromoteService } =
      await import('../../services/andromote.service');
    renderPage();
    await waitFor(() =>
      expect(AndromoteService.createSession).toHaveBeenCalledWith('page-device')
    );
    expect(screen.getByLabelText('Remote device screen')).toBeInTheDocument();
  });
});

describe('UnregisteredAndromotePage', () => {
  beforeEach(() => {
    permissions.isLoaded.mockReturnValue(true);
    permissions.hasAnyRole.mockReturnValue(true);
  });

  afterEach(() => cleanup());

  const renderPage = () =>
    render(() => (
      <I18nProvider>
        <ToastProvider>
          <UnregisteredAndromotePage />
        </ToastProvider>
      </I18nProvider>
    ));

  it('only allows organization admins and device managers', () => {
    permissions.hasAnyRole.mockReturnValue(false);
    renderPage();
    expect(screen.getByRole('alert')).toHaveTextContent(
      "You don't have permission to control devices remotely with Andromote."
    );
    expect(permissions.hasAnyRole).toHaveBeenCalledWith([
      'admin',
      'device_manager',
    ]);
  });

  it('connects to the installation through the organization API', async () => {
    const { unregisteredAndromoteApi } =
      await import('../../services/andromote.service');
    renderPage();
    await waitFor(() =>
      expect(unregisteredApi.createSession).toHaveBeenCalledWith('inst-1')
    );
    expect(unregisteredAndromoteApi).toHaveBeenCalledWith('o1');
    expect(screen.getByRole('note')).toHaveTextContent(
      'This device was removed from Castmill.'
    );
  });
});

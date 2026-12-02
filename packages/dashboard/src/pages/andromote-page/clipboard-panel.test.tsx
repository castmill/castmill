import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@solidjs/testing-library';
import { createSignal } from 'solid-js';
import { ToastProvider } from '@castmill/ui-common';
import { I18nProvider } from '../../i18n';
import { ClipboardPanel } from './clipboard-panel';

describe('ClipboardPanel', () => {
  let clipboard: { writeText: any; readText: any };
  let onSend: ReturnType<typeof vi.fn>;
  let onRequest: ReturnType<typeof vi.fn>;
  let onClose: ReturnType<typeof vi.fn>;
  let setDeviceText: (value: string | null) => void;
  let setConnected: (value: boolean) => void;

  const setup = (initial: string | null = 'device text', connected = true) => {
    const [deviceText, _setDeviceText] = createSignal<string | null>(initial);
    const [isConnected, _setConnected] = createSignal(connected);
    setDeviceText = _setDeviceText;
    setConnected = _setConnected;
    return render(() => (
      <I18nProvider>
        <ToastProvider>
          <ClipboardPanel
            deviceText={deviceText}
            connected={isConnected}
            onSend={onSend}
            onRequest={onRequest}
            onClose={onClose}
          />
        </ToastProvider>
      </I18nProvider>
    ));
  };

  beforeEach(() => {
    clipboard = {
      writeText: vi.fn().mockResolvedValue(undefined),
      readText: vi.fn().mockResolvedValue('from computer'),
    };
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: clipboard,
    });
    onSend = vi.fn();
    onRequest = vi.fn();
    onClose = vi.fn();
  });

  afterEach(() => {
    cleanup();
  });

  it('shows the device clipboard and requests it on open', () => {
    setup();
    expect(screen.getByTestId('device-clipboard')).toHaveTextContent(
      'device text'
    );
    expect(onRequest).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(onRequest).toHaveBeenCalledTimes(2);
  });

  it('shows an empty hint when the device clipboard is unknown', () => {
    setup(null, false);
    expect(
      screen.getByText('The device clipboard is empty or not known yet.')
    ).toBeInTheDocument();
    expect(onRequest).not.toHaveBeenCalled();
    expect(
      screen.getByRole('button', { name: 'Copy to my computer' })
    ).toBeDisabled();
  });

  it('copies the device clipboard to this computer', async () => {
    setup();
    fireEvent.click(
      screen.getByRole('button', { name: 'Copy to my computer' })
    );
    await waitFor(() =>
      expect(clipboard.writeText).toHaveBeenCalledWith('device text')
    );
    expect(
      await screen.findByText('Copied to your clipboard.')
    ).toBeInTheDocument();

    clipboard.writeText.mockRejectedValueOnce(new Error('denied'));
    fireEvent.click(
      screen.getByRole('button', { name: 'Copy to my computer' })
    );
    expect(
      await screen.findByText('Could not write to your clipboard.')
    ).toBeInTheDocument();
  });

  it('pastes from this computer and sends to the device', async () => {
    setup();
    const send = screen.getByRole('button', { name: 'Send to device' });
    expect(send).toBeDisabled();
    fireEvent.click(
      screen.getByRole('button', { name: 'Paste from my computer' })
    );
    const textarea = screen.getByLabelText(
      'Send text to the device'
    ) as HTMLTextAreaElement;
    await waitFor(() => expect(textarea.value).toBe('from computer'));
    fireEvent.input(textarea, { target: { value: 'typed' } });
    fireEvent.click(send);
    expect(onSend).toHaveBeenCalledWith('typed');
    expect(
      await screen.findByText('Text sent to the device clipboard.')
    ).toBeInTheDocument();
  });

  it('explains when reading the local clipboard is not possible', async () => {
    clipboard.readText.mockRejectedValueOnce(new Error('denied'));
    setup();
    const paste = screen.getByRole('button', {
      name: 'Paste from my computer',
    });
    fireEvent.click(paste);
    expect(
      await screen.findByText(/does not allow reading the clipboard/)
    ).toBeInTheDocument();

    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: undefined,
    });
    fireEvent.click(paste);
    await waitFor(() =>
      expect(
        screen.getAllByText(/does not allow reading the clipboard/).length
      ).toBeGreaterThan(1)
    );
  });

  it('auto-syncs in both directions when enabled', async () => {
    setup('first');
    // Disabled: no automatic writes.
    setDeviceText('ignored');
    expect(clipboard.writeText).not.toHaveBeenCalled();

    fireEvent.click(screen.getByLabelText('Sync automatically'));
    setDeviceText('changed');
    expect(clipboard.writeText).toHaveBeenCalledWith('changed');

    clipboard.readText.mockResolvedValueOnce('local copy');
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('local copy'));

    // The same text is not sent twice.
    clipboard.readText.mockResolvedValueOnce('local copy');
    window.dispatchEvent(new Event('focus'));
    await Promise.resolve();
    expect(onSend).toHaveBeenCalledTimes(1);

    clipboard.readText.mockRejectedValueOnce(new Error('denied'));
    window.dispatchEvent(new Event('focus'));

    setConnected(false);
    window.dispatchEvent(new Event('focus'));
    await Promise.resolve();
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('closes the drawer', async () => {
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });
});

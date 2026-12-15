/** @jsxImportSource solid-js */
import { cleanup, render, screen } from '@solidjs/testing-library';
import { afterEach, describe, expect, it } from 'vitest';
import { BsWifiOff } from 'solid-icons/bs';
import { Notice } from './notice';

describe('Notice', () => {
  afterEach(cleanup);

  it('shows a message with its tone', () => {
    render(() => <Notice tone="info">Saved for later</Notice>);
    const notice = screen.getByRole('status');
    expect(notice).toHaveTextContent('Saved for later');
    expect(notice).toHaveAttribute('data-tone', 'info');
    expect(notice).toHaveAttribute('data-notice');
  });

  it('announces errors at once', () => {
    render(() => <Notice tone="error">Failed</Notice>);
    expect(screen.getByRole('alert')).toHaveTextContent('Failed');
  });

  it('accepts another icon, a class and attributes', () => {
    const { container } = render(() => (
      <Notice tone="warning" icon={BsWifiOff} class="extra" id="offline">
        Offline
      </Notice>
    ));
    const notice = screen.getByRole('status');
    expect(notice).toHaveClass('extra');
    expect(notice).toHaveAttribute('id', 'offline');
    expect(container.querySelector('svg')).not.toBeNull();
  });
});

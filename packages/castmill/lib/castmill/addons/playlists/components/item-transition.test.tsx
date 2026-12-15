import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@solidjs/testing-library';
import { createSignal } from 'solid-js';
import {
  ItemTransition,
  ItemTransitionValue,
  normalizeItemTransition,
} from './item-transition';

afterEach(cleanup);

const t = (key: string, params?: Record<string, unknown>) =>
  params ? `${key} ${JSON.stringify(params)}` : key;

const renderTransition = (
  props: { override?: unknown; isFirst?: boolean } = {}
) => {
  const [override, setOverride] = createSignal<unknown>(props.override);
  const onChange = vi.fn(async (value: ItemTransitionValue | null) => {
    setOverride(value);
    return true;
  });
  render(() => (
    <div>
      <ItemTransition
        t={t}
        override={override()}
        isFirst={props.isFirst}
        playlistDefault={{ type: 'crossfade', duration: 'medium' }}
        onChange={onChange}
      />
      <button type="button">outside</button>
    </div>
  ));
  return { onChange, tab: screen.getByTestId('item-transition-chip') };
};

const radio = (name: string) =>
  screen.getByRole('radio', { name }) as HTMLInputElement;

describe('normalizeItemTransition', () => {
  it('inherits for missing or unknown values and defaults the length', () => {
    expect(normalizeItemTransition(null)).toBeUndefined();
    expect(normalizeItemTransition({ type: 'spin' })).toBeUndefined();
    expect(normalizeItemTransition({ type: 'flip' })).toEqual({
      type: 'flip',
      duration: 'medium',
    });
  });
});

describe('ItemTransition', () => {
  it('shows the inherited playlist default on the tab', () => {
    const { tab } = renderTransition();
    expect(tab.textContent).toContain('playlists.transition.types.crossfade');
    expect(tab.textContent).toContain('playlists.transition.item.default');
    expect(tab.title).toBe('playlists.transition.item.chipTitle');
    expect(tab.getAttribute('aria-expanded')).toBe('false');
  });

  it('marks an override and explains the loop on the first item', () => {
    const { tab } = renderTransition({
      override: { type: 'flip', duration: 'long' },
      isFirst: true,
    });
    expect(tab.textContent).toContain('playlists.transition.types.flip');
    expect(tab.textContent).toContain('playlists.transition.item.custom');
    expect(tab.title).toBe('playlists.transition.item.chipTitleFirst');
  });

  it('saves a transition and length as soon as they are picked', async () => {
    const { tab, onChange } = renderTransition();
    fireEvent.click(tab);

    expect(screen.getByTestId('item-transition-popover')).toBeTruthy();
    expect(
      radio(
        'playlists.transition.item.useDefault {"transition":"playlists.transition.types.crossfade"}'
      ).checked
    ).toBe(true);
    // The default's length is shown but only an override can change it.
    expect(radio('playlists.transition.durations.medium').checked).toBe(true);
    expect(
      radio('playlists.transition.durations.short').matches(':disabled')
    ).toBe(true);

    fireEvent.click(radio('playlists.transition.types.cube'));
    await vi.waitFor(() =>
      expect(onChange).toHaveBeenLastCalledWith({
        type: 'cube',
        duration: 'medium',
      })
    );
    await vi.waitFor(() =>
      expect(
        radio('playlists.transition.durations.short').matches(':disabled')
      ).toBe(false)
    );

    fireEvent.click(radio('playlists.transition.durations.short'));
    await vi.waitFor(() =>
      expect(onChange).toHaveBeenLastCalledWith({
        type: 'cube',
        duration: 'short',
      })
    );
    expect(tab.textContent).toContain('playlists.transition.item.custom');
    expect(screen.getByTestId('item-transition-popover')).toBeTruthy();
  });

  it('resets an override to the playlist default with null', async () => {
    const { tab, onChange } = renderTransition({ override: { type: 'none' } });
    fireEvent.click(tab);
    expect(radio('playlists.transition.types.none').checked).toBe(true);
    expect(
      radio('playlists.transition.durations.long').matches(':disabled')
    ).toBe(true);

    fireEvent.click(
      radio(
        'playlists.transition.item.useDefault {"transition":"playlists.transition.types.crossfade"}'
      )
    );
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledWith(null));
  });

  it('closes on Escape, outside presses and the close button', () => {
    const { tab } = renderTransition();
    fireEvent.click(tab);
    fireEvent.keyDown(screen.getByTestId('item-transition-popover'), {
      key: 'Escape',
    });
    expect(screen.queryByTestId('item-transition-popover')).toBeNull();
    expect(document.activeElement).toBe(tab);

    fireEvent.click(tab);
    fireEvent.pointerDown(screen.getByText('outside'));
    expect(screen.queryByTestId('item-transition-popover')).toBeNull();

    fireEvent.click(tab);
    fireEvent.click(screen.getByRole('button', { name: 'common.close' }));
    expect(screen.queryByTestId('item-transition-popover')).toBeNull();
    expect(document.activeElement).toBe(tab);
  });
});

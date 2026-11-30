import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@solidjs/testing-library';
import { ItemTransition, normalizeItemTransition } from './item-transition';

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

afterEach(cleanup);

const t = (key: string, params?: Record<string, unknown>) =>
  params ? `${key} ${JSON.stringify(params)}` : key;

const renderTransition = (
  props: Partial<Parameters<typeof ItemTransition>[0]> = {}
) => {
  const onChange = vi.fn(async () => true);
  render(() => (
    <ItemTransition
      t={t}
      playlistDefault={{ type: 'crossfade', duration: 'medium' }}
      itemName="2. Image"
      previousName="1. Video"
      onChange={onChange}
      {...props}
    />
  ));
  return { onChange, chip: screen.getByTestId('item-transition-chip') };
};

const select = (id: string) => document.getElementById(id) as HTMLSelectElement;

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
  it('shows the inherited playlist default on the connector', () => {
    const { chip } = renderTransition();
    expect(chip.textContent).toContain('playlists.transition.types.crossfade');
    expect(chip.textContent).toContain('playlists.transition.item.default');
    expect(chip.title).toBe('playlists.transition.item.chipTitle');
  });

  it('marks an override and explains the loop on the first item', () => {
    const { chip } = renderTransition({
      override: { type: 'flip', duration: 'long' },
      isFirst: true,
    });
    expect(chip.textContent).toContain('playlists.transition.types.flip');
    expect(chip.textContent).toContain('playlists.transition.item.custom');
    expect(chip.title).toBe('playlists.transition.item.chipTitleFirst');
  });

  it('saves an override from the dialog', async () => {
    const { chip, onChange } = renderTransition();
    fireEvent.click(chip);

    expect(
      screen.getByText(/playlists\.transition\.item\.description /)
    ).toBeTruthy();
    expect(select('itemTransitionDuration').disabled).toBe(true);

    fireEvent.change(select('itemTransitionType'), {
      target: { value: 'cube' },
    });
    expect(select('itemTransitionDuration').disabled).toBe(false);
    fireEvent.change(select('itemTransitionDuration'), {
      target: { value: 'short' },
    });
    fireEvent.click(screen.getByText('common.save'));

    await vi.waitFor(() =>
      expect(onChange).toHaveBeenCalledWith({ type: 'cube', duration: 'short' })
    );
  });

  it('resets an override to the playlist default with null', async () => {
    const { chip, onChange } = renderTransition({
      override: { type: 'none' },
    });
    fireEvent.click(chip);
    expect(select('itemTransitionType').value).toBe('none');

    fireEvent.change(select('itemTransitionType'), {
      target: { value: 'default' },
    });
    fireEvent.click(screen.getByText('common.save'));

    await vi.waitFor(() => expect(onChange).toHaveBeenCalledWith(null));
  });

  it('does not save when nothing changed', async () => {
    const { chip, onChange } = renderTransition();
    fireEvent.click(chip);
    fireEvent.click(screen.getByText('common.save'));
    await Promise.resolve();
    expect(onChange).not.toHaveBeenCalled();
  });
});

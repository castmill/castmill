import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@solidjs/testing-library';
import { mockMatchMedia } from '@castmill/ui-common/testing';
import { COARSE_POINTER_QUERY, PHONE_LAYOUT_QUERY } from '@castmill/ui-common';
import { I18nProvider } from '../../i18n';
import type { CalendarEntry } from './calendar-entry.interface';

vi.mock('@solidjs/router', () => ({
  A: (props: Record<string, unknown>) => <a {...props} />,
}));
vi.mock('../../store', () => ({
  store: { organizations: { selectedId: 'org-1' } },
}));

import { ChanneEntrylView } from './channel-entry-view';

const entry: CalendarEntry = {
  id: 5,
  title: '10:00-11:00',
  playlist: { id: 7, name: 'Promo' },
  startHour: 10,
  startMinute: 0,
  endHour: 11,
  endMinute: 0,
  dayIndex: 2,
  numDays: 1,
  weekly: false,
};

const renderView = () => {
  const onSubmit = vi.fn(async () => undefined);
  const onClose = vi.fn();
  render(() => (
    <I18nProvider>
      <ChanneEntrylView entry={entry} onSubmit={onSubmit} onClose={onClose} />
    </I18nProvider>
  ));
  return { onSubmit, onClose };
};

describe('ChanneEntrylView', () => {
  const originalMatchMedia = window.matchMedia;

  afterEach(() => {
    cleanup();
    window.matchMedia = originalMatchMedia;
  });

  it("links to the entry's playlist in the current organization", () => {
    renderView();

    const link = screen.getByRole('link', {
      name: 'Open playlist "Promo"',
    });
    expect(link).toHaveAttribute(
      'href',
      '/org/org-1/content/playlists?itemId=7'
    );
  });

  it('still saves the weekly toggle and closes', async () => {
    const { onSubmit, onClose } = renderView();

    const update = screen.getByRole('button', { name: 'Update' });
    expect(update).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox'));
    expect(update).not.toBeDisabled();
    fireEvent.click(update);
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({ ...entry, weekly: true })
    );

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('keeps the link and actions on phones', () => {
    mockMatchMedia([PHONE_LAYOUT_QUERY, COARSE_POINTER_QUERY]);
    renderView();

    expect(
      screen.getByRole('link', { name: 'Open playlist "Promo"' })
    ).toBeInTheDocument();
    expect(
      screen
        .getByRole('button', { name: 'Update' })
        .closest('[data-modal-actions]')
    ).not.toBeNull();
  });
});

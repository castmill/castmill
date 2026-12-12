import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@solidjs/testing-library';
import { compile } from 'sass';

import { ChecklistCard, ChecklistItem } from './checklist-card';
import { THEMES, colorLiterals, setTheme } from '../../testing/theme';
import { mockMatchMedia } from '../../testing/match-media';

const labels = {
  dismiss: 'Hide',
  done: 'done',
  progress: (done: number, total: number) => `${done} of ${total}`,
};

const renderCard = (items: ChecklistItem[], onDismiss = vi.fn()) =>
  render(() => (
    <ChecklistCard
      title="Get started"
      items={items}
      labels={labels}
      onDismiss={onDismiss}
    />
  ));

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute('data-theme');
});

describe('ChecklistCard', () => {
  it('shows steps, their progress and runs step actions', () => {
    const action = vi.fn();
    const onDismiss = vi.fn();
    renderCard(
      [
        { id: 'a', label: 'Edit content', done: true },
        { id: 'b', label: 'Add an option', done: false, action },
      ],
      onDismiss
    );
    expect(
      screen.getByRole('region', { name: 'Get started' })
    ).toBeInTheDocument();
    expect(screen.getByText('1 of 2')).toBeInTheDocument();
    expect(screen.getByText('Edit content').closest('li')).toHaveAttribute(
      'data-done'
    );
    expect(screen.getByText('done')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add an option' }));
    expect(action).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Hide' }));
    expect(onDismiss).toHaveBeenCalled();
  });

  it.each(THEMES)('renders on phones in the %s theme', (theme) => {
    setTheme(theme);
    const media = mockMatchMedia((query) =>
      /pointer: coarse|max-width/.test(query)
    );
    try {
      renderCard([{ id: 'a', label: 'Publish', done: false }]);
      expect(screen.getByText('0 of 1')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Publish' })).toBeNull();
    } finally {
      media.restore();
    }
  });

  it('uses theme tokens and touch-sized targets', () => {
    const css = compile(
      'src/components/checklist-card/checklist-card.module.scss'
    ).css;
    expect(colorLiterals(css)).toEqual([]);
    expect(css).toMatch(/pointer: coarse[^}]*width: 2\.75em/);
  });
});

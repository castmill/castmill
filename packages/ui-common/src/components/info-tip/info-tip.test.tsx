/** @jsxImportSource solid-js */
import { cleanup, fireEvent, render, screen } from '@solidjs/testing-library';
import { afterEach, expect, it } from 'vitest';
import { InfoTip } from './info-tip';

afterEach(cleanup);

const setup = () => {
  render(() => <InfoTip label="Availability" text="Excludes missing data" />);
  return screen.getByRole('button', { name: 'Availability' });
};

it('shows help on hover and keyboard focus, and handles Escape before the drawer', () => {
  const button = setup();
  expect(button).toHaveAccessibleDescription('Excludes missing data');
  fireEvent(
    button,
    Object.assign(new MouseEvent('pointerenter'), { pointerType: 'mouse' })
  );
  expect(screen.getByRole('tooltip')).toBeVisible();
  fireEvent(
    button.parentElement!,
    Object.assign(new MouseEvent('pointerleave'), { pointerType: 'mouse' })
  );
  expect(screen.queryByRole('tooltip')).toBeNull();
  button.focus();
  expect(screen.getByRole('tooltip')).toBeVisible();
  expect(fireEvent.keyDown(button, { key: 'Escape' })).toBe(false);
  expect(screen.queryByRole('tooltip')).toBeNull();
  expect(fireEvent.keyDown(button, { key: 'Escape' })).toBe(true);
});

it('toggles on touch even when the first tap also focuses the button', () => {
  const button = setup();
  const tap = () => {
    fireEvent.pointerDown(button, { pointerType: 'touch' });
    button.focus();
    fireEvent.click(button, { detail: 1 });
  };
  tap();
  expect(screen.getByRole('tooltip')).toBeVisible();
  tap();
  expect(screen.queryByRole('tooltip')).toBeNull();
  tap();
  fireEvent.pointerDown(document.body);
  expect(screen.queryByRole('tooltip')).toBeNull();
  tap();
  fireEvent.scroll(document);
  expect(screen.queryByRole('tooltip')).toBeNull();
});

it('keeps help outside contained content but inside the drawer when hovered', () => {
  render(() => (
    <div data-drawer-panel>
      <section style={{ 'container-type': 'inline-size' }}>
        <InfoTip label="Coverage" text="Observed time" />
      </section>
    </div>
  ));
  const button = screen.getByRole('button');
  button.focus();
  const tip = screen.getByRole('tooltip');
  expect(button.closest('section')).not.toContainElement(tip);
  expect(button.closest('[data-drawer-panel]')).toContainElement(tip);
  fireEvent(
    button.parentElement!,
    Object.assign(new MouseEvent('pointerleave', { relatedTarget: tip }), {
      pointerType: 'mouse',
    })
  );
  expect(tip).toBeVisible();
  fireEvent(
    tip,
    Object.assign(new MouseEvent('pointerleave'), { pointerType: 'mouse' })
  );
  expect(tip).not.toBeVisible();
});

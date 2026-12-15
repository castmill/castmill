/** @jsxImportSource solid-js */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, fireEvent, screen, cleanup } from '@solidjs/testing-library';
import { createSignal } from 'solid-js';
import { FilterChip } from './filter-chip';

describe('FilterChip', () => {
  afterEach(() => cleanup());

  it('is a checkbox named by its label', () => {
    render(() => (
      <FilterChip name="Online" isActive={true} onToggle={() => {}} />
    ));
    const box = screen.getByRole('checkbox', { name: 'Online' });
    expect(box).toBeChecked();
    expect(box.closest('label')).toHaveClass('castmill-filter-chip', 'active');
  });

  it('shows inactive chips without the active style', () => {
    render(() => (
      <FilterChip name="Offline" isActive={false} onToggle={() => {}} />
    ));
    const box = screen.getByRole('checkbox', { name: 'Offline' });
    expect(box).not.toBeChecked();
    expect(box.closest('label')).not.toHaveClass('active');
  });

  it('toggles through the parent state', async () => {
    const [active, setActive] = createSignal(false);
    const onToggle = vi.fn(() => setActive(!active()));
    render(() => (
      <FilterChip name="Offline" isActive={active()} onToggle={onToggle} />
    ));

    const box = screen.getByRole('checkbox', { name: 'Offline' });
    await fireEvent.click(box);
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(box).toBeChecked();
    expect(box.closest('label')).toHaveClass('active');

    await fireEvent.click(box);
    expect(box).not.toBeChecked();
  });

  it('stays as the parent says when the parent ignores the toggle', async () => {
    const onToggle = vi.fn();
    render(() => (
      <FilterChip name="Online" isActive={true} onToggle={onToggle} />
    ));

    const box = screen.getByRole('checkbox', { name: 'Online' });
    await fireEvent.click(box);
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(box).toBeChecked();
  });

  it('does not toggle when disabled', async () => {
    const onToggle = vi.fn();
    render(() => (
      <FilterChip name="Online" isActive={true} disabled onToggle={onToggle} />
    ));

    const box = screen.getByRole('checkbox', { name: 'Online' });
    expect(box).toBeDisabled();
    expect(box.closest('label')).toHaveClass('disabled');
    await fireEvent.click(box);
    expect(onToggle).not.toHaveBeenCalled();
    expect(box).toBeChecked();
  });
});

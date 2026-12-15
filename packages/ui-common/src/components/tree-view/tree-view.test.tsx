import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@solidjs/testing-library';
import { createSignal } from 'solid-js';
import { compile } from 'sass';

import {
  TreeRow,
  TreeView,
  TreeViewProps,
  flattenTree,
  resolveTreeDrop,
} from './tree-view';
import { THEMES, colorLiterals, setTheme } from '../../testing/theme';
import { mockMatchMedia } from '../../testing/match-media';

// The registrations by row id (read once the rows have their attributes).
const dnd = vi.hoisted(() => {
  const registry = () => {
    const all: any[] = [];
    return {
      add: (args: any) => all.push(args),
      get: (id: string) =>
        all.find((args) => args.element.dataset.treeId === id),
      clear: () => (all.length = 0),
    };
  };
  return { targets: registry(), draggables: registry() };
});

vi.mock('@atlaskit/pragmatic-drag-and-drop/element/adapter', () => ({
  draggable: (args: any) => (dnd.draggables.add(args), () => {}),
  dropTargetForElements: (args: any) => (dnd.targets.add(args), () => {}),
}));

vi.mock('@atlaskit/pragmatic-drag-and-drop-hitbox/tree-item', () => ({
  attachInstruction: (data: any) => data,
  extractInstruction: (data: any) => data.instruction ?? null,
}));

interface Node {
  id: string;
  name: string;
  children?: Node[];
}

const tree: Node[] = [
  {
    id: 'root',
    name: 'Root',
    children: [
      { id: 'a', name: 'Title' },
      {
        id: 'b',
        name: 'Box',
        children: [
          { id: 'c', name: 'Body' },
          { id: 'd', name: 'Footer' },
        ],
      },
      { id: 'e', name: 'Logo' },
    ],
  },
];

const labels = { tree: 'Layers', moveUp: 'Move up', moveDown: 'Move down' };

const renderTree = (props: Partial<TreeViewProps<Node>> = {}) => {
  const onSelect = vi.fn();
  const onMove = vi.fn();
  const [selected, setSelected] = createSignal<string | null>(
    props.selectedId ?? null
  );
  render(() => (
    <TreeView<Node>
      items={tree}
      getId={(node) => node.id}
      getChildren={(node) => node.children}
      renderItem={(node) => <span>{node.name}</span>}
      labels={labels}
      onMove={onMove}
      {...props}
      selectedId={selected()}
      onSelect={(id, item) => {
        setSelected(id);
        onSelect(id, item);
      }}
    />
  ));
  return { onSelect, onMove };
};

const item = (name: string) =>
  screen.getByText(name).closest('[role="treeitem"]') as HTMLElement;
const names = () =>
  screen.getAllByRole('treeitem').map((row) => row.textContent);
const key = (k: string, extra: Record<string, unknown> = {}) =>
  fireEvent.keyDown(screen.getByRole('tree'), { key: k, ...extra });

describe('TreeView', () => {
  afterEach(() => {
    cleanup();
    dnd.targets.clear();
    dnd.draggables.clear();
    document.documentElement.removeAttribute('dir');
  });

  it('renders an ARIA tree with levels, positions and expansion', () => {
    renderTree();
    expect(screen.getByRole('tree', { name: 'Layers' })).toBeInTheDocument();
    expect(names()).toEqual(['Root', 'Title', 'Box', 'Body', 'Footer', 'Logo']);
    const box = item('Box');
    expect(box.getAttribute('aria-level')).toBe('2');
    expect(box.getAttribute('aria-posinset')).toBe('2');
    expect(box.getAttribute('aria-setsize')).toBe('3');
    expect(box.getAttribute('aria-expanded')).toBe('true');
    expect(item('Title').hasAttribute('aria-expanded')).toBe(false);
    // One tab stop: the first row until something is selected or focused.
    expect(item('Root').tabIndex).toBe(0);
    expect(item('Box').tabIndex).toBe(-1);
  });

  it('selects on click and keeps the selection as the tab stop', () => {
    const { onSelect } = renderTree();
    fireEvent.click(item('Body'));
    expect(onSelect).toHaveBeenCalledWith(
      'c',
      tree[0].children![1].children![0]
    );
    expect(item('Body').getAttribute('aria-selected')).toBe('true');
    expect(item('Body').tabIndex).toBe(0);
  });

  it('navigates, expands and collapses with the keyboard', () => {
    const { onSelect } = renderTree({ selectedId: 'a' });
    key('ArrowDown');
    expect(document.activeElement).toBe(item('Box'));
    key('ArrowLeft');
    expect(names()).toEqual(['Root', 'Title', 'Box', 'Logo']);
    key('ArrowRight');
    expect(names()).toContain('Body');
    key('ArrowRight');
    expect(document.activeElement).toBe(item('Body'));
    key('ArrowLeft');
    expect(document.activeElement).toBe(item('Box'));
    key('End');
    expect(document.activeElement).toBe(item('Logo'));
    key('Home');
    expect(document.activeElement).toBe(item('Root'));
    key('Enter');
    expect(onSelect).toHaveBeenLastCalledWith('root', tree[0]);
  });

  it('swaps left and right in right-to-left text', () => {
    document.documentElement.setAttribute('dir', 'rtl');
    renderTree({ selectedId: 'b' });
    screen.getByRole('tree').style.direction = 'rtl';
    key('ArrowRight');
    expect(names()).not.toContain('Body');
    key('ArrowLeft');
    expect(names()).toContain('Body');
  });

  it('toggles children from the caret', () => {
    renderTree({ defaultExpanded: false });
    expect(names()).toEqual(['Root']);
    fireEvent.click(item('Root').querySelector('[aria-hidden="true"]')!);
    expect(names()).toEqual(['Root', 'Title', 'Box', 'Logo']);
  });

  it('asks the parent to expand in controlled mode', () => {
    const onExpandedChange = vi.fn();
    renderTree({ expandedIds: new Set(['root']), onExpandedChange });
    expect(names()).toEqual(['Root', 'Title', 'Box', 'Logo']);
    fireEvent.click(item('Box').querySelector('[aria-hidden="true"]')!);
    expect(onExpandedChange).toHaveBeenCalledWith(new Set(['root', 'b']));
  });

  it('reorders siblings with Alt+arrows', () => {
    const { onMove } = renderTree({ selectedId: 'b' });
    key('ArrowDown', { altKey: true });
    expect(onMove).toHaveBeenLastCalledWith('b', {
      parentId: 'root',
      index: 2,
    });
    key('ArrowUp', { altKey: true });
    expect(onMove).toHaveBeenLastCalledWith('b', {
      parentId: 'root',
      index: 0,
    });
    fireEvent.click(item('Title'));
    key('ArrowUp', { altKey: true });
    expect(onMove).toHaveBeenCalledTimes(2);
  });

  it('respects canMove', () => {
    const { onMove } = renderTree({
      selectedId: 'b',
      canMove: (node) => node.id !== 'b',
    });
    key('ArrowDown', { altKey: true });
    expect(onMove).not.toHaveBeenCalled();
  });

  it.each(THEMES)(
    'shows move buttons on touch screens in the %s theme',
    (theme) => {
      setTheme(theme);
      const media = mockMatchMedia((query) => query === '(pointer: coarse)');
      try {
        const { onMove } = renderTree({ selectedId: 'a' });
        const up = screen.getByRole('button', { name: 'Move up' });
        expect(up).toBeDisabled();
        fireEvent.click(screen.getByRole('button', { name: 'Move down' }));
        expect(onMove).toHaveBeenCalledWith('a', {
          parentId: 'root',
          index: 1,
        });
        // Touch drags scroll instead of reordering.
        expect(dnd.draggables.get('a').canDrag()).toBe(false);
      } finally {
        media.restore();
      }
    }
  );

  it('has no move buttons on fine pointers, where rows drag', () => {
    const media = mockMatchMedia(false);
    try {
      renderTree({ selectedId: 'a' });
      expect(screen.queryByRole('button', { name: 'Move up' })).toBeNull();
      expect(dnd.draggables.get('a').canDrag()).toBe(true);
    } finally {
      media.restore();
    }
  });

  it('moves a dropped row', () => {
    const { onMove } = renderTree();
    const target = dnd.targets.get('d');
    const source = { data: { ...dnd.draggables.get('a').getInitialData() } };
    expect(target.canDrop({ source })).toBe(true);
    target.onDrop({
      self: { data: { instruction: { type: 'reorder-below' } } },
      source,
    });
    expect(onMove).toHaveBeenCalledWith('a', { parentId: 'b', index: 2 });
    // A row can't go inside itself.
    const box = { data: { ...dnd.draggables.get('b').getInitialData() } };
    expect(dnd.targets.get('c').canDrop({ source: box })).toBe(false);
  });

  it('takes every colour from theme tokens', () => {
    const css = compile('src/components/tree-view/tree-view.module.scss').css;
    expect(colorLiterals(css)).toEqual([]);
    expect(css).toMatch(/pointer: coarse[^}]*min-height: 2\.75em/);
  });
});

describe('resolveTreeDrop', () => {
  const rows = new Map(
    flattenTree<Node>(
      tree,
      (node) => node.id,
      (node) => node.children,
      () => true
    ).map((row) => [row.id, row] as [string, TreeRow<Node>])
  );
  const drop = (drag: string, target: string, type: string) =>
    resolveTreeDrop(rows, drag, target, { type } as any);

  it('maps instructions to the index after removal', () => {
    expect(drop('a', 'e', 'reorder-above')).toEqual({
      parentId: 'root',
      index: 1,
    });
    expect(drop('a', 'e', 'reorder-below')).toEqual({
      parentId: 'root',
      index: 2,
    });
    expect(drop('e', 'a', 'reorder-above')).toEqual({
      parentId: 'root',
      index: 0,
    });
    expect(drop('a', 'c', 'reorder-above')).toEqual({
      parentId: 'b',
      index: 0,
    });
    expect(drop('e', 'b', 'make-child')).toEqual({ parentId: 'b', index: 0 });
  });

  it('ignores drops that change nothing or nest an item in itself', () => {
    expect(drop('a', 'b', 'reorder-above')).toBeNull();
    expect(drop('a', 'root', 'make-child')).toBeNull();
    expect(drop('b', 'c', 'reorder-below')).toBeNull();
    expect(drop('b', 'b', 'make-child')).toBeNull();
    expect(drop('a', 'e', 'instruction-blocked')).toBeNull();
    expect(resolveTreeDrop(rows, 'a', 'e', null)).toBeNull();
  });
});

import {
  For,
  JSX,
  Show,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  on,
  onCleanup,
} from 'solid-js';
import {
  draggable,
  dropTargetForElements,
} from '@atlaskit/pragmatic-drag-and-drop/element/adapter';
import { combine } from '@atlaskit/pragmatic-drag-and-drop/combine';
import {
  Instruction,
  attachInstruction,
  extractInstruction,
} from '@atlaskit/pragmatic-drag-and-drop-hitbox/tree-item';
import { BsCaretRightFill, BsChevronDown, BsChevronUp } from 'solid-icons/bs';

import { useCoarsePointer } from '../../hooks/useMediaQuery';
import styles from './tree-view.module.scss';

/** Where a moved item goes: its new parent and index among its children. */
export interface TreeViewMove {
  /** null for the top level. */
  parentId: string | null;
  /**
   * Index in the parent's children once the item is removed from its old
   * place (as JSON Patch `move` resolves its destination).
   */
  index: number;
}

/** A visible row of the tree (the flattened, expanded part). */
export interface TreeRow<T> {
  item: T;
  id: string;
  depth: number;
  parentId: string | null;
  /** Index among its siblings. */
  index: number;
  /** Number of siblings, itself included. */
  siblings: number;
  hasChildren: boolean;
  expanded: boolean;
}

export interface TreeItemState {
  depth: number;
  selected: boolean;
  expanded: boolean;
  hasChildren: boolean;
}

export interface TreeViewLabels {
  /** Accessible name of the tree. */
  tree: string;
  moveUp: string;
  moveDown: string;
}

export interface TreeViewProps<T> {
  items: readonly T[];
  getId: (item: T) => string;
  getChildren?: (item: T) => readonly T[] | undefined;
  /** The row's content (name, icon, badges). */
  renderItem: (item: T, state: TreeItemState) => JSX.Element;
  labels: TreeViewLabels;
  selectedId?: string | null;
  onSelect?: (id: string, item: T) => void;
  /** Controlled expanded ids; otherwise the tree keeps its own. */
  expandedIds?: ReadonlySet<string>;
  /** With `expandedIds`: called with the ids to expand. */
  onExpandedChange?: (expanded: Set<string>) => void;
  /** Uncontrolled: whether items start expanded. Default true. */
  defaultExpanded?: boolean;
  /**
   * Enables reordering: drag and drop (fine pointers), Alt+Arrow keys, and
   * move up/down buttons on the selected row (coarse pointers).
   */
  onMove?: (id: string, to: TreeViewMove) => void;
  /** Whether an item can be moved. Default: all. */
  canMove?: (item: T) => boolean;
  /** Whether items can be dropped into an item. Default: it has children. */
  acceptsChildren?: (item: T) => boolean;
  /** Pointer hover, e.g. to highlight the item elsewhere. */
  onHover?: (id: string | null) => void;
  class?: string;
}

const INDENT_EM = 1.25;

/** The visible rows: items depth first, children of expanded items only. */
export function flattenTree<T>(
  items: readonly T[],
  getId: (item: T) => string,
  getChildren: (item: T) => readonly T[] | undefined,
  isExpanded: (id: string) => boolean
): TreeRow<T>[] {
  const rows: TreeRow<T>[] = [];
  const walk = (list: readonly T[], depth: number, parentId: string | null) => {
    list.forEach((item, index) => {
      const id = getId(item);
      const children = getChildren(item) || [];
      const expanded = children.length > 0 && isExpanded(id);
      rows.push({
        item,
        id,
        depth,
        parentId,
        index,
        siblings: list.length,
        hasChildren: children.length > 0,
        expanded,
      });
      if (expanded) walk(children, depth + 1, id);
    });
  };
  walk(items, 0, null);
  return rows;
}

/** Whether `id` is `ancestorId` or inside it (rows give the parents). */
function isWithin<T>(
  rows: ReadonlyMap<string, TreeRow<T>>,
  id: string | null,
  ancestorId: string
): boolean {
  for (let current = id; current !== null;) {
    if (current === ancestorId) return true;
    current = rows.get(current)?.parentId ?? null;
  }
  return false;
}

/**
 * The move a drop of `dragId` on `targetId` stands for, or null when it
 * changes nothing or would put an item inside itself.
 */
export function resolveTreeDrop<T>(
  rows: ReadonlyMap<string, TreeRow<T>>,
  dragId: string,
  targetId: string,
  instruction: Instruction | null
): TreeViewMove | null {
  const drag = rows.get(dragId);
  const target = rows.get(targetId);
  if (!drag || !target || !instruction) return null;
  if (isWithin(rows, targetId, dragId)) return null;

  let to: TreeViewMove;
  switch (instruction.type) {
    case 'reorder-above':
      to = { parentId: target.parentId, index: target.index };
      break;
    case 'reorder-below':
      to = { parentId: target.parentId, index: target.index + 1 };
      break;
    case 'make-child':
      to = { parentId: target.id, index: 0 };
      break;
    default:
      return null;
  }
  // The destination index counts the siblings once the item is removed.
  if (drag.parentId === to.parentId && drag.index < to.index) to.index -= 1;
  if (drag.parentId === to.parentId && drag.index === to.index) return null;
  return to;
}

type DropHint = { id: string; type: Instruction['type'] } | null;

/**
 * A generic, accessible tree (ARIA `tree` with roving focus): selection,
 * expand and collapse, keyboard navigation (arrows, Home, End, Enter/Space;
 * arrows follow the text direction) and optional reordering by drag and
 * drop, Alt+Arrow keys or, on coarse pointers, move buttons.
 */
export function TreeView<T>(props: TreeViewProps<T>): JSX.Element {
  const treeKey = `cm-tree-${createUniqueId()}`;
  const coarse = useCoarsePointer();
  const getChildren = (item: T) => props.getChildren?.(item);

  // Uncontrolled expansion: ids toggled away from `defaultExpanded`.
  const [toggled, setToggled] = createSignal(new Set<string>());
  const isExpanded = (id: string) =>
    props.expandedIds
      ? props.expandedIds.has(id)
      : (props.defaultExpanded !== false) !== toggled().has(id);

  const rows = createMemo(() =>
    flattenTree(props.items, props.getId, getChildren, isExpanded)
  );
  const rowById = createMemo(
    () => new Map(rows().map((row) => [row.id, row] as const))
  );
  // Rows render keyed by id, so moves keep their elements.
  const rowIds = createMemo(() => rows().map((row) => row.id));

  const [focusedId, setFocusedId] = createSignal<string | null>(null);
  const [dropHint, setDropHint] = createSignal<DropHint>(null);
  const [draggingId, setDraggingId] = createSignal<string | null>(null);
  const elements = new Map<string, HTMLElement>();
  let container!: HTMLDivElement;
  let refocus = false;

  // The row that takes Tab focus: the focused one, else the selection, else the first.
  const tabStop = () => {
    const ids = rowById();
    const focused = focusedId();
    if (focused && ids.has(focused)) return focused;
    if (props.selectedId && ids.has(props.selectedId)) return props.selectedId;
    return rows()[0]?.id ?? null;
  };

  const focusRow = (id: string | undefined | null) => {
    if (!id) return;
    setFocusedId(id);
    elements.get(id)?.focus();
  };

  // Moving a focused element in the DOM blurs it: focus it again.
  createEffect(
    on(rowIds, () => {
      if (!refocus) return;
      refocus = false;
      const id = focusedId();
      if (id) elements.get(id)?.focus();
    })
  );

  const setExpanded = (id: string, expanded: boolean) => {
    if (isExpanded(id) === expanded) return;
    if (props.expandedIds) {
      const next = new Set(props.expandedIds);
      if (expanded) next.add(id);
      else next.delete(id);
      props.onExpandedChange?.(next);
    } else {
      const next = new Set(toggled());
      if (next.has(id)) next.delete(id);
      else next.add(id);
      setToggled(next);
    }
  };

  const select = (row: TreeRow<T>) => props.onSelect?.(row.id, row.item);
  const movable = (row: TreeRow<T>) =>
    !!props.onMove && (props.canMove?.(row.item) ?? true);
  const accepts = (row: TreeRow<T>) =>
    props.acceptsChildren?.(row.item) ?? !!getChildren(row.item);

  /** Moves a row among its siblings (delta -1 or 1). */
  const step = (row: TreeRow<T>, delta: number) => {
    const index = row.index + delta;
    if (!movable(row) || index < 0 || index >= row.siblings) return;
    refocus = true;
    setFocusedId(row.id);
    props.onMove!(row.id, { parentId: row.parentId, index });
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const id = tabStop();
    const row = id ? rowById().get(id) : undefined;
    if (!row) return;
    const list = rows();
    const position = list.indexOf(row);
    const rtl = getComputedStyle(container).direction === 'rtl';
    const key =
      rtl && event.key === 'ArrowLeft'
        ? 'ArrowRight'
        : rtl && event.key === 'ArrowRight'
          ? 'ArrowLeft'
          : event.key;

    if (event.altKey && (key === 'ArrowUp' || key === 'ArrowDown')) {
      step(row, key === 'ArrowUp' ? -1 : 1);
    } else if (key === 'ArrowDown') {
      focusRow(list[position + 1]?.id);
    } else if (key === 'ArrowUp') {
      focusRow(list[position - 1]?.id);
    } else if (key === 'Home') {
      focusRow(list[0]?.id);
    } else if (key === 'End') {
      focusRow(list[list.length - 1]?.id);
    } else if (key === 'ArrowRight') {
      if (row.hasChildren && !row.expanded) setExpanded(row.id, true);
      else if (row.expanded) focusRow(list[position + 1]?.id);
    } else if (key === 'ArrowLeft') {
      if (row.expanded) setExpanded(row.id, false);
      else focusRow(row.parentId);
    } else if (key === 'Enter' || key === ' ') {
      select(row);
    } else {
      return;
    }
    event.preventDefault();
  };

  const setupDragAndDrop = (element: HTMLElement, id: string) => {
    const row = () => rowById().get(id);
    const indent = () =>
      parseFloat(getComputedStyle(element).fontSize || '16') * INDENT_EM;
    const cleanup = combine(
      draggable({
        element,
        canDrag: () => {
          const current = row();
          return !!current && movable(current) && !coarse();
        },
        getInitialData: () => ({ [treeKey]: true, id }),
        onDragStart: () => setDraggingId(id),
        onDrop: () => setDraggingId(null),
      }),
      dropTargetForElements({
        element,
        canDrop: ({ source }) =>
          source.data[treeKey] === true &&
          !isWithin(rowById(), id, source.data.id as string),
        getData: ({ input, element }) => {
          const current = row()!;
          return attachInstruction(
            { id },
            {
              input,
              element,
              currentLevel: current.depth,
              indentPerLevel: indent(),
              mode: current.expanded
                ? 'expanded'
                : current.index === current.siblings - 1
                  ? 'last-in-group'
                  : 'standard',
              block: accepts(current)
                ? ['reparent']
                : ['reparent', 'make-child'],
            }
          );
        },
        onDrag: ({ self }) => {
          const instruction = extractInstruction(self.data);
          setDropHint(
            instruction && instruction.type !== 'instruction-blocked'
              ? { id, type: instruction.type }
              : null
          );
        },
        onDragLeave: () => {
          if (dropHint()?.id === id) setDropHint(null);
        },
        onDrop: ({ self, source }) => {
          setDropHint(null);
          const to = resolveTreeDrop(
            rowById(),
            source.data.id as string,
            id,
            extractInstruction(self.data)
          );
          if (to) props.onMove?.(source.data.id as string, to);
        },
      })
    );
    onCleanup(cleanup);
  };

  return (
    <div
      ref={container}
      role="tree"
      aria-label={props.labels.tree}
      class={`${styles.tree} ${props.class ?? ''}`}
      onKeyDown={onKeyDown}
      onPointerLeave={() => props.onHover?.(null)}
    >
      <For each={rowIds()}>
        {(id) => {
          const row = () => rowById().get(id)!;
          const selected = () => props.selectedId === id;
          const state = (): TreeItemState => ({
            depth: row().depth,
            selected: selected(),
            expanded: row().expanded,
            hasChildren: row().hasChildren,
          });
          const hint = () => (dropHint()?.id === id ? dropHint()!.type : null);

          return (
            <div
              ref={(element) => {
                elements.set(id, element);
                onCleanup(() => {
                  if (elements.get(id) === element) elements.delete(id);
                });
                if (props.onMove) setupDragAndDrop(element, id);
              }}
              role="treeitem"
              class={styles.row}
              tabIndex={tabStop() === id ? 0 : -1}
              aria-level={row().depth + 1}
              aria-setsize={row().siblings}
              aria-posinset={row().index + 1}
              aria-selected={selected()}
              aria-expanded={row().hasChildren ? row().expanded : undefined}
              data-tree-id={id}
              data-selected={selected() || undefined}
              data-drop={hint() ?? undefined}
              data-dragging={draggingId() === id || undefined}
              style={{ '--cm-tree-depth': row().depth }}
              onFocus={() => setFocusedId(id)}
              onClick={() => {
                setFocusedId(id);
                select(row());
              }}
              onPointerEnter={() => props.onHover?.(id)}
            >
              <span
                class={styles.toggle}
                aria-hidden="true"
                data-expanded={row().expanded || undefined}
                onClick={(event) => {
                  if (!row().hasChildren) return;
                  event.stopPropagation();
                  setExpanded(id, !row().expanded);
                }}
              >
                <Show when={row().hasChildren}>
                  <BsCaretRightFill />
                </Show>
              </span>
              <span class={styles.content}>
                {props.renderItem(row().item, state())}
              </span>
              <Show when={coarse() && selected() && movable(row())}>
                <span class={styles.steppers}>
                  <button
                    type="button"
                    class={styles.stepper}
                    aria-label={props.labels.moveUp}
                    title={props.labels.moveUp}
                    tabIndex={-1}
                    disabled={row().index === 0}
                    onClick={(event) => {
                      event.stopPropagation();
                      step(row(), -1);
                    }}
                  >
                    <BsChevronUp />
                  </button>
                  <button
                    type="button"
                    class={styles.stepper}
                    aria-label={props.labels.moveDown}
                    title={props.labels.moveDown}
                    tabIndex={-1}
                    disabled={row().index === row().siblings - 1}
                    onClick={(event) => {
                      event.stopPropagation();
                      step(row(), 1);
                    }}
                  >
                    <BsChevronDown />
                  </button>
                </span>
              </Show>
            </div>
          );
        }}
      </For>
    </div>
  );
}

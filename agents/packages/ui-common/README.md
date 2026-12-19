# UI-Common Package - Agent Documentation

## Overview

The `ui-common` package (`packages/ui-common/`) provides shared UI components, utilities, and interfaces used across the Castmill platform. It's built with **SolidJS** and TypeScript, offering reusable, type-safe components for building consistent user interfaces.

## Key Technologies

- **SolidJS**: Reactive UI framework
- **TypeScript**: Type-safe component development
- **Vite**: Build tooling
- **Vitest**: Testing framework

## Core Components

### TableView Component

**Location**: `src/components/table-view/table-view.tsx`

The `TableView` component is a comprehensive data table with built-in pagination, sorting, searching, and filtering capabilities. It's used across the dashboard for displaying lists of resources (medias, playlists, channels, widgets, etc.).

#### Type Signature

```typescript
<TableView<IdType, Item extends ItemBase<IdType>>
```

- **IdType**: The type of the ID field (typically `string` or `number`)
- **Item**: The item type that must extend `ItemBase<IdType>`

#### Required Props

```typescript
{
  title: string;                    // Page title
  resource: string;                 // Resource name for display
  params?: [Params, SetParams];     // URL search params integration
  
  fetchData: (params: {
    page: { num: number; size: number };
    sortOptions: SortOptions;
    search?: string;
    filters?: Record<string, string | boolean>;
  }) => Promise<{ data: Item[]; count: number }>;
  
  table: {
    columns: Column<IdType, Item>[];
    actions?: TableAction<Item>[];
  };
  
  pagination: {
    itemsPerPage: number;
  };
  
  ref?: (ref: TableViewRef<IdType, Item>) => void;
}
```

#### ItemBase Interface

**Critical**: All items used with `TableView` MUST have a required `id` field matching `IdType`.

```typescript
type ItemBase<IdType = string> = Record<string, any> & { id: IdType };
```

#### Created by column

Resource lists (medias, playlists, channels, layouts, devices) return
`created_by: { id, name } | null`, the user who created the item (`null` for
items created before this was recorded or whose user was deleted). Show it
with the shared column instead of a custom one:

```tsx
columns={[..., createdByColumn(t('common.createdBy')), ...]}
```

The backend sets it once on create from the signed-in user, passed to the
`create_*` functions as the `created_by_id:` option and never read from
params (`Castmill.Resources.Creator`). Only the resource list endpoint
(`ResourceController.index`, also used by `/api` tokens and MCP agents)
includes it, so it is visible to anyone who can list the organization's
resources; device and player payloads are unchanged. Resources an AI agent
creates record the agent's own user. Devices registered from the admin
LiveView have no creator.

**Common Issue**: If your data type has `id?: number` (optional), you must create a type alias with a required ID:

```typescript
// ❌ Won't work - optional ID
interface JsonWidget {
  id?: number;
  name: string;
}

// ✅ Works - required ID
type WidgetWithId = JsonWidget & { id: number };
```

### Column Interface

**Location**: `src/components/table/table.tsx`

Defines table columns with sorting and custom rendering.

```typescript
interface Column<IdType = string, Item extends ItemBase<IdType> = ItemBase<IdType>> {
  key: string;              // Property key to display
  title: string;            // Column header text (⚠️ NOT "label"!)
  sortable?: boolean;       // Enable sorting for this column
  render?: (item: Item) => JSX.Element;  // Custom cell renderer
}
```

**Important**: Use `title`, not `label` for column headers.

### Card Layout for Narrow Containers (phones, drawers)

`Table` supports an opt-in stacked card rendering (`cardLayout`) so tables
don't overflow horizontally on phones or inside detail drawers. `TableView`
enables it **by default** (`table.cardLayout ?? true`); pass
`cardLayout: false` to opt out:

```typescript
table: {
  columns,
  actions,
  actionsLabel: t('common.actions'),
  cardLayout?: true,              // TableView default; required on <Table>
  cardBreakpoint?: 36,            // container width in em (default 36)
  cardPrimaryColumn?: 'name',     // card title (default: first column)
  cardLabels: tableCardLabels(t),  // localized sort/selection labels
}
```

- The breakpoint is container-based: a `ResizeObserver` measures the table's
  own wrapper (no observer → regular table). Hidden (0-width) containers keep
  their current layout. The root exposes `data-layout="table" | "cards"`.
- Cards show the primary column as title, other columns as label/value rows
  (stacked below a 20em container via `@container`), and row actions in a
  `MenuButton` labelled with `actionsLabel`.
- Selection (per-card checkbox + "Select all"), sorting (sort-by select +
  direction toggle over `sortable` columns) and row click (also Enter/Space
  on the focused card) share state with the table view, so switching layout
  keeps the selection.
- `cardLabels` default to English; always pass `tableCardLabels(t)`
  (ui-common `utils/table-labels.ts`, used by the dashboard and addons),
  which maps to `common.sortBy`, `common.sortAscending`,
  `common.sortDescending`, `common.selectAll` and `common.selectRow`. The
  `selectRow(id: string)` formatter receives the row ID. `filtersLabel(t)`
  and `organizeByLabel(t)` live in the same module.
- Styles use `--cm-*` tokens, `em` units and logical properties (RTL-safe).

### Responsive List Pages (phones ≤ 36em)

Breakpoints live in `hooks/useMediaQuery.ts`: `BREAKPOINTS_EM` (phone 36,
tablet 48, wide 64), `PHONE_LAYOUT_QUERY`, `TABLET_LAYOUT_QUERY`,
`WIDE_LAYOUT_QUERY`, `COARSE_POINTER_QUERY`, `PHONE_LANDSCAPE_QUERY`
(touch phones held sideways, ≤ 30em high), `useCoarsePointer()` and
`matchesMediaQuery()` for one-off checks in event handlers. Use these instead
of query literals in TS; SCSS `@media` rules repeat the em values. For
em-based container measurements use `elementEm(el)`/`widthInEm(el)`
(`utils/element-em.ts`).

`usePhoneLayout()` (`PHONE_LAYOUT_QUERY`, false when `matchMedia` is
missing) drives the phone behaviour of the shared list-page
components:

- **ToolBar**: wraps; search, a "Filters" toggle (`filtersLabel`, also
  `TableView` `toolbar.filtersLabel`) and the primary `mainAction` stay on the
  first row, while filter chips and `actions` move into a collapsible panel
  (`aria-expanded`/`aria-controls`). The panel stays mounted so filter state
  is kept. Pass `filtersLabel: filtersLabel(t)`; it also names the chips'
  `role="group"`. Filters render as `FilterChip` pills (a checkbox inside a
  label, with a check mark when on). Use `FilterChip` for any other on/off
  list filter; keep `Switch` for settings.
- **Pagination**: page numbers collapse to a "current / total" summary; buttons
  are ≥ 2.75em on phones and coarse pointers.
- **SelectionActionBar**: fixed to the bottom with safe-area padding; actions
  scroll horizontally. Render `<SelectionActionBarSpacer />` after the
  selectable content while items are selected (as `TableView` does) so the
  bar doesn't cover the last rows; it is the single source of the reserved
  height.
- **Table**: row actions and card menu items get ≥ 2.75em tap targets.
  Layout is driven by the container and the table's own width, not the
  viewport: `table` → `compact` (`data-density="compact"`: tighter cells and
  row actions collapsed into a "⋯" `MenuButton`) when the full table
  overflows → `cards` (with `cardLayout`) when the compact table still
  overflows or the container is below `cardBreakpoint`. It switches back once
  the recorded widths fit again. Observers are attached from ref callbacks,
  not `onMount`, because addon bundles render with their own Solid runtime
  and no owner (`onMount` would run before the ref is set).
  Row-action triggers (compact rows and cards) are quiet "⋯" icon buttons
  styled with `--cm-*` tokens; cards disable the mobile tap highlight.
- **Entity cards**: every card-layout row renders through
  `EntityListCard` (`components/entity-list-card/`), a compact horizontal
  card: `[checkbox] [visual 4.5em] [title / subtitle / meta] [⋯ actions]`
  plus an optional `footer`. The title is the only "open" control (a
  `<button>` whose `::after` covers the card, calling `onRowClick`); the
  checkbox, meta controls and the actions menu sit above it, so nothing is
  nested inside another interactive element. Selected cards get a subtle
  tinted border; `active` gives the same highlight without a checkbox (with
  `aria-current`) for the current item among others, e.g. the playlist a
  screen plays; `disabled`/`busy` dim the card or mark it `aria-busy`.
  `EntityListCard` also works outside tables for short lists of entities.
  Provide content per entity with the Table/TableView `card` prop, an adapter
  `(item) => TableCardContent` (`visual`, `title`, `titleText`, `subtitle`,
  `meta[]`, `footer`, `actions`, `disabled`, `busy`). Without it, the first
  column is the title and the other columns become `EntityCardField`
  label/value items. Use the helpers instead of custom markup:
  `EntityCardIcon` (icon/glyph with a `tone`), `EntityCardThumbnail`
  (`object-fit` cover/contain, fallback icon), `EntityCardStatus` (dot +
  text), `EntityCardNotice` (footer warnings/errors; put the reason in
  `detail`), `EntityCardMetaIcon` (labelled icon as a meta value) and
  `EntityCardField` (only when a value needs a label). Shared building blocks
  for adapters and desktop cells: `TagsCell` (tag badges, "+N" and manage
  button), `mimeTypeIcon`/`mimeTypeLabel` (file or photo/video icons) and
  `resolveWidgetIcon`/`getIconUrl`/`isImageIcon` (widget image or glyph).
  Never rely on `title` tooltips for meaning: they are unreachable on touch
  screens. Meta items that are falsy are skipped,
  so don't render empty values or redundant "Type:"/"Size:" labels; keep it
  to two or three short items and use `formatBytes`, `Timestamp` and
  `formatInterval` (`15 min`) for human-readable values. Use the footer only
  for actionable problems (offline device, failed processing) or per-item
  tags. The overflow menu lists the table's `actions` (honouring `hidden` and
  `disabled`); an empty `actions` list renders no actions column.
- **ToolBar**: on phones `toolbar-right` and its wrapper `div` (e.g. quota +
  add button) wrap instead of widening the page.
- **MenuButton**: pass `icon` for an icon-only trigger; `label` becomes its
  `title`/accessible name.
- **ResourceTreeView**: the "Organize by" dimension bar collapses into a toggle
  that shows the current tag-group path as a breadcrumb (`dimensionLabel`,
  pass `t('tags.groups.organizeBy')`); indentation is reduced.
- Page roots use `margin: var(--cm-page-gutter, 2em)` (2em → 1.5em at ≤ 64em →
  0.75em at ≤ 36em, defined in `dashboard/src/theme/theme.scss`).

### TableAction Interface

Defines actions available for each row (view, edit, delete, etc.).

```typescript
interface TableAction<Item> {
  icon: Component | string;           // Icon component or emoji
  label: string | (() => string);     // Action label
  props?: (item: Item) => Record<string, any>;  // Dynamic props
  handler: (item: Item) => void;      // Action handler
  disabled?: (item: Item) => boolean; // Disabled for some rows
  hidden?: (item: Item) => boolean;   // Omitted for some rows (e.g. Block/Unblock)
}
```

### SortOptions Interface

**Location**: `src/interfaces/sort-options.interface.ts`

```typescript
interface SortOptions {
  key?: string;                      // Column key to sort by
  direction: 'ascending' | 'descending';  // Sort direction
}
```

**Important**: 
- Use `key`, not `field`
- Use `'ascending'` or `'descending'`, not `'asc'` or `'desc'`

### Modal Component

**Location**: `src/components/modal/modal.tsx`

A modal dialog component with loading states, error handling, and animations.

```typescript
interface ModalProps {
  onClose: () => void;
  children: JSX.Element;
  title: string;
  description: string;        // Required field
  successMessage?: string;
  errorMessage?: string;
  loading?: boolean;
  autoCloseDelay?: number;
  showRetryButton?: boolean;
  contentClass?: string;
  ref?: (ref: ModalRef) => void;
}
```

#### Correct Usage Pattern

```typescript
// 1. Create state for modal visibility
const [showModal, setShowModal] = createSignal<MyItem | undefined>();
let modalRef: ModalRef | undefined = undefined;

// 2. Wrap Modal in Show component
<Show when={showModal()}>
  <Modal
    ref={(ref: ModalRef) => (modalRef = ref)}
    title={showModal()!.name}
    description={showModal()!.description || 'Default description'}
    onClose={() => setShowModal(undefined)}
  >
    {/* Modal content */}
  </Modal>
</Show>
```

**Common Mistakes**:
- ❌ Don't use: `<Modal ref={setShowModal}>`
- ❌ Don't forget the `description` prop (it's required)
- ❌ Don't forget to set text colors in modal content (default may inherit white text)
- ✅ Do use: `<Show when={...}>` wrapper
- ✅ Do explicitly set `color: #333;` or similar on modal content elements

#### Responsive behavior

- The overlay follows the visual viewport (`useVisualViewportBox`), so the
  on-screen keyboard shrinks the modal instead of hiding inputs.
- The header stays fixed and `.modalBody` is the only scroll container. Do not
  add `overflow` to wrappers between the body and the form.
- Under `36em` (or short touch screens) the modal becomes a full-width bottom
  sheet. `:where()` viewport caps keep `contentClass` desktop widths working.
- Mark form action rows with `data-modal-actions`: on phones they stick to the
  bottom of the body and their buttons share the full width (`ConfirmDialog`
  already does this). Don't use `!important` width overrides.

### SelectSheetHost (mobile `<select>` picker)

Mount `<SelectSheetHost closeLabel fallbackTitle />` once at the app root;
the dashboard already does this. When `COMBOBOX_SHEET_QUERY` matches, it
cancels the native picker for every single-choice `<select>` in the document.
It then lists the options, optgroups and disabled options in a portalled
bottom sheet (`[data-select-sheet][data-combobox-sheet]`) pinned with
`useVisualViewportBox`. Choosing an option sets `selectedIndex` and dispatches
bubbling `input` and `change` events, so components keep using plain
`<select onChange>`. `multiple`, `size > 1`, disabled selects and
`data-native-select` (`NATIVE_SELECT_ATTRIBUTE`) are left native.

### Metrics (`MetricGauge`, `StatTile`, `SegmentedBar`, `MetricGrid`)

Dependency-free building blocks for health or usage dashboards (used by the
device Overview health section). `MetricGauge` is an SVG 270° arc with
`role="meter"`; `StatTile` shows an icon, label, value and hint;
`SegmentedBar` is a stacked bar with a legend; `MetricGrid` is an auto-fit
grid whose columns shrink to one on narrow containers (`minItemWidth`, em).
Colour comes from a `tone` (`neutral | info | success | warning | error`)
mapped to `--cm-*` tokens, so they work in light and dark themes. Use
`metricTone(value, thresholds)` (`invert` for "higher is better" values such
as signal strength), `usagePercent(used, total)` and `USAGE_THRESHOLDS`
(warning 70, critical 90) instead of re-implementing thresholds. Cells use
`--metric-cell-bg` (default `--cm-bg-elevated`) so they contrast inside a
`SectionCard`.

### Notice

`Notice` (`components/notice/`) is a tinted message inside a card or form:
`tone` `info | warning | error` picks the colour and icon (`icon` replaces
the icon, e.g. `BsWifiOff` for an offline device). Errors use
`role="alert"`, others `role="status"`. The root has `data-notice` for
sibling spacing rules. Use it instead of hand-made callouts;
`EntityCardNotice` is only for problems inside an `EntityListCard`.

### TreeView

`TreeView<T>` (`components/tree-view/`) is a generic, accessible tree (ARIA
`tree`, flat rows with `aria-level`/`aria-setsize`/`aria-posinset`, one tab
stop). Pass `items`, `getId`, `getChildren`, `renderItem(item, state)` and
`labels` (`tree`, `moveUp`, `moveDown`). Selection is controlled
(`selectedId`, `onSelect`); expansion is internal (`defaultExpanded`, true by
default) or controlled (`expandedIds` + `onExpandedChange`). Keyboard: arrows,
Home/End, Enter/Space; Right/Left expand, collapse and go to the child or
parent, swapped in RTL. `onHover(id | null)` reports pointer hover.

With `onMove(id, { parentId, index })` rows reorder by pragmatic drag and drop
on fine pointers (`@atlaskit/pragmatic-drag-and-drop-hitbox/tree-item`: above,
below, into items that `acceptsChildren`), by Alt+Up/Down, and with move
up/down buttons on the selected row on coarse pointers (touch drags scroll).
`index` is the position among the new parent's children once the item is
removed, as JSON Patch `move` resolves it. `canMove(item)` locks items (e.g. a
root). The pure helpers `flattenTree` and `resolveTreeDrop` are exported for
tests and custom drop targets. `@atlaskit/*` stays external in the build, so
apps use one drag-and-drop instance.

### UnitInput and ColorField

Compact inspector fields sharing one look (`components/_field-control.scss`,
2.75em touch targets on coarse pointers):

- `UnitInput`: a number with a CSS unit. Commits on Enter or blur, Arrow keys
  step (`step`, ×10 with Shift), clamps to `min`/`max` and rounds to
  `precision`. With several `units` a picker converts the value
  (`convertCssQuantity`: `s`↔`ms`, and `em`/`%`/`px` through px with
  `context: { fontSize, percentBase }`). `unitText` relabels units
  (e.g. "s" → a localized "sec").
- `ColorField`: a native colour picker, an opacity slider (`alpha`, default
  true), a CSS text field and optional `swatches`. `onChange` gets
  Chrome 38-safe CSS: `#rrggbb`, or `rgba(r, g, b, a)` when translucent, never
  `#rrggbbaa`. Values it can't parse (bindings, names) show as text.
  `labels` names the picker, slider, text field and swatches.

Helpers in `utils/`: `parseCssQuantity`, `formatCssQuantity`,
`roundQuantity`, `convertCssQuantity`, `toSeconds` (`css-units.ts`) and
`parseCssColor`, `formatCssColor`, `rgbToHex` (`css-color.ts`).

### ChecklistCard

A dismissible "getting started" card (`components/checklist-card/`): a title,
progress text and bar, and a list of `items` (`{id, label, done, action?}`).
Items with an `action` are buttons that take the user to the step. `labels`
gives the dismiss button's name, the "done" text announced after finished
steps and `progress(done, total)`. The caller remembers the dismissal
(`onDismiss`), e.g. per viewer in `localStorage`. Theme tokens only; the
dismiss button and steps are 2.75em on coarse pointers. Used by the widget
designer.

`LoadingOverlay` takes an optional `label`: the overlay is then a
`role="status"` with that accessible name.

### TableViewRef Interface

Provides methods to interact with the table programmatically.

```typescript
interface TableViewRef<IdType, Item extends ItemBase<IdType>> {
  reloadData: () => Promise<void>;         // Refresh table data
  updateItem: (itemId: IdType, item: Partial<Item>) => void;  // Update single item
}
```

## Common Patterns

### 1. Creating a Resource List Page

```typescript
import { TableView, TableViewRef, Column, TableAction, SortOptions } from '@castmill/ui-common';

// Define item type with required ID
type MyItemWithId = MyItem & { id: number };

const MyPage: Component<{ store: AddonStore; params: any }> = (props) => {
  const [tableRef, setRef] = createSignal<TableViewRef<number, MyItemWithId>>();

  const fetchData = async ({
    page,
    sortOptions,
    search,
    filters,
  }: {
    page: { num: number; size: number };
    sortOptions: SortOptions;
    search?: string;
    filters?: Record<string, string | boolean>;
  }) => {
    const result = await MyService.fetchItems(
      props.store.env.baseUrl,
      props.store.organizations.selectedId,
      {
        page: page.num,
        page_size: page.size,
        sortOptions,
        search,
        filters,
      }
    );

    // Cast if necessary to ensure required ID
    return {
      data: result.data as MyItemWithId[],
      count: result.count,
    };
  };

  const columns: Column<number, MyItemWithId>[] = [
    {
      key: 'name',
      title: 'Name',  // Use 'title', not 'label'
      sortable: true,
      render: (item) => <div>{item.name}</div>,
    },
    {
      key: 'created_at',
      title: 'Created',
      sortable: true,
    },
  ];

  const actions: TableAction<MyItemWithId>[] = [
    {
      label: 'View',
      icon: BsEye,
      handler: (item) => console.log(item),
    },
  ];

  return (
    <TableView<number, MyItemWithId>
      title="My Resources"
      resource="items"
      params={props.params}
      fetchData={fetchData}
      ref={setRef}
      table={{ columns, actions }}
      pagination={{ itemsPerPage: 10 }}
    />
  );
};
```

### 2. Implementing Service Methods with Proper SortOptions

When implementing service methods that handle sorting, use the correct property names:

```typescript
// ✅ Correct
if (options.sortOptions?.key) {
  const { key, direction } = options.sortOptions;
  filteredData.sort((a, b) => {
    const comparison = String(a[key]).localeCompare(String(b[key]));
    return direction === 'ascending' ? comparison : -comparison;
  });
}

// ❌ Wrong - uses 'field' and 'asc'/'desc'
if (options.sortOptions.field) {
  const { field, direction } = options.sortOptions;
  return direction === 'asc' ? comparison : -comparison;
}
```

## Type Safety Best Practices

### 1. Always Extend ItemBase

When creating types for use with TableView:

```typescript
// Option A: Intersection type (recommended for existing types)
type WidgetWithId = JsonWidget & { id: number };

// Option B: Interface extension (for new types)
interface Widget extends ItemBase<number> {
  name: string;
  description?: string;
}
```

### 2. Match Generic Parameters

When using `TableView`, `Column`, `TableAction`, and `TableViewRef`, ensure all use the same type parameters:

```typescript
type MyItem = MyData & { id: number };

const columns: Column<number, MyItem>[] = [...];
const actions: TableAction<MyItem>[] = [...];
const [tableRef, setRef] = createSignal<TableViewRef<number, MyItem>>();

<TableView<number, MyItem>
  columns={columns}
  actions={actions}
  ref={setRef}
/>
```

### 3. Handle Optional IDs from APIs

Backend APIs often return data with optional IDs in TypeScript definitions, but actual responses always have IDs. Handle this with type assertions:

```typescript
const result = await MyService.fetch();
return {
  data: result.data as MyItemWithId[],  // Assert required ID
  count: result.count,
};
```

## Testing Components

`@castmill/ui-common/testing` has `mockMatchMedia` (viewport and pointer
queries), `setTheme('light' | 'dark')` / `THEMES` (sets `data-theme` on
`<html>`), and `colorLiterals(css)`, which lists colour literals outside
`var(...)` in compiled CSS: assert it is empty so styles only use `--cm-*`
tokens and work in both themes.

The package uses Vitest with a custom setup file (`test-setup.ts`). When writing tests:

```typescript
import { render } from '@solidjs/testing-library';
import { MyComponent } from './my-component';

describe('MyComponent', () => {
  it('should render correctly', () => {
    const { getByText } = render(() => <MyComponent />);
    expect(getByText('Expected Text')).toBeInTheDocument();
  });
});
```

## Common Pitfalls & Solutions

| Issue | Problem | Solution |
|-------|---------|----------|
| "Cannot read property 'field'" | Using wrong SortOptions property | Use `sortOptions?.key` not `sortOptions.field` |
| "Type 'ascending' has no overlap with 'asc'" | Using wrong direction values | Use `'ascending'`/`'descending'` not `'asc'`/`'desc'` |
| "'label' does not exist in type Column" | Wrong column property name | Use `title` not `label` |
| "Property 'id' is missing" | Optional ID in type | Create `type WithId = MyType & { id: IdType }` |
| Modal shows immediately | Wrong ref usage | Wrap in `<Show when={...}>` component |
| "description is required" | Missing Modal prop | Always provide `description` prop |
| White boxes in modal content | Text color inherits white | Add `color: #333;` to content divs and pre tags |

## Component Exports

The package exports from `src/index.ts`. Common imports:

```typescript
import {
  // Layout Components
  Button,
  IconButton,
  Modal,
  ModalRef,
  
  // Table Components
  TableView,
  TableViewRef,
  Column,
  TableAction,
  Table,
  
  // Other Components
  ConfirmDialog,
  Pagination,
  Filter,
  ToolBar,
  CircularProgress,

  // Inspector fields and trees
  TreeView,
  UnitInput,
  ColorField,
  ChecklistCard,

  // Metrics
  MetricGauge,
  StatTile,
  SegmentedBar,
  MetricGrid,
  metricTone,
  usagePercent,
  
  // Interfaces
  SortOptions,
  ItemBase,
  
  // Utilities
  ResourcesObserver,
} from '@castmill/ui-common';
```

## Build & Development

```bash
# Build the package
yarn workspace @castmill/ui-common build

# Run tests
yarn workspace @castmill/ui-common test

# Type check
yarn workspace @castmill/ui-common type-check
```

## Architecture Notes

- Components are built with **SolidJS**, not React
- Use `createSignal` for state, not `useState`
- Use `<Show when={...}>` instead of conditional rendering with `&&`
- JSX in SolidJS uses `class` not `className`
- Props are accessed directly, not destructured in the function signature (or use a store pattern)

## Future Improvements

- Add comprehensive Storybook documentation
- Expand test coverage for all components
- Document ResourcesObserver usage patterns
- Add examples for complex table customizations
- Document theming and styling patterns

---

**Last Updated**: October 2025  
**Maintained By**: AI Agent Documentation System  
**Related Docs**: See `agents/README.md` for complete project context

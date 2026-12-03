import { Column, ItemBase } from './table';

/** The user who created a resource, as resource lists return it. */
export interface JsonCreator {
  id: string;
  name: string | null;
}

/**
 * A table column with the user who created each item (`created_by`), so that
 * members of an organization know whom to ask about it. Items created before
 * this was recorded, or whose creator was deleted, show a dash.
 */
export const createdByColumn = <
  IdType = string,
  Item extends ItemBase<IdType> = ItemBase<IdType>,
>(
  title: string | (() => string)
): Column<IdType, Item> => ({
  key: 'created_by',
  title,
  sortable: false,
  render: (item: Item) => {
    const creator = item.created_by as JsonCreator | null | undefined;
    return (
      <span data-created-by={creator?.id ?? ''}>{creator?.name || '—'}</span>
    );
  },
});

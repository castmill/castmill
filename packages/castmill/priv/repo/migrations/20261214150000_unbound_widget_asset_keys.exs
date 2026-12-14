defmodule Castmill.Repo.Migrations.UnboundWidgetAssetKeys do
  use Ecto.Migration

  # Widget asset storage keys (`widget-assets/<slug>/<hash>/<path>`) embed a
  # slug of up to 255 characters, so they, and the stored-asset URLs a widget's
  # icons hold, can be longer than the `varchar(255)` the columns holding them
  # were created with. They become unbounded `varchar` (still `varchar`, which
  # queries cast the arrays they compare them to). The change is
  # binary-coercible, so no table is rewritten, but the GIN indexes on the
  # `asset_keys` arrays are rebuilt while the ACCESS EXCLUSIVE lock is held.
  # A column a trigger's `UPDATE OF` names can't change type, so those
  # triggers are recreated from their own definitions around the change.
  # The tables are locked first, all at once (`Castmill.Repo.lock_tables_sql/3`),
  # so this never holds one while waiting for another that a publish, install
  # or asset release holds while waiting for the first.

  @columns [
    {:widget_stored_assets, :key, :varchar, :string},
    {:widget_deferred_assets, :key, :varchar, :string},
    {:widget_packages, :asset_keys, {:array, :varchar}, {:array, :string}},
    {:widget_drafts, :asset_keys, {:array, :varchar}, {:array, :string}},
    {:widgets, :icon, :varchar, :string},
    {:widgets, :small_icon, :varchar, :string}
  ]

  def up, do: change_types(fn {table, column, type, _old} -> {table, column, type} end)
  def down, do: change_types(fn {table, column, _type, old} -> {table, column, old} end)

  defp change_types(pick) do
    tables = Enum.map(@columns, &to_string(elem(&1, 0)))

    %{rows: triggers} =
      repo().query!(
        """
        SELECT t.tgname, c.relname, pg_get_triggerdef(t.oid) FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        WHERE NOT t.tgisinternal AND c.relname = ANY($1)
        """,
        [tables]
      )

    execute(Castmill.Repo.lock_tables_sql(tables))

    for [name, table, _def] <- triggers, do: execute(~s|DROP TRIGGER "#{name}" ON "#{table}"|)

    for column <- @columns do
      {table, column, type} = pick.(column)
      alter table(table), do: modify(column, type)
    end

    for [_name, _table, definition] <- triggers, do: execute(definition)
  end
end

defmodule Castmill.Repo.Migrations.IndexWidgetAssetDirReferences do
  use Ecto.Migration

  # The widget asset directories (`widget-assets/<slug>/<hash>/`) each row of
  # the tables that can reference them uses, kept by triggers in the writing
  # transaction, so `Castmill.Widgets.Packages.missing_asset_dirs/1` looks up
  # only the directories it checks instead of scanning every row. The tables
  # and columns match `Castmill.Widgets.Packages.dir_sources/0`. Creating and
  # dropping the triggers blocks writes to their tables, which are locked
  # first, all at once (`Castmill.Repo.lock_tables_sql/3`), so this never holds
  # one while waiting for another that a transaction holding it waits for.
  @pattern ~S(widget-assets/[^/"\\[:space:]?#]+/[0-9a-f]{16}/)

  @sources [
    {"widget_packages", ~w(asset_keys)},
    {"widget_drafts",
     ~w(asset_keys template options_schema data_schema fonts fixtures translations settings)},
    {"widgets_config", ~w(options data)},
    {"widgets", ~w(icon small_icon fonts template options_schema data_schema assets translations)}
  ]

  def up do
    create table(:widget_asset_dir_refs, primary_key: false) do
      add(:dir, :text, null: false, primary_key: true)
      add(:source, :text, null: false, primary_key: true)
      add(:row_id, :text, null: false, primary_key: true)
    end

    create(index(:widget_asset_dir_refs, [:source, :row_id]))

    # The directories the `fields` of a row (as JSON) reference.
    execute("""
    CREATE FUNCTION widget_asset_dirs(row_data jsonb, fields text[]) RETURNS SETOF text
    LANGUAGE sql IMMUTABLE AS $$
      SELECT DISTINCT m[1] FROM regexp_matches(
        (SELECT string_agg(value::text, ' ') FROM jsonb_each(row_data) WHERE key = ANY(fields)),
        '#{@pattern}', 'g') AS m
    $$
    """)

    execute("""
    CREATE FUNCTION widget_asset_dir_refs_sync() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP <> 'INSERT' THEN
        DELETE FROM widget_asset_dir_refs
        WHERE source = TG_TABLE_NAME AND row_id = OLD.id::text;
      END IF;

      IF TG_OP <> 'DELETE' THEN
        INSERT INTO widget_asset_dir_refs (dir, source, row_id)
        SELECT d, TG_TABLE_NAME, NEW.id::text FROM widget_asset_dirs(to_jsonb(NEW), TG_ARGV) AS d
        ON CONFLICT DO NOTHING;
      END IF;

      RETURN NULL;
    END
    $$
    """)

    lock_tables([], "SHARE ROW EXCLUSIVE")

    for {table, fields} <- @sources do
      args = Enum.map_join(fields, ", ", &"'#{&1}'")

      execute("""
      CREATE TRIGGER widget_asset_dir_refs_sync
      AFTER INSERT OR DELETE OR UPDATE OF #{Enum.join(fields, ", ")} ON "#{table}"
      FOR EACH ROW EXECUTE FUNCTION widget_asset_dir_refs_sync(#{args})
      """)

      execute("""
      INSERT INTO widget_asset_dir_refs (dir, source, row_id)
      SELECT d, '#{table}', r.id::text FROM "#{table}" AS r
      CROSS JOIN LATERAL widget_asset_dirs(to_jsonb(r), ARRAY[#{args}]) AS d
      ON CONFLICT DO NOTHING
      """)
    end
  end

  def down do
    lock_tables(["widget_asset_dir_refs"], "ACCESS EXCLUSIVE")

    for {table, _} <- @sources,
        do: execute(~s|DROP TRIGGER widget_asset_dir_refs_sync ON "#{table}"|)

    execute("DROP FUNCTION widget_asset_dir_refs_sync()")
    execute("DROP FUNCTION widget_asset_dirs(jsonb, text[])")
    drop(table(:widget_asset_dir_refs))
  end

  # Creating or dropping a trigger takes SHARE ROW EXCLUSIVE, so reads go on;
  # down also drops `widget_asset_dir_refs`, which the triggers write.
  defp lock_tables(also, mode) do
    tables = Enum.map(@sources, &elem(&1, 0)) ++ also
    execute(Castmill.Repo.lock_tables_sql(tables, mode))
  end
end

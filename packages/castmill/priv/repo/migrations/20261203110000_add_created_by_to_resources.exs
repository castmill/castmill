defmodule Castmill.Repo.Migrations.AddCreatedByToResources do
  @moduledoc """
  Records which user created a media, playlist, channel or layout, or
  registered a device, so that the dashboard can show it. Existing resources
  have no creator. Deleting a user keeps their resources and clears the
  creator.

  Written so that large, busy tables are never blocked for long:

    * the column is added without a foreign key (a metadata-only change), with
      a short `lock_timeout` so the migration fails rather than queueing every
      query behind it;
    * the foreign key is added `NOT VALID` and validated separately, which
      checks existing rows without blocking reads or writes;
    * the indexes, which keep clearing the creator of a deleted user from
      scanning whole tables, are built concurrently (and an invalid one left
      by a failed build is dropped concurrently before retrying).
  """
  use Ecto.Migration

  @disable_ddl_transaction true
  @disable_migration_lock true

  @tables ~w(medias playlists channels layouts devices)

  def up do
    for table <- @tables do
      constraint = "#{table}_created_by_id_fkey"

      execute("SET lock_timeout = '5s'")
      execute("ALTER TABLE #{table} ADD COLUMN IF NOT EXISTS created_by_id uuid")

      execute("""
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = '#{constraint}') THEN
          ALTER TABLE #{table} ADD CONSTRAINT #{constraint}
            FOREIGN KEY (created_by_id) REFERENCES users(id) ON DELETE SET NULL NOT VALID;
        END IF;
      END $$
      """)

      execute("RESET lock_timeout")
      execute("ALTER TABLE #{table} VALIDATE CONSTRAINT #{constraint}")

      # A failed concurrent build leaves an invalid index behind, which
      # create_if_not_exists would skip. Drop it concurrently (not in a DO
      # block, where CONCURRENTLY isn't allowed) so reads and writes go on.
      flush()

      if invalid_index?("#{table}_created_by_id_index") do
        execute("DROP INDEX CONCURRENTLY IF EXISTS #{table}_created_by_id_index")
      end

      create_if_not_exists(index(table, [:created_by_id], concurrently: true))
    end
  end

  defp invalid_index?(name) do
    %{rows: rows} =
      repo().query!(
        """
        SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
        WHERE c.relname = $1 AND NOT i.indisvalid
        """,
        [name]
      )

    rows != []
  end

  def down do
    for table <- @tables do
      drop_if_exists(index(table, [:created_by_id], concurrently: true))
      execute("ALTER TABLE #{table} DROP COLUMN IF EXISTS created_by_id")
    end
  end
end

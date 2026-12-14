defmodule Castmill.Repo.Migrations.LockNewlyReferencedWidgetAssetDirs do
  use Ecto.Migration

  # A write that makes a row reference a widget asset directory it did not
  # reference before also takes, until commit, a shared advisory lock on the
  # asset lock of the slug owning it (`Castmill.Widgets.Packages.lock_slug/1`,
  # which `release_assets/3` takes exclusively). A release therefore waits for
  # such an uncommitted write and then sees its reference (MVCC hides it
  # before commit), instead of deleting the file it references. Locks are
  # taken in slug order (as `lock_assets/2`), and only for new references.
  # Their holders lock a slug before the widget rows, so writers that lock a
  # widget row first take the slugs they will reference before it
  # (`Castmill.Widgets.share_lock_widget/2`, used by playlist item saves);
  # here they, and writers already holding a slug's lock (unit ops, publish,
  # installs), re-acquire it at no cost.

  def up do
    execute("""
    CREATE OR REPLACE FUNCTION widget_asset_dir_refs_sync() RETURNS trigger
    LANGUAGE plpgsql AS $$
    DECLARE
      owner text;
    BEGIN
      IF TG_OP <> 'DELETE' THEN
        FOR owner IN
          SELECT DISTINCT split_part(d, '/', 2) COLLATE "C" AS slug
          FROM widget_asset_dirs(to_jsonb(NEW), TG_ARGV) AS d
          WHERE NOT EXISTS (
            SELECT 1 FROM widget_asset_dir_refs r
            WHERE r.source = TG_TABLE_NAME AND r.row_id = NEW.id::text AND r.dir = d
          )
          ORDER BY slug
        LOOP
          PERFORM pg_advisory_xact_lock_shared(hashtext('widget-package:' || owner));
        END LOOP;
      END IF;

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
  end

  def down do
    execute("""
    CREATE OR REPLACE FUNCTION widget_asset_dir_refs_sync() RETURNS trigger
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
  end
end

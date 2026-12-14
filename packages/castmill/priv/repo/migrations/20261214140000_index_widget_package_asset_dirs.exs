defmodule Castmill.Repo.Migrations.IndexWidgetPackageAssetDirs do
  use Ecto.Migration

  # A kept version also references the stored assets of other widgets its
  # widget row used by URL (not only its own `asset_keys`), so restoring it
  # still finds them: `asset_dirs` lists those directories
  # (`Castmill.Widgets.Packages.record_version/3`), and the
  # `widget_asset_dir_refs` trigger of `widget_packages` indexes them too.
  # Packages recorded before are backfilled from their content: JSON in SQL,
  # the others (ZIP) by scanning their entries (`backfill_packages/1`).

  def up do
    alter table(:widget_packages) do
      add(:asset_dirs, {:array, :text}, null: false, default: [])
    end

    execute("DROP TRIGGER widget_asset_dir_refs_sync ON widget_packages")
    create_trigger(~w(asset_keys asset_dirs))

    execute("""
    UPDATE widget_packages SET asset_dirs = ARRAY(
      SELECT widget_asset_dirs(jsonb_build_object('content', convert_from(content, 'UTF8')),
                               ARRAY['content']))
    WHERE content_type = 'application/json'
    """)

    flush()
    backfill_packages(repo())
  end

  # `Castmill.Widgets.Packages.asset_dirs/1`'s pattern.
  @asset_dir ~r"widget-assets/[^/\"\\\s?#]+/[0-9a-f]{16}/"

  @doc false
  def backfill_packages(repo) do
    %{rows: ids} =
      repo.query!("SELECT id FROM widget_packages WHERE content_type <> 'application/json'")

    # One package's content in memory at a time.
    for [id] <- ids do
      %{rows: [[content]]} =
        repo.query!("SELECT content FROM widget_packages WHERE id = $1", [id])

      with [_ | _] = dirs <- package_dirs(content) do
        repo.query!("UPDATE widget_packages SET asset_dirs = $2 WHERE id = $1", [id, dirs])
      end
    end

    :ok
  end

  # The directories a ZIP package's entries (or another package's content)
  # reference.
  defp package_dirs(content) do
    scan = fn bin, acc -> [Regex.scan(@asset_dir, bin) | acc] end

    case :zip.foldl(fn _name, _info, get_bin, acc -> scan.(get_bin.(), acc) end, [], {
           ~c"package.zip",
           content
         }) do
      {:ok, found} -> found
      _not_zip -> scan.(content, [])
    end
    |> List.flatten()
    |> Enum.uniq()
  end

  def down do
    execute("DROP TRIGGER widget_asset_dir_refs_sync ON widget_packages")

    alter table(:widget_packages) do
      remove(:asset_dirs)
    end

    create_trigger(~w(asset_keys))

    # Rebuild the package rows' references from `asset_keys` alone.
    execute("DELETE FROM widget_asset_dir_refs WHERE source = 'widget_packages'")

    execute("""
    INSERT INTO widget_asset_dir_refs (dir, source, row_id)
    SELECT d, 'widget_packages', p.id::text FROM widget_packages AS p
    CROSS JOIN LATERAL widget_asset_dirs(to_jsonb(p), ARRAY['asset_keys']) AS d
    ON CONFLICT DO NOTHING
    """)
  end

  defp create_trigger(fields) do
    execute("""
    CREATE TRIGGER widget_asset_dir_refs_sync
    AFTER INSERT OR DELETE OR UPDATE OF #{Enum.join(fields, ", ")} ON widget_packages
    FOR EACH ROW EXECUTE FUNCTION widget_asset_dir_refs_sync(#{Enum.map_join(fields, ", ", &"'#{&1}'")})
    """)
  end
end

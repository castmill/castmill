defmodule Castmill.Repo.Migrations.IndexWidgetPackageAssetDirs do
  use Ecto.Migration

  # A kept version also references the stored assets of other widgets its
  # widget row used by URL (not only its own `asset_keys`), so restoring it
  # still finds them: `asset_dirs` lists those directories
  # (`Castmill.Widgets.Packages.record_version/3`), and the
  # `widget_asset_dir_refs` trigger of `widget_packages` indexes them too.
  # Packages recorded before are backfilled from their decoded `widget.json`
  # (`backfill_packages/1`), the definition `record_version/3` takes them from.

  def up do
    alter table(:widget_packages) do
      add(:asset_dirs, {:array, :text}, null: false, default: [])
    end

    execute("DROP TRIGGER widget_asset_dir_refs_sync ON widget_packages")
    create_trigger(~w(asset_keys asset_dirs))

    flush()
    backfill_packages(repo())
  end

  # `Castmill.Widgets.Packages.asset_dirs/1`: its pattern, matched in the
  # re-encoded decoded JSON, so escaped paths (`widget-assets\/...`) are found.
  @asset_dir ~r"widget-assets/[^/\"\\\s?#]+/[0-9a-f]{16}/"
  # `Castmill.Widgets.PackageProcessor`'s package size limit, which also caps
  # the `widget.json` inflated from a ZIP.
  @max_widget_json 10 * 1024 * 1024

  @doc false
  def backfill_packages(repo) do
    %{rows: ids} = repo.query!("SELECT id FROM widget_packages")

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

  @doc """
  The directories a package's definition references: a JSON package's content,
  or the `widget.json` of a ZIP (its first entry of that name, as the upload
  processor takes it). Only that entry is inflated (with `inflate`, given the
  entry's reader), and only up to #{@max_widget_json} bytes; content that is not
  JSON is scanned as is.
  """
  def package_dirs(content, inflate \\ & &1.()) do
    zip =
      :zip.foldl(
        fn
          name, get_info, get_bin, nil ->
            if Path.basename(to_string(name)) == "widget.json",
              do: {:found, elem(get_info.(), 1) <= @max_widget_json && inflate.(get_bin)},
              else: nil

          _name, _info, _get_bin, found ->
            found
        end,
        nil,
        {~c"package.zip", content}
      )

    case zip do
      {:ok, {:found, json}} when is_binary(json) -> dirs(json)
      {:ok, _none_or_too_large} -> []
      _not_zip -> dirs(content)
    end
  end

  defp dirs(json) do
    text =
      case Jason.decode(json) do
        {:ok, decoded} -> Jason.encode!(decoded)
        {:error, _} -> json
      end

    Regex.scan(@asset_dir, text) |> List.flatten() |> Enum.uniq()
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

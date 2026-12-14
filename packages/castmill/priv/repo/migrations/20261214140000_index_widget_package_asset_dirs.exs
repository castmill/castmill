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

    flush()
    backfill_packages(repo())
  end

  require Logger

  # `Castmill.Widgets.Packages.asset_dirs/1`: its pattern, matched in the
  # re-encoded decoded JSON, so escaped paths (`widget-assets\/...`) are found.
  @asset_dir ~r"widget-assets/[^/\"\\\s?#]+/[0-9a-f]{16}/"
  # A ZIP's `widget.json` up to this size is inflated and decoded in memory.
  # Uploads only limited the compressed package, so a larger one is
  # scanned while inflating instead (`stream_dirs/2`), in memory bounded by
  # the chunks and this overlap kept between them (longer than any path).
  @max_widget_json 10 * 1024 * 1024
  @overlap 64 * 1024

  # Backfills `asset_dirs` and indexes those directories itself, with the
  # trigger dropped meanwhile: the trigger takes the asset advisory locks of the
  # directories a write newly references, which installs take before locking
  # `widget_packages`, so taking them while the migration holds that table's
  # lock (`ALTER TABLE`) could deadlock with a concurrent install. No write can
  # interleave, the table lock is held until the migration commits.
  # The trigger is then recreated to also watch `asset_dirs`.
  @doc false
  def backfill_packages(repo) do
    repo.query!("DROP TRIGGER widget_asset_dir_refs_sync ON widget_packages")
    %{rows: ids} = repo.query!("SELECT id FROM widget_packages")

    # One package's content in memory at a time.
    for [id] <- ids do
      %{rows: [[content]]} =
        repo.query!("SELECT content FROM widget_packages WHERE id = $1", [id])

      with [_ | _] = dirs <- package_dirs(content) do
        repo.query!("UPDATE widget_packages SET asset_dirs = $2 WHERE id = $1", [id, dirs])

        repo.query!(
          """
          INSERT INTO widget_asset_dir_refs (dir, source, row_id)
          SELECT d, 'widget_packages', $1::text FROM unnest($2::text[]) AS d
          ON CONFLICT DO NOTHING
          """,
          [to_string(id), dirs]
        )
      end
    end

    repo.query!(trigger_sql(~w(asset_keys asset_dirs)))
    :ok
  end

  @doc """
  The directories a package's definition references: a JSON package's content,
  or the `widget.json` of a ZIP (its first entry of that name, as the upload
  processor takes it). Only that entry is inflated: up to #{@max_widget_json}
  bytes with `inflate` (given the entry's reader) and decoded; a larger one is
  scanned while inflating (`stream_dirs/2`). Content that is not JSON is
  scanned as is.
  """
  def package_dirs(content, inflate \\ & &1.()) do
    zip =
      :zip.foldl(
        fn
          name, get_info, get_bin, nil ->
            cond do
              Path.basename(to_string(name)) != "widget.json" -> nil
              elem(get_info.(), 1) <= @max_widget_json -> {:found, inflate.(get_bin)}
              true -> {:large, name}
            end

          _name, _info, _get_bin, found ->
            found
        end,
        nil,
        {~c"package.zip", content}
      )

    case zip do
      {:ok, {:found, json}} -> dirs(json)
      {:ok, {:large, name}} -> stream_dirs(content, name)
      {:ok, nil} -> []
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

  @doc """
  The directories referenced by the ZIP entry `name` of `zip`, scanned in
  chunks while inflating it, with JSON string escapes (`\\/`, `\\u002f`, ...)
  decoded (`unescape/1`).
  An entry that can't be read is logged and has none.
  """
  def stream_dirs(zip, name) do
    {:ok, entries} = :zip.list_dir(zip)
    {:zip_file, _, _, _, offset, size} = List.keyfind(entries, name, 1)

    <<_::binary-size(offset), 0x04034B50::little-32, _::binary-size(4), method::little-16,
      _::binary-size(16), name_size::little-16, extra_size::little-16, _::binary>> = zip

    data = binary_part(zip, offset + 30 + name_size + extra_size, size)

    {dirs, _tail} = chunks(method, data, MapSet.new(), "")
    Enum.sort(dirs)
  rescue
    error ->
      Logger.warning(
        "IndexWidgetPackageAssetDirs: skipped widget.json #{name}: #{Exception.message(error)}"
      )

      []
  end

  # Stored entry.
  defp chunks(0, data, dirs, tail), do: scan(data, dirs, tail)

  # Deflated entry.
  defp chunks(8, data, dirs, tail) do
    z = :zlib.open()

    try do
      :ok = :zlib.inflateInit(z, -15)
      inflate_chunks(z, :zlib.safeInflate(z, data), dirs, tail)
    after
      :zlib.close(z)
    end
  end

  defp inflate_chunks(z, {:continue, out}, dirs, tail) do
    {dirs, tail} = scan(IO.iodata_to_binary(out), dirs, tail)
    inflate_chunks(z, :zlib.safeInflate(z, []), dirs, tail)
  end

  defp inflate_chunks(_z, {:finished, out}, dirs, tail),
    do: scan(IO.iodata_to_binary(out), dirs, tail)

  # Scans a chunk after the end of the previous one (`tail`, kept raw), so
  # paths and escapes split between chunks are found.
  defp scan(chunk, dirs, tail) do
    text = tail <> chunk
    found = Regex.scan(@asset_dir, unescape(text)) |> List.flatten()
    keep = min(byte_size(text), @overlap)
    {Enum.into(found, dirs), binary_part(text, byte_size(text) - keep, keep)}
  end

  @escape ~r/\\(?:u([dD][89abAB][0-9a-fA-F]{2})\\u([dD][c-fC-F][0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|(.))/s
  @escapes %{
    "\"" => "\"",
    "\\" => "\\",
    "/" => "/",
    "b" => "\b",
    "f" => "\f",
    "n" => "\n",
    "r" => "\r",
    "t" => "\t"
  }

  # Decodes JSON string escapes (`\/`, `\uXXXX` and surrogate pairs, `\n`,
  # ...) left to right. An escape cut off at the end of the text is left as is
  # (the next chunk scans it again, from the raw tail).
  @doc false
  def unescape(text) do
    Regex.replace(@escape, text, fn
      _, high, low, "", "" when high != "" ->
        <<0x10000 + (hex(high) - 0xD800) * 0x400 + hex(low) - 0xDC00::utf8>>

      escape, "", "", code, "" when code != "" ->
        case hex(code) do
          surrogate when surrogate in 0xD800..0xDFFF -> escape
          code -> <<code::utf8>>
        end

      escape, "", "", "", char ->
        Map.get(@escapes, char, escape)
    end)
  end

  defp hex(digits), do: String.to_integer(digits, 16)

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

  defp create_trigger(fields), do: execute(trigger_sql(fields))

  defp trigger_sql(fields) do
    """
    CREATE TRIGGER widget_asset_dir_refs_sync
    AFTER INSERT OR DELETE OR UPDATE OF #{Enum.join(fields, ", ")} ON widget_packages
    FOR EACH ROW EXECUTE FUNCTION widget_asset_dir_refs_sync(#{Enum.map_join(fields, ", ", &"'#{&1}'")})
    """
  end
end

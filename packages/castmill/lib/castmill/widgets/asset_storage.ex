defmodule Castmill.Widgets.AssetStorage do
  @moduledoc """
  Handles persistent storage and retrieval of widget assets.

  Assets are stored in `priv/static/widget_assets/{widget_slug}/`
  and served via the `/widget_assets/:slug/*path` route.
  """

  require Logger

  @assets_dir "priv/static/widget_assets"

  # Slugs become directory names: no dots or separators, so they cannot escape the
  # assets directory.
  @slug_format ~r/^[A-Za-z0-9][A-Za-z0-9_-]*$/

  @doc """
  Whether a slug is safe to use as an assets directory name.
  """
  def valid_slug?(slug) when is_binary(slug), do: Regex.match?(@slug_format, slug)
  def valid_slug?(_slug), do: false

  @doc """
  Returns the base directory for widget assets.
  """
  def assets_base_dir do
    Application.app_dir(:castmill, @assets_dir)
  end

  @doc """
  Returns the directory for a specific widget's assets.
  """
  def widget_assets_dir(widget_slug) do
    Path.join(assets_base_dir(), widget_slug)
  end

  @doc """
  The assets directory of a widget, when it has one: nil for a slug that
  cannot be a directory name (`valid_slug?/1`, e.g. widgets without a slug)
  and when the directory does not exist.
  """
  def existing_assets_dir(widget_slug) do
    if valid_slug?(widget_slug) do
      dir = widget_assets_dir(widget_slug)
      if File.dir?(dir), do: dir
    end
  end

  @doc """
  Returns the public URL path for a widget's assets.
  """
  def widget_assets_url(widget_slug) do
    "/widget_assets/#{widget_slug}"
  end

  @doc """
  The key under which a widget's assets directory counts in its organization's
  storage (a `Castmill.Widgets.WidgetStoredAsset`) when it is recorded there
  (clones' copies), deleted with it
  (`Castmill.Widgets.Packages.delete_local_assets/1`).
  """
  def stored_key(widget_slug), do: "widget_assets/#{widget_slug}"

  @doc """
  Stores assets from a temporary extraction directory to permanent storage.

  Returns {:ok, stored_assets} with updated paths, or {:error, reason}
  """
  def store_assets(widget_slug, %{dir: _temp_dir, files: files}) when map_size(files) > 0 do
    if valid_slug?(widget_slug),
      do: do_store_assets(widget_slug, files),
      else: {:error, "Invalid widget slug"}
  end

  def store_assets(_widget_slug, _assets), do: {:ok, %{files: %{}}}

  defp do_store_assets(widget_slug, files) do
    target_dir = widget_assets_dir(widget_slug)

    # Clean up existing assets for this widget
    if File.exists?(target_dir) do
      File.rm_rf!(target_dir)
    end

    File.mkdir_p!(target_dir)

    stored_files =
      files
      |> Enum.reduce_while(%{}, fn {relative_path, file_info}, acc ->
        source_path = file_info.path
        target_path = Path.join(target_dir, relative_path)

        # Ensure target directory exists
        target_path |> Path.dirname() |> File.mkdir_p!()

        case File.copy(source_path, target_path) do
          {:ok, _} ->
            public_url = "#{widget_assets_url(widget_slug)}/#{relative_path}"
            updated_info = Map.put(file_info, :url, public_url)
            {:cont, Map.put(acc, relative_path, updated_info)}

          {:error, reason} ->
            Logger.error("Failed to copy asset #{relative_path}: #{inspect(reason)}")
            {:halt, {:error, "Failed to store asset #{relative_path}: #{reason}"}}
        end
      end)

    case stored_files do
      {:error, _} = error ->
        error

      files_map ->
        {:ok, %{dir: target_dir, files: files_map, base_url: widget_assets_url(widget_slug)}}
    end
  end

  @doc """
  Resolves the icon field to a full URL if it's a relative asset path.
  """
  def resolve_icon(icon, widget_slug, _stored_assets) when is_binary(icon) do
    cond do
      # Already a data URL, an absolute URL or a resolved {{asset:...}} path
      String.starts_with?(icon, "data:") or String.starts_with?(icon, "http") or
          String.starts_with?(icon, "/") ->
        icon

      # Relative path - check if it's in stored assets
      true ->
        base_url = widget_assets_url(widget_slug)
        "#{base_url}/#{icon}"
    end
  end

  def resolve_icon(icon, _widget_slug, _stored_assets), do: icon

  @doc """
  Validates a public icon path before it is sent to clients.

  Returns the original icon when it is an external/data URL, an existing static
  widget asset, an existing uploaded widget asset, or a non-path icon glyph.
  Returns nil for broken relative icon paths so clients can fall back without
  generating avoidable 404 requests.
  """
  def sanitize_public_icon(icon) when is_binary(icon) do
    cond do
      String.starts_with?(icon, "data:") or
        String.starts_with?(icon, "http://") or
          String.starts_with?(icon, "https://") ->
        icon

      String.starts_with?(icon, "/widgets/") ->
        if static_asset_exists?(icon), do: icon, else: nil

      String.starts_with?(icon, "/widget_assets/") ->
        if uploaded_asset_exists?(icon), do: icon, else: nil

      String.starts_with?(icon, "/") ->
        nil

      true ->
        icon
    end
  end

  def sanitize_public_icon(icon), do: icon

  @doc """
  Extracts font metadata from widget assets and returns a list of font definitions
  suitable for the player's FontFace API.

  Parses the assets.fonts section from widget.json and creates URL mappings.
  Each font entry should have a "path" and optional "name" field.

  Returns a list of %{\"url\" => string, \"name\" => string} maps.
  """
  def extract_fonts(widget_data, widget_slug, stored_assets) do
    widget_data
    |> font_entries(&resolve_asset_url(&1, widget_slug, stored_assets))
    |> Enum.map(&Map.delete(&1, "path"))
  end

  @doc """
  The fonts declared in a package's `assets.fonts`: `%{"url", "name", "path"}` maps,
  `url` being `url_for.(path)` (nil when the file is missing). The name defaults
  to one derived from the key or file name.
  """
  def font_entries(widget_data, url_for) when is_function(url_for, 1) do
    assets = Map.get(widget_data, "assets") || %{}
    fonts_config = if is_map(assets), do: Map.get(assets, "fonts") || %{}, else: %{}

    fonts_config
    |> Enum.map(fn
      {font_key, %{"path" => path} = font_info} when is_binary(path) ->
        # Strip extension and format nicely (e.g., "PlayfairDisplay-Regular" -> "Playfair Display")
        name = Map.get(font_info, "name") || format_font_name(font_key, path)
        %{"url" => url_for.(path), "name" => name, "path" => path}

      _ ->
        nil
    end)
    |> Enum.reject(&is_nil/1)
  end

  # Resolves a relative asset path to a full URL
  defp resolve_asset_url(path, widget_slug, _stored_assets) do
    # The path is stored as-is (e.g., "assets/fonts/Lato-Regular.woff2")
    # so we use it directly without modification
    "#{widget_assets_url(widget_slug)}/#{path}"
  end

  # Format font name from key or path
  defp format_font_name(font_key, path) do
    # Try to create a nice font name from the key or path
    base_name =
      if path do
        Path.basename(path)
        # Remove extension
        |> Path.rootname()
      else
        font_key
      end

    # Convert camelCase/PascalCase to spaces, handle hyphens
    base_name
    |> String.replace(~r/([a-z])([A-Z])/, "\\1 \\2")
    |> String.replace("-", " ")
    |> String.replace("_", " ")
    |> String.split()
    |> Enum.map(&String.capitalize/1)
    |> Enum.join(" ")
  end

  @doc """
  Deletes all assets for a widget.
  """
  def delete_assets(widget_slug) do
    if target_dir = existing_assets_dir(widget_slug), do: File.rm_rf!(target_dir)
    :ok
  end

  @doc """
  Gets the full path for an asset file.
  Returns {:ok, path} if the file exists, {:error, :not_found} otherwise.
  """
  def get_asset_path(widget_slug, asset_path) do
    # Prevent directory traversal attacks
    if String.contains?(asset_path, "..") or not valid_slug?(widget_slug) do
      {:error, :invalid_path}
    else
      full_path = Path.join(widget_assets_dir(widget_slug), asset_path)

      if File.exists?(full_path) and File.regular?(full_path) do
        {:ok, full_path}
      else
        {:error, :not_found}
      end
    end
  end

  @doc """
  Gets the MIME type for a file based on its extension.
  """
  def get_mime_type(path) do
    ext = Path.extname(path) |> String.downcase()

    case ext do
      ".svg" -> "image/svg+xml"
      ".png" -> "image/png"
      ".jpg" -> "image/jpeg"
      ".jpeg" -> "image/jpeg"
      ".gif" -> "image/gif"
      ".webp" -> "image/webp"
      ".ico" -> "image/x-icon"
      ".woff" -> "font/woff"
      ".woff2" -> "font/woff2"
      ".ttf" -> "font/ttf"
      ".otf" -> "font/otf"
      ".css" -> "text/css"
      _ -> "application/octet-stream"
    end
  end

  defp static_asset_exists?(icon_path) do
    static_path =
      Application.app_dir(
        :castmill,
        Path.join("priv/static", String.trim_leading(icon_path, "/"))
      )

    File.exists?(static_path) and File.regular?(static_path)
  end

  defp uploaded_asset_exists?(icon_path) do
    case String.split(String.trim_leading(icon_path, "/"), "/", parts: 3) do
      ["widget_assets", widget_slug, asset_path] ->
        match?({:ok, _path}, get_asset_path(widget_slug, asset_path))

      _ ->
        false
    end
  end
end

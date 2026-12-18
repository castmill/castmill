defmodule Castmill.PlayerUpdates do
  @moduledoc """
  Player app and firmware updates for the Android, webOS, Samsung Tizen and
  Electron players, from the installation's update host (an S3-compatible
  bucket, e.g. Cloudflare R2, served at `update_url`). There is no index file: the newest version is
  found by listing the bucket, so the names are the contract:

      android/app/{version}/manifest.json     Android player (with its APK)
      android/andromote/{version}/manifest.json  Andromote (with its APK)
      webos/app/{version}/manifest.json       webOS player (with its .ipk)
      webos/firmware/{series}/{version}.epk   webOS firmware, uploaded by hand
      tizen/app/{version}/sssp_config.xml     Samsung Tizen (SSSP) player, with
                                              its CastmillPlayer.wgt
      electron/app/{platform}/{version}/manifest.json  Electron player per
                                              platform (`linux-x64`, ...)

  A player version counts once its `manifest.json` (Tizen:
  `sssp_config.xml`) is there (the build uploads it last). LG firmware is
  per model series: `{series}` is the display's model (`hardware` in its
  device info) without the leading size and the design suffix after the dash (`43SM3C-BF` is `SM3C`, see
  `firmware_series/1`). The firmware `{version}` is what the display reports
  as `environmentVersion` (`04.74.90`). Electron builds are per platform:
  `{platform}` is the device info `appPlatform` (`linux-x64`, `linux-arm64`,
  `windows-x64`, ...).
  Pre-releases (`1.2.0-rc.1`) are never the newest version.

  Nothing updates by itself: the dashboard shows the newest versions and the
  `update_app` and `update_firmware` commands carry the newest one as their
  `target` (see `target_for/2`). Players only install targets on the update
  host of their server.

      config :castmill, Castmill.PlayerUpdates,
        update_url: "https://update.example.com",
        bucket: "example-updates",
        # ExAws S3 settings for the bucket (read-only access is enough)
        s3: [host: "...", access_key_id: "...", secret_access_key: "..."]

  Without `update_url` and `bucket` no updates are known.
  """
  require Logger

  alias Castmill.Devices.Device

  @kinds %{
    "android-app" => "android/app/",
    "android-andromote" => "android/andromote/",
    "webos-app" => "webos/app/",
    "webos-firmware" => "webos/firmware/",
    "tizen-app" => "tizen/app/",
    "electron-app" => "electron/app/"
  }

  # The player app (device info `appType`) of each kind of app update.
  @app_kinds %{
    "android" => "android-app",
    "LG WebOS" => "webos-app",
    "Samsung Tizen" => "tizen-app",
    "Electron" => "electron-app"
  }

  # Electron builds are per platform (device info `appPlatform`).
  @electron_platform ~r/^(linux|windows|mac)-(x64|arm64)$/
  # electron-updater only installs x.y.z versions
  @electron_version ~r/^\d{1,9}\.\d{1,9}\.\d{1,9}$/

  # Tizen widget versions are x.y.z; the SSSP URL Launcher installs the
  # CastmillPlayer.wgt next to the sssp_config.xml it is pointed at.
  @tizen_version ~r/^\d{1,3}\.\d{1,3}\.\d{1,5}$/
  @tizen_widget "CastmillPlayer.wgt"

  @version ~r/^\d{1,9}(\.\d{1,9}){0,5}(-[0-9A-Za-z.-]{1,40})?$/

  @type target :: %{version: String.t(), url: String.t()}

  @doc "Whether an update host is configured."
  def configured? do
    config = config()
    present?(config[:update_url]) and present?(config[:bucket])
  end

  @doc """
  The newest version of each kind, keyed by `{kind, model}` (model is nil for
  apps): `%{version: ..., url: ...}`.
  """
  def index do
    cond do
      not configured?() -> %{}
      Process.whereis(__MODULE__.Cache) -> __MODULE__.Cache.index()
      true -> load_index()
    end
  end

  @doc "Lists the bucket and builds the index; empty when listing fails."
  def load_index do
    config = config()

    case list_keys(config) do
      {:ok, keys} ->
        build_index(keys, config[:update_url])

      {:error, reason} ->
        Logger.warning("Unable to list player updates: #{inspect(reason)}")
        %{}
    end
  end

  @doc """
  The newest version of each kind in a bucket listing. `update_url` is the
  public address of the bucket.
  """
  def build_index(keys, update_url) do
    base = String.trim_trailing(update_url, "/")
    keys = MapSet.new(keys)

    keys
    |> Enum.flat_map(&release(&1, keys))
    |> Enum.reduce(%{}, fn {key, version, path}, acc ->
      Map.update(acc, key, %{version: version, url: url(base, path)}, fn current ->
        if compare_versions(version, current.version) == :gt,
          do: %{version: version, url: url(base, path)},
          else: current
      end)
    end)
  end

  defp release(key, keys) do
    case String.split(key, "/") do
      [platform, "app", version, "manifest.json"] when platform in ["android", "webos"] ->
        with true <- release_version?(version),
             {:ok, path} <- app_file(platform, version, key, keys) do
          [{{"#{platform}-app", nil}, version, path}]
        else
          _ -> []
        end

      ["tizen", "app", version, "sssp_config.xml"] ->
        if Regex.match?(@tizen_version, version) and
             MapSet.member?(keys, "tizen/app/#{version}/#{@tizen_widget}"),
           do: [{{"tizen-app", nil}, version, key}],
           else: []

      ["android", "andromote", version, "manifest.json"] ->
        if release_version?(version),
          do: [{{"android-andromote", nil}, version, key}],
          else: []

      ["electron", "app", platform, version, "manifest.json"] ->
        if Regex.match?(@electron_platform, platform) and
             Regex.match?(@electron_version, version),
           do: [{{"electron-app", platform}, version, key}],
           else: []

      ["webos", "firmware", series, file] when series != "" ->
        version = String.replace_suffix(file, ".epk", "")

        if version != file and release_version?(version),
          do: [{{"webos-firmware", String.upcase(series)}, version, key}],
          else: []

      _ ->
        []
    end
  end

  # Android players read the manifest; webOS displays install the package.
  defp app_file("android", _version, manifest, _keys), do: {:ok, manifest}

  defp app_file("webos", version, _manifest, keys) do
    prefix = "webos/app/#{version}/"

    keys
    |> Enum.filter(fn key ->
      String.starts_with?(key, prefix) and String.ends_with?(key, ".ipk") and
        not String.contains?(String.replace_prefix(key, prefix, ""), "/")
    end)
    |> Enum.sort()
    |> case do
      [ipk | _] -> {:ok, ipk}
      [] -> :error
    end
  end

  defp url(base, path) do
    encoded =
      path
      |> String.split("/")
      |> Enum.map_join("/", &URI.encode(&1, fn c -> URI.char_unreserved?(c) end))

    "#{base}/#{encoded}"
  end

  @doc """
  The installed and newest versions for a device's dashboard: `app` for the
  Android, webOS, Samsung Tizen and Electron players, `firmware` for webOS
  displays. Nil for what the device can't update from here.
  """
  def updates_for(%Device{} = device) do
    index = index()

    %{
      configured: configured?(),
      app: app_status(device, index),
      firmware:
        status(
          firmware_kind(device),
          firmware_series(info(device, "hardware")),
          info(device, "environmentVersion"),
          index
        )
    }
  end

  @doc """
  The installed and newest Andromote versions (`current` is the version the
  agent reports), like the `app` entry of `updates_for/1`.
  """
  def andromote_update(current) do
    status("android-andromote", nil, current, index())
  end

  @doc "The newest Andromote version (its `manifest.json`), or nil."
  @spec andromote_target() :: target | nil
  def andromote_target, do: target("android-andromote", nil)

  @doc "Whether `latest` is newer than `current` (an unknown `current` is older)."
  def newer?(latest, current) do
    version?(latest) and (not version?(current) or compare_versions(latest, current) == :gt)
  end

  defp app_status(device, index) do
    {kind, platform} = app_kind(device)
    status(kind, platform, info(device, "appVersion"), index)
  end

  defp status(nil, _model, _current, _index), do: nil

  defp status(kind, model, current, index) do
    latest = Map.get(index, {kind, model})
    latest_version = latest && latest.version

    %{
      current: current,
      latest: latest_version,
      available: not is_nil(latest_version) and newer?(latest_version, current)
    }
  end

  @doc """
  The version an update command installs: the newest one for the device, or
  nil when there is none (or the command doesn't install anything).
  """
  @spec target_for(Device.t(), String.t()) :: target | nil
  def target_for(%Device{} = device, "update_app") do
    {kind, platform} = app_kind(device)
    target(kind, platform)
  end

  def target_for(%Device{} = device, "update_firmware"),
    do: target(firmware_kind(device), firmware_series(info(device, "hardware")))

  def target_for(_device, _command), do: nil

  defp target(nil, _model), do: nil

  defp target(kind, model) do
    case Map.get(index(), {kind, model}) do
      %{version: version, url: url} -> %{version: version, url: url}
      nil -> nil
    end
  end

  # The kind of app update and, for Electron, the platform the build is for.
  # Electron players that don't report a known platform get no updates.
  defp app_kind(device) do
    case Map.get(@app_kinds, info(device, "appType")) do
      "electron-app" ->
        platform = info(device, "appPlatform")

        if platform && Regex.match?(@electron_platform, platform),
          do: {"electron-app", platform},
          else: {nil, nil}

      kind ->
        {kind, nil}
    end
  end

  defp firmware_kind(device) do
    if info(device, "appType") == "LG WebOS" and firmware_series(info(device, "hardware")),
      do: "webos-firmware"
  end

  @doc """
  The LG model series of a display model, which its firmware is for: the
  model without the leading screen size and the design suffix after the
  dash, upper case. `43SM3C-BF` and `55SM3C-B` are both `SM3C`. Nil when
  nothing is left.
  """
  def firmware_series(model) when is_binary(model) do
    series =
      model
      |> String.split("-", parts: 2)
      |> hd()
      |> String.trim()
      |> String.replace(~r/^\d+/, "")
      |> String.upcase()

    if Regex.match?(~r/^[A-Z0-9]+$/, series), do: series
  end

  def firmware_series(_model), do: nil

  defp info(%Device{info: info}, key) when is_map(info) do
    case Map.get(info, key) do
      value when is_binary(value) -> value
      _ -> nil
    end
  end

  defp info(_device, _key), do: nil

  @doc "Whether `value` is a version: numbers separated by dots, maybe `-pre`."
  def version?(value) when is_binary(value), do: Regex.match?(@version, value)
  def version?(_), do: false

  defp release_version?(value), do: version?(value) and not String.contains?(value, "-")

  @doc """
  Compares two versions segment by segment as numbers (`03.30.85` is
  `3.30.85`, `1.10.0` is above `1.9.0`); a missing segment is 0 and a
  pre-release is below its release.
  """
  def compare_versions(a, b) do
    {a_main, a_pre} = parse_version(a)
    {b_main, b_pre} = parse_version(b)
    size = max(length(a_main), length(b_main))

    case compare(pad(a_main, size), pad(b_main, size)) do
      :eq -> compare_pre(a_pre, b_pre)
      other -> other
    end
  end

  defp parse_version(version) do
    {main, pre} =
      case String.split(version, "-", parts: 2) do
        [main, pre] -> {main, pre}
        [main] -> {main, nil}
      end

    {main |> String.split(".") |> Enum.map(&String.to_integer/1), pre}
  end

  defp pad(list, size), do: list ++ List.duplicate(0, size - length(list))

  defp compare(a, b) when a > b, do: :gt
  defp compare(a, b) when a < b, do: :lt
  defp compare(_, _), do: :eq

  defp compare_pre(nil, nil), do: :eq
  defp compare_pre(nil, _), do: :gt
  defp compare_pre(_, nil), do: :lt
  defp compare_pre(a, b), do: compare(a, b)

  defp list_keys(config) do
    case config[:list_keys] do
      fun when is_function(fun, 1) -> fun.(config)
      nil -> list_bucket(config)
    end
  end

  defp list_bucket(config) do
    overrides = Keyword.get(config, :s3, [])

    keys =
      Enum.flat_map(@kinds, fn {_kind, prefix} ->
        config[:bucket]
        |> ExAws.S3.list_objects_v2(prefix: prefix)
        |> ExAws.stream!(overrides)
        |> Enum.map(& &1.key)
      end)

    {:ok, keys}
  rescue
    error -> {:error, error}
  end

  defp config, do: Application.get_env(:castmill, __MODULE__, [])

  defp present?(value), do: is_binary(value) and value != ""
end

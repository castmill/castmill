defmodule Castmill.PlayerUpdatesTest do
  use Castmill.DataCase, async: false

  alias Castmill.Devices.Device
  alias Castmill.PlayerUpdates

  @url "https://update.example.com"

  @keys [
    "android/app/1.2.0/castmill-player-1.2.0.apk",
    "android/app/1.2.0/manifest.json",
    "android/app/1.10.0/castmill-player-1.10.0.apk",
    "android/app/1.10.0/manifest.json",
    # A pre-release, and a build that is still uploading (no manifest yet).
    "android/app/2.0.0-rc.1/manifest.json",
    "android/app/3.0.0/castmill-player-3.0.0.apk",
    "android/andromote/1.2.0/andromote-1.2.0.apk",
    "android/andromote/1.2.0/manifest.json",
    "android/andromote/1.3.0-rc.1/manifest.json",
    "webos/app/1.1.0/castmill-player-1.1.0.ipk",
    "webos/app/1.1.0/manifest.json",
    # No package.
    "webos/app/1.2.0/manifest.json",
    "webos/firmware/SM3C/04.74.90.epk",
    "webos/firmware/SM3C/04.8.0.epk",
    "webos/firmware/SM3C/notes.txt",
    "webos/firmware/uh5j/04.01.00.epk",
    "tizen/app/1.1.0/CastmillPlayer.wgt",
    "tizen/app/1.1.0/sssp_config.xml",
    "tizen/app/1.9.0/CastmillPlayer.wgt",
    "tizen/app/1.9.0/sssp_config.xml",
    # No widget, and versions the URL Launcher can't install.
    "tizen/app/2.0.0/sssp_config.xml",
    "tizen/app/2.1.0-rc.1/CastmillPlayer.wgt",
    "tizen/app/2.1.0-rc.1/sssp_config.xml",
    "tizen/app/2.2/CastmillPlayer.wgt",
    "tizen/app/2.2/sssp_config.xml",
    "electron/app/linux-x64/1.2.0/castmill-player-1.2.0-linux-x64.AppImage",
    "electron/app/linux-x64/1.2.0/manifest.json",
    "electron/app/linux-x64/1.3.0/manifest.json",
    "electron/app/windows-x64/1.2.0/manifest.json",
    "electron/app/linux-x64/1.4.0-rc.1/manifest.json",
    "electron/app/linux-x64/2.0/manifest.json",
    "electron/app/linux-x64/1.5.0.1/manifest.json",
    # Not a platform.
    "electron/app/beos-ppc/9.0.0/manifest.json"
  ]

  setup do
    previous = Application.get_env(:castmill, PlayerUpdates)
    configure(@keys)

    on_exit(fn ->
      if previous,
        do: Application.put_env(:castmill, PlayerUpdates, previous),
        else: Application.delete_env(:castmill, PlayerUpdates)
    end)
  end

  defp configure(keys) do
    Application.put_env(:castmill, PlayerUpdates,
      update_url: @url,
      bucket: "updates",
      list_keys: fn _config -> {:ok, keys} end
    )
  end

  defp device(info), do: %Device{info: info}

  test "the newest release of each kind, from the names alone" do
    assert PlayerUpdates.build_index(@keys, @url <> "/") == %{
             {"android-app", nil} => %{
               version: "1.10.0",
               url: "#{@url}/android/app/1.10.0/manifest.json"
             },
             {"android-andromote", nil} => %{
               version: "1.2.0",
               url: "#{@url}/android/andromote/1.2.0/manifest.json"
             },
             {"webos-app", nil} => %{
               version: "1.1.0",
               url: "#{@url}/webos/app/1.1.0/castmill-player-1.1.0.ipk"
             },
             {"webos-firmware", "SM3C"} => %{
               version: "04.74.90",
               url: "#{@url}/webos/firmware/SM3C/04.74.90.epk"
             },
             {"webos-firmware", "UH5J"} => %{
               version: "04.01.00",
               url: "#{@url}/webos/firmware/uh5j/04.01.00.epk"
             },
             {"tizen-app", nil} => %{
               version: "1.9.0",
               url: "#{@url}/tizen/app/1.9.0/sssp_config.xml"
             },
             {"electron-app", "linux-x64"} => %{
               version: "1.3.0",
               url: "#{@url}/electron/app/linux-x64/1.3.0/manifest.json"
             },
             {"electron-app", "windows-x64"} => %{
               version: "1.2.0",
               url: "#{@url}/electron/app/windows-x64/1.2.0/manifest.json"
             }
           }
  end

  test "versions compare as numbers, with pre-releases below their release" do
    assert PlayerUpdates.compare_versions("1.10.0", "1.9.0") == :gt
    assert PlayerUpdates.compare_versions("03.30.85", "3.30.85") == :eq
    assert PlayerUpdates.compare_versions("1.2", "1.2.0") == :eq
    assert PlayerUpdates.compare_versions("1.2.0-rc.1", "1.2.0") == :lt
    assert PlayerUpdates.compare_versions("1.2.0", "1.2.0-rc.1") == :gt
    refute PlayerUpdates.version?("1.2.0/../x")
    refute PlayerUpdates.version?(nil)
  end

  test "an Android player behind the newest version" do
    android = device(%{"appType" => "android", "appVersion" => "1.2.0"})

    assert PlayerUpdates.updates_for(android) == %{
             configured: true,
             app: %{current: "1.2.0", latest: "1.10.0", available: true},
             firmware: nil
           }

    assert PlayerUpdates.target_for(android, "update_app") == %{
             version: "1.10.0",
             url: "#{@url}/android/app/1.10.0/manifest.json"
           }

    assert PlayerUpdates.target_for(android, "update_firmware") == nil
    assert PlayerUpdates.target_for(android, "reboot_device") == nil
  end

  test "Andromote updates by the version the agent reports" do
    assert PlayerUpdates.andromote_update("1.1.9") ==
             %{current: "1.1.9", latest: "1.2.0", available: true}

    assert %{available: false} = PlayerUpdates.andromote_update("1.2.0")
    assert %{available: true} = PlayerUpdates.andromote_update(nil)

    assert PlayerUpdates.andromote_target() == %{
             version: "1.2.0",
             url: "#{@url}/android/andromote/1.2.0/manifest.json"
           }
  end

  test "firmware is per model series" do
    assert PlayerUpdates.firmware_series("43SM3C-BF") == "SM3C"
    assert PlayerUpdates.firmware_series("55sm3c-b") == "SM3C"
    assert PlayerUpdates.firmware_series("55XS2E-BH") == "XS2E"
    assert PlayerUpdates.firmware_series("UH5J") == "UH5J"
    assert PlayerUpdates.firmware_series("43-BF") == nil
    assert PlayerUpdates.firmware_series("OLED 55") == nil
    assert PlayerUpdates.firmware_series(nil) == nil
  end

  test "a webOS display: app and firmware of its model series" do
    display =
      device(%{
        "appType" => "LG WebOS",
        "appVersion" => "1.1.0",
        "hardware" => "43SM3C-BF",
        "environmentVersion" => "04.74.00"
      })

    assert %{
             app: %{current: "1.1.0", latest: "1.1.0", available: false},
             firmware: %{current: "04.74.00", latest: "04.74.90", available: true}
           } = PlayerUpdates.updates_for(display)

    assert %{version: "04.74.90", url: "#{@url}/webos/firmware/SM3C/04.74.90.epk"} =
             PlayerUpdates.target_for(display, "update_firmware")

    assert %{version: "04.01.00"} =
             PlayerUpdates.target_for(
               device(%{"appType" => "LG WebOS", "hardware" => "65UH5J-B"}),
               "update_firmware"
             )

    other_model = device(%{"appType" => "LG WebOS", "hardware" => "65UH5F"})

    assert %{firmware: %{latest: nil, available: false}, app: %{available: true}} =
             PlayerUpdates.updates_for(other_model)

    assert PlayerUpdates.target_for(other_model, "update_firmware") == nil
  end

  test "a Samsung Tizen display updates through its URL Launcher folder" do
    display =
      device(%{"appType" => "Samsung Tizen", "appVersion" => "1.1.0", "hardware" => "OM55N-S"})

    assert PlayerUpdates.updates_for(display) == %{
             configured: true,
             app: %{current: "1.1.0", latest: "1.9.0", available: true},
             firmware: nil
           }

    assert PlayerUpdates.target_for(display, "update_app") == %{
             version: "1.9.0",
             url: "#{@url}/tizen/app/1.9.0/sssp_config.xml"
           }

    assert PlayerUpdates.target_for(display, "update_firmware") == nil
  end

  test "an Electron player updates to the newest build for its platform" do
    linux =
      device(%{"appType" => "Electron", "appVersion" => "1.2.0", "appPlatform" => "linux-x64"})

    assert PlayerUpdates.updates_for(linux) == %{
             configured: true,
             app: %{current: "1.2.0", latest: "1.3.0", available: true},
             firmware: nil
           }

    assert PlayerUpdates.target_for(linux, "update_app") == %{
             version: "1.3.0",
             url: "#{@url}/electron/app/linux-x64/1.3.0/manifest.json"
           }

    windows =
      device(%{"appType" => "Electron", "appVersion" => "1.2.0", "appPlatform" => "windows-x64"})

    assert %{app: %{latest: "1.2.0", available: false}} = PlayerUpdates.updates_for(windows)

    arm =
      device(%{"appType" => "Electron", "appVersion" => "1.2.0", "appPlatform" => "linux-arm64"})

    assert %{app: %{latest: nil, available: false}} = PlayerUpdates.updates_for(arm)
    assert PlayerUpdates.target_for(arm, "update_app") == nil
  end

  test "other players and an unconfigured host have no updates" do
    # Electron players that don't report their platform.
    assert %{app: nil, firmware: nil} =
             PlayerUpdates.updates_for(device(%{"appType" => "Electron"}))

    assert %{app: nil} =
             PlayerUpdates.updates_for(
               device(%{"appType" => "Electron", "appPlatform" => "../x"})
             )

    assert %{app: nil, firmware: nil} = PlayerUpdates.updates_for(device(nil))

    Application.delete_env(:castmill, PlayerUpdates)
    android = device(%{"appType" => "android", "appVersion" => "1.0.0"})

    assert PlayerUpdates.updates_for(android) == %{
             configured: false,
             app: %{current: "1.0.0", latest: nil, available: false},
             firmware: nil
           }

    assert PlayerUpdates.target_for(android, "update_app") == nil
  end

  test "a failed listing means no updates" do
    Application.put_env(:castmill, PlayerUpdates,
      update_url: @url,
      bucket: "updates",
      list_keys: fn _config -> {:error, :timeout} end
    )

    assert ExUnit.CaptureLog.capture_log(fn -> assert PlayerUpdates.index() == %{} end) =~
             "Unable to list player updates"
  end

  test "the cache lists the bucket again after max_age" do
    parent = self()

    Application.put_env(:castmill, PlayerUpdates,
      update_url: @url,
      bucket: "updates",
      list_keys: fn _config ->
        send(parent, :listed)
        {:ok, @keys}
      end
    )

    start_supervised!({PlayerUpdates.Cache, max_age: 50})

    assert %{{"android-app", nil} => %{version: "1.10.0"}} = PlayerUpdates.index()
    assert %{} = PlayerUpdates.index()
    assert_received :listed
    refute_received :listed

    Process.sleep(60)
    PlayerUpdates.index()
    assert_received :listed
  end

  test "a slow listing means no updates until it completes" do
    Application.put_env(:castmill, PlayerUpdates,
      update_url: @url,
      bucket: "updates",
      list_keys: fn _config ->
        Process.sleep(100)
        {:ok, @keys}
      end
    )

    start_supervised!(PlayerUpdates.Cache)

    assert ExUnit.CaptureLog.capture_log(fn ->
             assert PlayerUpdates.Cache.index(10) == %{}
           end) =~ "Player updates are not available"

    assert %{{"android-app", nil} => _} = PlayerUpdates.Cache.index()
  end
end

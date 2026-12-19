# Player updates (Android, webOS, Samsung Tizen and Electron)

Android, webOS, Samsung Tizen and Electron players update their app, and webOS displays their firmware,
from the installation's **update host**: an S3-compatible bucket (for example
Cloudflare R2) served over HTTPS. Nothing updates by itself. The dashboard
shows when a newer version exists, and the **Update App** and **Update
Firmware** maintenance actions install the newest one.

## Bucket layout

There is no index file and no `latest.*` file. The server lists the bucket and
reads the versions from the names, so the layout is the contract:

```text
android/app/{version}/castmill-player-{version}.apk
android/app/{version}/manifest.json         # uploaded last
android/andromote/{version}/andromote-{version}.apk
android/andromote/{version}/manifest.json   # uploaded last
webos/app/{version}/castmill-player-{version}.ipk
webos/app/{version}/manifest.json           # uploaded last
webos/firmware/{series}/{firmware version}.epk
tizen/app/{version}/CastmillPlayer.wgt
tizen/app/{version}/sssp_config.xml        # uploaded last
electron/app/{platform}/{version}/castmill-player-{version}-{arch}.{AppImage|exe}
electron/app/{platform}/{version}/latest-linux.yml | latest-linux-arm64.yml | latest.yml
electron/app/{platform}/{version}/manifest.json   # uploaded last
```

- A player version counts once its `manifest.json` exists. Builds upload it
  last, so a half-uploaded version is never offered.
- The Android target is the version's `manifest.json`, which the native
  updater reads (`versionCode`, a `url` relative to the manifest and
  `sha256`). The webOS target is the first `.ipk` directly in the version
  folder.
- A Samsung Tizen version counts once its `sssp_config.xml` exists and its
  `CastmillPlayer.wgt` is next to it; versions must be `x.y.z` (the URL
  Launcher format). The target is the `sssp_config.xml`.
- Electron builds are per platform: `{platform}` is `linux-x64`,
  `linux-arm64` or `windows-x64` (`{os}-{arch}`, matching
  `^(linux|windows|mac)-(x64|arm64)$`). The target is the version's
  `manifest.json` (`version`, `platform`, `file`, a `url` relative to the
  manifest, `sha256`, `size` and `files`, every file in the folder). The
  folder also holds electron-updater's metadata (`latest*.yml`), which the
  player's updater reads.
- Firmware is uploaded by hand: unzip LG's download and store the `.epk` as
  `webos/firmware/{series}/{firmware version}.epk`. LG firmware is per model
  series: `{series}` is the display's `hardware` in its device info (SCAP
  `modelName`) without the leading screen size and the design suffix after
  the dash, so `43SM3C-BF` and `55SM3C-B` share `SM3C`
  (`Castmill.PlayerUpdates.firmware_series/1`, not case-sensitive). The
  version uses the format of its `environmentVersion` (SCAP
  `firmwareVersion`), for example `webos/firmware/SM3C/04.74.90.epk`.
- Versions are compared numerically per dot-separated part, padded with zeros
  (`03.30.85` equals `3.30.85`). Anything with a `-` (`1.2.0-rc.1`) is a
  pre-release and is never the newest version.
- To withdraw a version, delete its folder (or `.epk`); the previous version
  becomes the newest again. webOS installs a lower app version, so **Update
  App** then rolls a display back (the dashboard shows it as up to date, since
  it only flags newer versions). Electron players also install a lower
  version. Android only installs a higher
  `versionCode`, and the Samsung URL Launcher only a higher widget version,
  so roll those back by releasing a new version.

## Server

`Castmill.PlayerUpdates` builds the index (`{kind, series} => %{version, url}`)
from the bucket listing. `Castmill.PlayerUpdates.Cache` keeps it for a minute
on web nodes. A failing listing, or one that takes longer than 10 seconds,
logs a warning and counts as no updates (a slow listing is still cached when
it completes).

```elixir
config :castmill, Castmill.PlayerUpdates,
  update_url: "https://update.example.com",
  bucket: "example-updates",
  s3: [host: "...", access_key_id: "...", secret_access_key: "..."]
```

`config/runtime.exs` sets it from `PLAYER_UPDATES_URL` (https),
`PLAYER_UPDATES_BUCKET`, `PLAYER_UPDATES_S3_ENDPOINT` (default AWS S3; for R2
`https://<account id>.r2.cloudflarestorage.com`), `PLAYER_UPDATES_S3_REGION`
(default `auto` for R2 endpoints, `us-east-1` otherwise),
`PLAYER_UPDATES_ACCESS_KEY_ID` and
`PLAYER_UPDATES_SECRET_ACCESS_KEY`. A read-only token is enough. Without
`PLAYER_UPDATES_URL` and a bucket, no updates are known.

- The kind of app comes from the device info `appType`: `android`,
  `LG WebOS`, `Samsung Tizen` or `Electron`. Electron players also report
  `appPlatform` (for example `linux-x64`); without a valid one they get no
  updates. Other
  players (for example legacy adapters) get no updates.
- `GET /dashboard/devices/:device_id/updates` (devices `:show` permission)
  returns `configured` and, for `app` and `firmware`,
  `%{current, latest, available}` or `nil`. An unknown current version counts
  as available.
- The `update_app` and `update_firmware` commands carry the newest version as
  `target: %{version, url}`.
- Andromote (kind `android-andromote`) uses the same rules: the target is its
  `manifest.json`. It is not a player app, so it is not in `/updates`; the
  Remote management panel shows it and the agent installs it itself
  (`PlayerUpdates.andromote_update/1`, `andromote_target/0`; see
  [ANDROMOTE.md](ANDROMOTE.md), "Self-update").
- A player that starts an update itself (the on-screen menu) asks for it over
  the device channel: `update:target` with `%{command}` replies
  `%{target: target | nil}`.

## Player

`Machine.update(target)` and `Machine.updateFirmware(target)` receive the
target (`UpdateTarget`). `Device` passes the command's target, or asks the
server when the command has none. Before installing, players check the target
with `requireUpdateTarget`: it must be on the `updateUrl` of the server the
player is connected to (from the build's server list). Players connected to a
custom server, or to a server without an update host, cannot update.

- Android (privileged devices only) runs the native updater with the
  manifest URL.
- webOS points the display's update server (SCAP FQDN mode) at the IPK URL,
  upgrades and reboots; firmware downloads the EPK URL and installs it.
- Samsung Tizen checks the target is an `sssp_config.xml`, points the URL
  Launcher (`b2bcontrol.setURLLauncherAddress`) at its folder and reboots;
  the display installs the newer `CastmillPlayer.wgt` at startup.
- Electron reads the manifest, checks its version and platform, points
  electron-updater at the version folder (which verifies the download's
  sha512 from `latest*.yml`), installs and restarts. Only packaged builds that
  can replace themselves (the Windows NSIS install, or an AppImage) offer
  **Update App**.

The dashboard's maintenance tab shows "Update available: {version}" or
"Up to date ({version})" under each supported update action.

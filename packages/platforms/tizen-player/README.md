# Castmill Samsung Tizen (SSSP) player

Castmill player for Samsung Smart Signage Platform displays running Tizen
(SSSP 4 / Tizen 3.0 and newer), for example the OM55N-S. It packages the
shared Castmill `Device` as a Tizen web application (`.wgt`).

User documentation: `packages/website/docs/players/tizen.md`.

## Architecture

It takes the best of the two other native players:

- From the **webOS** player (`@castmill/webos-player/shared`, imported as a
  source subpath): the one-argument WebSocket, the two-loaded-video decoder
  budget and video seek/stall recovery, `MemoryCache` and the startup retry
  and runtime watchdog design.
- From the **Electron** player: files downloaded to disk by the platform
  (here `tizen.download`) and served from local `file://` URLs, so large
  videos are not held in memory and survive reboots.

Samsung-specific code:

| Module                        | Purpose                                                                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `src/native/samsung.ts`       | Typed, feature-detected access to `b2bapis.b2bcontrol`, `webapis.productinfo`/`network` and `tizen.*`.       |
| `src/native/filesystem.ts`    | Promise wrappers over `tizen.filesystem` (`wgt-private`).                                                    |
| `src/native/download.ts`      | `tizen.download` into `wgt-private/castmill-cache`.                                                          |
| `src/classes/file-storage.ts` | `StorageIntegration`: public media via the download manager, data/code (≤ 5 MiB) written for offline start. |
| `src/classes/tizen-machine.ts`| `Machine`: hardware ID `sha256(wired MAC || network MAC)`, telemetry, reboot, shutdown, URL Launcher update. |

The `$WEBAPIS`/`$B2BAPIS` script tags in `index.html` are provided by the
display and are not bundled (the Vite legacy plugin warns about them).

## Development

```bash
yarn build:cache && yarn build:player && yarn build:device   # repository root
cd packages/platforms/tizen-player
yarn typecheck && yarn lint && yarn format:check
yarn test:coverage      # 90% thresholds
yarn build              # dist/ with config.xml and icon.png
TIZEN_SECURITY_PROFILE=<profile> yarn package   # build/CastmillPlayer.wgt + sssp_config.xml
```

`yarn package` needs the Tizen Studio `tizen` CLI and a Samsung certificate
profile (partner/public level for the `b2bcontrol` privilege). The
`config.xml` version must match `package.json`.

At cold start, persisted data/code is restored newest-first within a 10 MiB
aggregate blob budget. The same limit applies during normal operation:
least-recently-used text blobs are revoked, while their persisted files remain
available for lazy reload. Session-only text larger than 10 MiB is not cached.

## Updates

Upload `CastmillPlayer.wgt`, then `sssp_config.xml`, to
`tizen/app/{version}/` on the update host (see
`agents/systems/PLAYER-UPDATES.md`). **Update App** points the URL Launcher at
that folder and reboots; the display installs only higher versions.

## Hardware validation

Built from Samsung's published APIs. Validate on physical displays before
release: visible video frames and the two-decoder budget, playback of
downloaded `file://` media, the URL Launcher update and reboot, `b2bcontrol`
callback signatures, connection types and Wi-Fi signal levels, and
temperature units.

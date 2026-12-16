# Castmill webOS Signage Player

The webOS player is the Castmill digital signage client for LG commercial
displays running webOS Signage. It combines:

- a SolidJS and Vite web application;
- the shared `@castmill/device`, `@castmill/player`, and `@castmill/cache`
  packages;
- LG's Signage Control API (SCAP) for storage, power, timers, telemetry,
  application updates, and firmware updates; and
- the current `@webos-tools/cli` commands for IPK packaging, installation, and
  debugging.

This package targets **webOS Signage**, not the consumer LG webOS TV platform.
The application ID is `com.lg.app.signage`, the launcher title is
**Castmill Player**, and the current application version is `1.0.0`. webOS
only accepts numeric `major.minor.patch` app versions in `appinfo.json`.

## Project layout

| Path                           | Purpose                                                                                    |
| ------------------------------ | ------------------------------------------------------------------------------------------ |
| `src/`                         | SolidJS application and webOS implementations of the Castmill machine and cache interfaces |
| `src/classes/webos-machine.ts` | SCAP-backed device identity, settings, lifecycle actions, updates, timers, and telemetry   |
| `src/classes/file-storage.ts`  | SCAP internal-storage media cache                                                          |
| `src/native/`                  | Typed Promise wrappers around the callback-based SCAP APIs                                 |
| `src/shared/`                  | SCAP-free WebOS playback, decoder budget, transport, memory storage, routing, and logging shared with the legacy adapter |
| `public/appinfo.json`          | webOS application ID, version, title, icons, orientations, and security settings           |
| `public/lib/`                  | SCAP loader, TypeScript declarations, and locally supplied LG SCAP libraries               |
| `vite.config.ts`               | Legacy Chromium-compatible Vite build configuration                                        |
| `build/`                       | Generated IPK output                                                                       |

## Prerequisites

- Dependencies installed from the monorepo root with `yarn install`
- Node.js and Yarn versions compatible with the root workspace for Vite,
  TypeScript, and tests
- The current `@webos-tools/cli` package
- `ares-package`, `ares-setup-device`, `ares-install`, `ares-launch`,
  `ares-inspect`, `ares-novacom`, and `ares-config` available on `PATH`
- SCAP 1.5 and 1.7 libraries downloaded from LG
- An LG webOS Signage display with development access enabled, or a compatible
  LG webOS Signage emulator

Install the current CLI globally with the same supported Node.js environment
used by the repository:

```bash
npm install --global @webos-tools/cli
```

The CLI requires Node.js 14.15.1 or newer and is tested upstream with Node.js 24. Confirm that the commands resolve to the new package:

```bash
ares-package --version
npm list --global @webos-tools/cli
```

The unified CLI defaults to the consumer TV profile. Select the Signage profile
before configuring displays or deploying the player:

```bash
ares-config --profile signage
ares-config --profile-details
```

The profile is stored by the CLI and remains active for later commands. If you
also develop consumer TV or webOS OSE applications, check the active profile
before deploying this package.

## Install dependencies

Install workspace dependencies from the repository root:

```bash
yarn install
```

The commands in the following sections are run from
`packages/platforms/webos-player` unless stated otherwise:

```bash
cd packages/platforms/webos-player
```

## Install the SCAP API libraries

The SCAP libraries are required on the display but are not distributed in this
repository.

1. Download the SCAP API libraries for versions 1.5 and 1.7 from the
   [LG webOS Signage Developer site](https://webossignage.developer.lge.com/).
2. Extract them into `public/lib/` so the directories have this structure:

   ```text
   public/lib/
   ├── scap_1.5/
   │   ├── cordova/
   │   │   └── 2.7.0/
   │   │       └── cordova.webos.js
   │   └── cordova-cd/
   │       ├── configuration.js
   │       ├── deviceInfo.js
   │       ├── inputSource.js
   │       ├── power.js
   │       ├── security.js
   │       ├── signage.js
   │       ├── sound.js
   │       ├── storage.js
   │       ├── time.js
   │       ├── utility.js
   │       └── video.js
   └── scap_1.7/
       ├── cordova/
       │   └── 2.7.0/
       │       └── cordova.webos.js
       └── cordova-cd/
           ├── configuration.js
           ├── deviceInfo.js
           ├── inputSource.js
           ├── iot.js
           ├── power.js
           ├── security.js
           ├── signage.js
           ├── sound.js
           ├── storage.js
           ├── time.js
           ├── utility.js
           └── video.js
   ```

`public/lib/.gitignore` excludes all `scap_*` directories, so these local
libraries remain available for builds without being committed.

`yarn build` and `yarn package` fail when these files are missing, because the
app would otherwise fail on the display with `DeviceInfo is not defined`. Set
`WEBOS_ALLOW_MISSING_SCAP=1` to downgrade the failure to a warning for builds
that are not deployed (the monorepo `yarn build:all` does this).

At runtime, `public/lib/scap-loader.js` selects SCAP 1.5 for webOS Signage 3.0
and 3.2. It selects SCAP 1.7 for webOS Signage 4.0 and newer. Keep both
versions in release packages when supporting both display generations.

## Configure the player

### Castmill server URLs

Castmill has no built-in servers: each installation builds its players with
its own. They are set when building `@castmill/device`, in the environment or
`packages/device/.env.local`, then the player is rebuilt:

| Variable                        | Meaning                                       |
| ------------------------------- | --------------------------------------------- |
| `VITE_PRODUCTION_BASE_URL`      | **Production** server in the menu             |
| `VITE_PRODUCTION_DASHBOARD_URL` | Optional: its dashboard, for the QR code      |
| `VITE_PRODUCTION_UPDATE_URL`    | Its update host (see [Updates](#update-host)) |
| `VITE_DEV_BASE_URL`             | **Development** server in the menu            |
| `VITE_DEV_DASHBOARD_URL`        | Optional: its dashboard                       |
| `VITE_DEV_UPDATE_URL`           | Its update host                               |
| `VITE_DEFAULT_BASE_URL`         | Server used until another one is selected     |

```dotenv
# packages/device/.env.local
VITE_DEFAULT_BASE_URL=http://192.168.1.10:4000
```

The player offers the configured servers in its menu under **Settings →
Server**, plus **Custom…**, which opens a dialog for any other http(s) server
(`https://` is added when no scheme is typed). Selecting a server saves it and
reloads the player. When `VITE_DEFAULT_BASE_URL` is not a listed server, it is
added as a **Default** entry at the top of the list. Without
`VITE_DEFAULT_BASE_URL` the Development server, then the Production server, is
the default; a build without any server offers **Local**
(`http://localhost:4000`). The list and the dialog are shared by all players
through `@castmill/device` (`DEFAULT_SERVERS`).

Release builds (`yarn workspace @castmill/device build:release`, run by the
player's release build) fail unless `VITE_PRODUCTION_BASE_URL` and its update
URL (and those of `VITE_DEV_BASE_URL` when set) are https URLs and
`VITE_DEFAULT_BASE_URL` is one of the servers, with the same host and port.
The check reads them with the player's own code. Dashboard URLs, including
`VITE_DASHBOARD_URL`, are optional (https when set): leave them out when a server has several dashboards, for
example networks on their own domains, and the player shows only the pincode.

#### Update host

A player updates from the update host of the server it is connected to, so a
player switched to Development also gets Development builds. Installations
publish their builds there:

| File                     | Path                                         |
| ------------------------ | -------------------------------------------- |
| Android player (release) | `/android/app/{version}/manifest.json` + APK |
| Andromote (release)      | `/android/andromote/{version}/...`           |
| webOS player (release)   | `/webos/app/{version}/manifest.json` + IPK   |
| webOS firmware           | `/webos/firmware/{series}/{version}.epk`     |

The Castmill server lists the update host and tells the dashboard, and the
update commands, which version is the newest (see
`agents/systems/PLAYER-UPDATES.md`). There are no `latest` files.

Custom servers have no update host.

This player's own build settings go in `.env.local`, created from the tracked
template (files ending in `.local` are ignored by Git):

```bash
cp .env.example .env.local
```

| Variable (in this package)  | Purpose                                                       |
| --------------------------- | ------------------------------------------------------------- |
| `VITE_FILE_HOST`            | Replaces `localhost` in media URLs before SCAP downloads them |
| `VITE_LOGGING`              | See [WebOS compatibility and logging](#webos-compatibility-and-logging) |
| `VITE_DEBUG_OVERLAY`        | See [Playback debug overlay](#playback-debug-overlay)         |

Use complete origins without a trailing slash. `VITE_FILE_HOST` is useful when
the Castmill backend returns URLs containing `localhost`: on the display,
`localhost` means the display itself, so use the hostname or LAN IP address of
the development computer instead.

The player persists its selected server in
`file://internal/castmill-BASE_URL.txt`. Remove that internal file or clear the
application's data when a test display must return to the default server. This
also requires the display to be registered with Castmill again if all
application data is cleared.

### Display identity, startup, and maintenance

- **Hardware ID:** the player registers with the SHA-256 hex digest of the
  wired MAC address (or Wi-Fi MAC when there is no wired adapter). This is the
  same identifier used by the legacy WebOS wrapper, so a display that moves
  from the legacy adapter to this app keeps its Castmill registration.
- **SCAP boot gate:** `public/lib/scap-loader.js` loads the SCAP libraries in
  order and exposes `window.castmillScapReady`. `src/index.tsx` only imports
  the app chunk (which constructs SCAP objects) after that promise resolves,
  with a 30 s timeout.
- **Startup screen:** until `@castmill/device` shows its own progress, the
  boot placeholder in `index.html` and `PlayerFrame` share one indeterminate
  progress bar (styled in `index.html`, Chrome 38 compatible) whose English
  label names the current step: "Loading system libraries", "Loading player",
  "Loading settings", and "Preparing media cache". The player menu becomes
  available when the device UI mounts.
- **Startup retry:** when SCAP loading or player initialization fails, the
  error is shown and the app reloads after a back-off of one minute per
  consecutive failure, up to nine minutes. The counter resets after a
  successful start.
- **Power saving:** every start disables automatic standby, DPM and 15-minute
  off, which would otherwise turn the display off (for example after four
  hours without remote-control input).
- **Boot logo:** at startup the player sets the display's power-on logo to
  `public/boot-logo.jpg` (Castmill logo on black, 1920×1080 JPEG; LG requires
  a JPEG of at most 1 MB and the panel resolution). SCAP's `changeLogoImage`
  rejects app `file:///` paths, so the image is read with XHR, written to
  `file://internal/castmill-boot-logo.jpg`, and applied from there. Its SHA-256
  is stored in `localStorage` (`castmill-webos-boot-logo`), so the logo is only
  rewritten when the image changes; replace the file to change the logo.
  Failures are logged and retried at the next start without affecting playback.
- **Network watchdog:** every 10 minutes the player checks SCAP's
  `isInternetConnectionAvailable`. After two consecutive failed checks it
  disables the wired and Wi-Fi adapters, waits 10 s, and re-enables them.
  This requires a SCAP version that provides `DeviceInfo.setNetworkInfo`.
- **On/off timers** are managed from the dashboard; the player does not
  schedule its own reboots.
- **Remote control:** the LG Back key (key code 461) closes the device menu,
  like Escape.
- **Startup timeout:** if the player is not mounted within 3 minutes (for
  example because a SCAP call never answers), startup is reported as failed
  and retried with the back-off above. Waiting for registration happens after
  mounting and is not limited.
- **Main-thread watchdog:** replaces the old wrapper's iframe heartbeat. A
  5-second interval measures its own gaps with a monotonic clock; a gap of
  60 seconds or more while the page is visible is reported as a `runtime`
  error and the app reloads. Time spent hidden is ignored.
- **Telemetry:** SCAP storage values are reported in KB and converted to bytes.
  Memory comes from `DeviceInfo.getSystemUsageInfo` (already in bytes). CPU
  usage is the busy share of the cumulative CPU times between two samples; the
  first request takes a second sample after one second. Network type and IP
  address come from SCAP network info. On Wi-Fi the SSID and signal level
  (0–100) come from `DeviceInfo.getWifiList`, which scans, so it only runs
  when telemetry is requested. Fans that only report a status, without RPM,
  are omitted. Each part is optional; unsupported APIs are skipped.
- **OS version:** the reported OS includes the webOS Signage version from
  `custom.js` (`Signage.getwebOSVersion`), for example `LG WebOS 4.1`.
- **Clear cache:** the dashboard's clear-cache command clears Castmill's
  content cache and then SCAP `Configuration.clearCache` (the display's
  browser cache) before reloading. Credentials and settings in
  `file://internal` are kept. A failing SCAP call is logged and the reload
  still happens.
- **Firmware updates:** see [Firmware updates](#firmware-updates).

### Firmware updates

The dashboard's **Update Firmware** command downloads the newest LG firmware
image (EPK) for the display's model from the [update host](#update-host) of the
server the player is connected to:

```text
{update host}/webos/firmware/{series}/{firmwareVersion}.epk
```

LG firmware is per model series. `series` is the SCAP
`DeviceInfo.getPlatformInfo` `modelName` (the device info `hardware`) without
the leading screen size and the design suffix after the dash: `43SM3C-BF` and
`55SM3C-B` are both `SM3C` (not case-sensitive). `firmwareVersion` is the
format SCAP reports (the device info `environmentVersion`). For example,
publish firmware 04.74.90 for SM3C displays as
`webos/firmware/SM3C/04.74.90.epk`. The
Castmill server picks the highest version and the dashboard shows when it is
newer than the installed one. The update fails on a server without an update
host.

The update:

1. requires at least 1 GB of free internal storage (from SCAP
   `getStorageInfo`), otherwise it fails before downloading;
2. asks SCAP `Storage.downloadFirmware` to download the EPK to temporary
   storage;
3. polls `getFirmwareUpgradeStatus` every 5 seconds until it is `ready`,
   failing on `fail`, an unexpected status, or after one hour; and
4. calls `Storage.upgradeFirmware`. The display installs the image and
   reboots.

Failures are returned to the dashboard as a failed command.

### Playback debug overlay

Build with `VITE_DEBUG_OVERLAY=true` to show the playback debug overlay at
startup. It shows the playing playlist and item of each playlist or layout
area with progress bars and countdowns. From the browser console, call
`castmillDebugOverlay(true|false)`. See `agents/packages/player/README.md` for
details.

### WebOS compatibility and logging

Both this IPK player and the legacy WebOS adapter use the runtime in
`src/shared/`. The adapter imports its TypeScript source through
`@castmill/webos-player/shared`; it does not need this player's `dist/`, SCAP
libraries, or an IPK build. Keep that entry point independent of native APIs,
app startup, CSS, and the legacy iframe bridge. Native APIs remain in this
player; bridge APIs remain in the legacy adapter. The shared factory also
accepts an `isNativeUrl` predicate and decoder budget for integrations and tests.

All WebOS models currently have a **two-loaded-video limit**, not a limit of
two DOM elements. `WebosDecoderBudget` gates initial source assignment, releases
paused/detached sources, and queues videos that cannot get a decoder. Blocked
playlist items hold their clock, then skip after 1 s; a playlist whose items
are all blocked waits with an empty area instead. These events are reported as
`playback` / `video-decoder-limit`. Do not increase this limit without testing
the supported hardware.

The shared controller handles missing readiness events, decoder reloads on
replay, coalesced seek/play, cancellation, one seek recovery, 15 s metadata
timeouts with a 30 s retry, and a stall watchdog. A missing native media file
is invalidated and downloaded once again. Blob and remote videos also use the
controller, but are not treated as native cached files.

Build with `VITE_LOGGING=true` for `[WebOS Video]` and `[WebOS Storage]` traces.
They log playback state, decoder handoffs, and download timing without complete
media URLs or authorization headers. `VITE_DEBUG_OVERLAY=true` still controls
the shared playback overlay. The iframe wrapper diagnostics panel is specific
to the legacy adapter and is not installed in the native app.

### Playback orientation

Device **Details** in the dashboard supports clockwise 0/90/180/270-degree
orientation, including offline saves that apply on reconnect. Both native and
legacy WebOS use the shared `applyWebosOrientation` policy. The native player
uses the same **Custom API** as the old WebOS wrapper:
`Custom.Configuration.getNativePortraitMode()` followed, only when necessary,
by `setNativePortraitMode({ nativePortrait })`. Zero maps to `"off"`; other
angles map to `"90"`, `"180"`, and `"270"`. The existing `public/lib/custom.js`
implements these methods: webOS 3.0 uses `commercial.siAppOrientation`, and
webOS 3.2+ uses `option.screenRotation`. Do not substitute the unrelated
`Signage.setPortraitMode` or removed fullscreen-video rotation API.

Calls are bound in `src/native/orientation.ts`, with 10-second deadlines.
Only an absent Custom getter/setter selects CSS; API errors and timeouts reject,
without silently falling back after a possible native change. Native success
disables CSS rotation and dimension swapping: the native viewport supplies the
logical size. The legacy adapter sends the numeric angle through the wrapper's
existing `setRotation` operation instead of importing SCAP.

Native rotation changes the application/display orientation, including shell
UI; unlike CSS it is not limited to the playback subtree. There is no automatic
reboot. Rotation does not recreate video elements or change the two-loaded-source
budget.

See `packages/device/README.md` for persistence, application feedback, and logical
viewport sizing. Validate live rotation and mixed-content/video layouts on actual
older LG hardware before release.

### Application updates

The dashboard's **Update App** command and the device menu's **Update App**
ask SCAP to download an IPK, install it to local storage, and reboot. The
Castmill server picks the newest version on the [update host](#update-host) of
the server the player is connected to (the dashboard shows when it is newer),
and the player sets the display's update server (SCAP
`Configuration.setServerProperty`, FQDN mode) to its URL:

```text
{update host}/webos/app/{version}/castmill-player-{version}.ipk
```

The update fails on a server without an update host.

Release builds take the version from `package.json` and `public/appinfo.json`;
set both to the release version before `yarn package:release`.

### Application metadata

`public/appinfo.json` controls the generated IPK identity and webOS behavior:

| Field                 | Current value        |
| --------------------- | -------------------- |
| `id`                  | `com.lg.app.signage` |
| `version`             | `1.0.0`              |
| `vendor`              | `Castmill AB`        |
| `type`                | `web`                |
| `main`                | `index.html`         |
| `title`               | `Castmill Player`    |
| `inspectable`         | `true`               |
| `crossDomainSecurity` | `disable`            |

Keep the version in `public/appinfo.json` synchronized with the version in
`package.json`. The IPK filename and installed update ordering use the
`appinfo.json` version, while the player reports the `package.json` version in
device information. Increase the version before publishing an update.

`crossDomainSecurity: "disable"` permits the player to contact Castmill and
media origins, and `inspectable: true` permits remote inspection. Both are
development-friendly settings that should be reviewed against the target
fleet's production security requirements.

## Web development

Start the Vite development server on port 3001:

```bash
yarn dev
```

Create or preview a web build with:

```bash
yarn build
yarn serve
```

A desktop browser does not provide SCAP. It can be used for limited web UI
work, but storage, power, timers, telemetry, application updates, and other
native behavior must be tested on a Signage display or compatible emulator.

The Vite build targets Chrome 38 and emits legacy polyfills because older webOS
Signage generations use old Chromium versions. Do not remove this compatibility
configuration without testing every supported display generation.
Debug builds emit source maps as separate `.map` files; release builds have
none. Do not make them inline: an inline map made the app chunk about 12 MB,
which old displays need many seconds to parse at startup. `yarn build` is unminified so device error stacks
remain readable; use the release build below for production.

## Build the web application

Build the application with the repository's normal Node.js version:

```bash
yarn build
```

Vite writes the application to `dist/` and copies `public/appinfo.json`, icons,
the SCAP loader, and the locally installed SCAP libraries into that directory.
Confirm that both SCAP directories are present before packaging:

```bash
test -d dist/lib/scap_1.5
test -d dist/lib/scap_1.7
```

## Package an IPK

After building `dist/`, package it with:

```bash
yarn package
```

The script first checks that the SCAP libraries are in `dist/lib`. It then
runs the current `ares-package` directly, disables a second minification pass,
excludes generated test files, and writes the IPK to `build/`.

For development installs through SCAP application update, `node server.js
[build|latest|tpd|test]` serves the packaged IPK at
`http://<host>:3232/application/com.lg.app.signage.ipk` (set `PORT` to change
the port).

To test IPKs published by CI, download them into a directory and pass that
directory instead. The server serves the IPK with the highest version in its
filename and rescans on every request, so newer downloads are picked up
without restarting:

```bash
mkdir -p ~/castmill-ipks && cd ~/castmill-ipks
curl -O https://update.castmill.net/webos/app/1.44.2/castmill-player-1.44.2.ipk
node /path/to/webos-player/server.js ~/castmill-ipks
```

With the current metadata, the output is:

```text
build/com.lg.app.signage_1.0.0_all.ipk
```

The complete unsigned build flow is:

```bash
yarn build
yarn package
```

## Production (release) build

Build and package the IPK that is deployed to displays with:

```bash
yarn package:release
```

The release check also reads `packages/device/.env` and `.env.local`. A local
development server there (an `http://` `VITE_DEFAULT_BASE_URL`) fails the
check, or would end up in the build: to build locally as CI does, move those
files aside during the build (CI has none), export the installation's URLs,
and restore them afterwards.

This runs `yarn build:release` (`@castmill/device`'s `build:release`, which
needs the installation's servers, see
[Castmill server URLs](#castmill-server-urls), then
`vite build --mode release`) and then `yarn package`. A release build:

- is minified with terser and emits only ES5 syntax, for Chrome 38;
- leaves out the `development` export condition, so Solid's development runtime
  is not bundled;
- has no source maps, which keeps the IPK under 1 MB of compressed app code
  (the maps were about 2.3 MB of it). Debug a display with a `yarn build`
  IPK when you need readable stacks.

The app chunk is about 1.3 MB instead of 2.6 MB, so old displays start faster.
`yarn build` stays an unminified debug build for development. `ares-package`
still runs with `--no-minify`, because its own minifier must not process the
Vite output again. Validate release IPKs on old Signage hardware before
deploying them.

## Configure a target display

Development access differs by webOS Signage model and firmware. Enable the
display's development or debugging access using LG's instructions, place the
computer and display on reachable networks, and note the display's IP address,
SSH port, username, and authentication method.

Add a named target to the LG CLI:

```bash
ares-setup-device \
  --add castmill-display \
  --info "host=<display-ip>" \
  --info "port=9922" \
  --info "username=prisoner"
```

Port `9922` and user `prisoner` are the Signage profile defaults. Change them
only when the target display is configured differently. Add `password` or
`privatekey` settings when required by the display. Do not put reusable
credentials in this repository.

List and inspect configured targets:

```bash
ares-setup-device --listfull
```

If the display uses LG's Secure Developer Mode key server, enable its key
server and retrieve the SSH key:

```bash
ares-novacom --getkey --device castmill-display
```

## Install, launch, and debug

Install the generated IPK:

```bash
ares-install \
  build/com.lg.app.signage_1.0.0_all.ipk \
  --device castmill-display
```

Launch or close the player:

```bash
ares-launch com.lg.app.signage --device castmill-display

ares-launch --close com.lg.app.signage --device castmill-display
```

Because `inspectable` is enabled, obtain a remote Web Inspector URL with:

```bash
ares-inspect com.lg.app.signage --device castmill-display
```

Pass `--open` to ask the CLI to open the inspector URL in a browser.

Useful target checks are:

```bash
ares-install --list --device castmill-display

ares-launch --running --device castmill-display
```

### Without developer mode (inspector only)

Some displays expose only the Web Inspector (port `9998`), without SSH
developer mode (`9922` refused), so `ares-install` can't be used. The
inspector speaks the Chrome DevTools Protocol: `http://<display-ip>:9998/json`
lists the app page and its `webSocketDebuggerUrl`, where `Runtime.evaluate`
runs code in the player, SCAP included. It has no `awaitPromise`: store async
results in a global and read them back. `Page.captureScreenshot` hangs, so
check layouts by measuring the DOM (`getBoundingClientRect`, `scrollHeight`)
instead.

To install an IPK through it:

1. Serve the IPK over HTTP from a computer the display can reach.
2. Point the SCAP server property at it (`fqdnMode: true`, `fqdnAddr` the IPK
   URL) and call `Storage.upgradeApplication({ type: 'ipk', to: 'local',
   recovery: true })`.
3. Restore the previous `fqdnAddr` (read it first; normally the update
   host's `webos/app/latest/castmill-player.ipk`), or the display's own
   updates will look for your computer.
4. Reboot (`Power.executePowerCommand`) and check the running version.

## Runtime behavior

On first launch, the shared device application connects to the configured
Castmill server and guides the user through display registration. The webOS
integration:

- derives a stable machine identifier from the wired or Wi-Fi MAC address;
- stores credentials, selected server, and timer state in SCAP internal
  storage;
- caches downloaded media under `file://internal/castmill-cache/`;
- reports model, webOS version, firmware, Chromium, storage, memory, CPU,
  temperature, fan, and network (including Wi-Fi SSID and signal) telemetry
  when supported by the display;
- restarts the application and reboots or powers off the display through SCAP;
- configures on/off timers using the API available on the display's SCAP
  version;
- downloads and installs player updates from the display's configured update
  server;
- downloads model-specific firmware from the Castmill firmware update service
  (see [Firmware updates](#firmware-updates)); and
- reloads itself when startup hangs or the main thread stalls.

Some telemetry and timer APIs do not exist on every SCAP version. The
integration detects optional timer methods and treats unsupported telemetry as
unavailable rather than requiring every display generation to expose the same
capabilities.

### Storage and startup

Older WebOS engines cannot reliably open IndexedDB/Dexie. The player injects
`MemoryCache` and never opens IndexedDB for its content cache. It can
**cold-start offline** with the last content it downloaded: public native media
survives restarts, and channel/playlist data and widget code are saved too.
Each data/code response is downloaded with authenticated XHR, then its bytes are
written to `file://internal/castmill-cache` with SCAP `writeFile` (temporary
file plus move). SCAP `readFile`/`writeFile` handle at most 10 KB per call and
silently truncate larger writes, so the player uses binary 10 KB chunks
(truncate, then append), checks the temporary file size before moving it, and
reads the file back in chunks of the same size. Blob bytes are read with XHR
(`responseType = 'arraybuffer'`), never `FileReader`: Cordova's webOS plugin
replaces `window.FileReader` with a `readAsText`-only shim. The file map records its type and download time. On startup
the files are read back into blob URLs and restored into `MemoryCache`, so
`ResourceManager.getData` can fall back to them when the server is unreachable.
Responses over 5 MiB, protected media, and widget data that was never fetched
online stay session-only. Unreadable files are dropped on startup; a refresh
replaces the previous file. Clearing the cache removes them all.

`FileStorage` routes unsigned public `/medias/` media and `/widget_assets/`
files on the configured API origin, and unsigned external HTTP(S) media, through SCAP `copyFile` without
authorization headers. Same-origin non-public media, query-bearing or
credential-bearing URLs, code, and data use authenticated XHR into blob URLs
with a 30 s deadline. Blob URLs are released on deletion or close.

Native filenames use a Chrome 38-compatible SHA-256 implementation and a safe
final extension. The source-to-local map is persisted under
`castmill-webos-native-file-map` in localStorage, without tokens or headers.
Initialization is idempotent, recreates an absent cache directory, prunes
missing-file mappings, and removes orphan cache files. Invalid metadata clears
only `file://internal/castmill-cache/`, then recreates it. Existing old
pathname-hashed native files without a map cannot be restored and are removed
as orphans; media is downloaded again after upgrading.

Recognized SCAP no-space errors trigger MemoryCache eviction and bounded
retries. Other download failures are surfaced, and incomplete temporary files
are removed. Clearing the content cache recreates its directory so subsequent
downloads work. Credentials and machine identity are not changed by these
cache operations.

The app uses the shared one-argument `WebosWebSocket` transport to avoid an
unintended subprotocol header on old WebOS. It displays a black boot indicator
and a pre-mounted startup overlay. Initialization failures show the original
error, log the failing stage, and call the device startup-error reporter when
the device has been constructed. Later login/channel startup-error events
restore the same pre-mounted overlay by direct DOM updates rather than relying
on old WebOS applying reactive DOM changes.

## Sign an IPK

The current `yarn package` command creates an **unsigned** IPK. No official
Castmill webOS private key, certificate, or signing automation is included in
this repository.

The current `@webos-tools/cli` packager supports signing with a PEM private key
and certificate. These options are available in version 3.2.5 even though they
are omitted from its abbreviated `ares-package --help` output:

```bash
ares-package \
  --no-minify \
  --outdir build \
  --app-exclude "*.test.js" \
  --sign /absolute/path/to/private-key.pem \
  --certificate /absolute/path/to/certificate.crt \
  dist
```

The private key and certificate options must be supplied together. The
packager signs the application payload with SHA-256 and includes the
certificate in the IPK.

### Generate a local test key and certificate

To exercise packaging locally, create a self-signed test identity outside the
repository:

```bash
mkdir -p "$HOME/.webos-signing"

openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout "$HOME/.webos-signing/castmill-local.pem" \
  -out "$HOME/.webos-signing/castmill-local.crt" \
  -days 3650 \
  -subj "/CN=Castmill Local webOS Test/"
```

Then use those two files with `ares-package --sign` and
`--certificate`. A self-signed package is only for validating the local build
flow; acceptance depends on the target display's firmware and provisioning.
Do not treat it as an official release identity.

For a future production pipeline, obtain a certificate trusted by the target
LG Signage fleet or required LG distribution process. Keep its private key in
restricted secret storage, inject it only into the packaging job, and maintain
an encrypted backup. Never commit private keys or certificates containing
private material.

## Host an IPK for SCAP updates

The update URL configured on the display must remain reachable and return the
complete IPK. Use HTTPS with a certificate trusted by the display.
The published filename can remain stable, such as `player.ipk`, while the
version inside `appinfo.json` increases for each release.

Before triggering a remote update, verify:

- the IPK was built from the intended commit and environment;
- `package.json` and `public/appinfo.json` have the same version;
- the published URL downloads the new IPK without authentication redirects;
- the display trusts the HTTPS certificate;
- the package uses the expected signing identity, when signing is required;
  and
- rollback artifacts remain available for the target display generation.

## Tests and quality checks

Run the TypeScript tests and checks from this package:

```bash
yarn test
yarn test:webos-coverage
yarn lint
yarn typecheck
yarn format:check
```

These tests mock SCAP behavior. Validate native storage, timers, telemetry,
power, installation, and update behavior on representative physical displays
before releasing.

The native suite runs the shared controller's seeded decoder-budget invariants
and reuses the legacy adapter's real-player layout/media simulation. The legacy
suite also discovers `webos-player/src/shared/**/*.test.ts`. Run both suites
when changing shared code:

```bash
yarn workspace @castmill/legacy-adapter-player test:webos-coverage
yarn workspace @castmill/webos-player test:webos-coverage
```

Coverage commands enforce 90% statements, lines, branches, and functions on the
selected shared/new integration files. The legacy command first runs its full
suite and then measures shared coverage in the owning workspace. Coverage uses
V8; the root `test-exclude` resolution is compatible with the monorepo's glob
10 resolution. Import-boundary tests reject dependencies from shared code to
SCAP or application modules and smoke-test the public export without SCAP
globals.

On the oldest supported physical display, verify consecutive video loops, two
video zones, a crowded three-video layout, blocked-item reporting, channel
replacement, native-file deletion/recovery, and restart while offline. Check
actual visible frames and progress, not only `playing` events. After one
online run, an offline restart must resume the last channels, playlists,
widgets, and native media without IndexedDB, and resynchronize on reconnect.

## Troubleshooting

### The CLI uses the wrong platform profile

The unified CLI defaults to the consumer TV profile. Select and verify the
Signage profile:

```bash
ares-config --profile signage
ares-config --profile-details
```

### `ares-package` or another `ares-*` command resolves to an old SDK

Confirm the active command and version, then remove the old SDK's CLI directory
from `PATH`:

```bash
command -v ares-package
ares-package --version
npm list --global @webos-tools/cli
```

The packaging script expects the current globally installed
`@webos-tools/cli` on the active Node.js runtime.

### SCAP constructors or APIs are missing

Confirm the required files exist under `public/lib/scap_1.5` and
`public/lib/scap_1.7`, rebuild, and inspect the same directories in `dist/lib`.
Use Web Inspector console logs to confirm which webOS and SCAP version the
loader selected.

### The CLI cannot connect to a display

Verify development access is still enabled, the configured IP address and SSH
port match the display, and the host can reach that port. Refresh the Secure
Developer Mode key with `ares-novacom --getkey` when that mode is in use.

### The display cannot reach a local Castmill server

Use the development computer's LAN address rather than `localhost`, ensure the
server listens on a non-loopback interface, and allow the port through the host
firewall. Enter that address with **Settings → Server → Custom…** and, when
returned media URLs contain `localhost`, configure `VITE_FILE_HOST`.

### A changed Castmill server URL is not being used

The server is chosen on the display: select it again in
**Settings → Server**, or remove the saved setting or clear the application's
internal data to return to the default server. Vite variables such as
`VITE_FILE_HOST` and `@castmill/device`'s `VITE_DEFAULT_BASE_URL` are embedded
at build time, so rebuild, repackage, and reinstall the IPK after changing
them.

### An update downloads the wrong package

Check the update server configured on the display (SCAP server properties).
The player always uses it unchanged.

### The installed version does not change

Increase `version` in both `public/appinfo.json` and `package.json`, rebuild the
web application, and create a new IPK. Check the installed applications with
`ares-install --list`.

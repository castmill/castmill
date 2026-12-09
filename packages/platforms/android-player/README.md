# Castmill Android Player

The Android player is the Castmill digital signage client for Android devices.
It combines:

- a SolidJS and Vite web application;
- the shared `@castmill/device`, `@castmill/player`, and `@castmill/cache`
  packages;
- Capacitor, which packages the web application in an Android WebView; and
- native Java integrations for application restart, device reboot, launch on
  boot, and watchdog communication.

The application ID is `com.castmill.android.app` and the launcher name is
**Castmill Player**. The current Android project supports Android 5.1 and newer
(`minSdkVersion 22`) and targets Android API 34.

## Project layout

| Path                                                  | Purpose                                                                                      |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `src/`                                                | SolidJS application and Android implementations of the Castmill machine and cache interfaces |
| `src/ts/classes/android-machine.ts`                   | Device identity, settings, telemetry, and native lifecycle actions                           |
| `src/ts/classes/android-storage.ts`                   | Capacitor Filesystem-backed media cache                                                      |
| `src/plugins/castmill/`                               | TypeScript interface for the custom native plugin                                            |
| `android/`                                            | Capacitor-generated Android/Gradle project plus Castmill native Java code                    |
| `android/app/src/main/java/com/castmill/android/app/` | Main activity, boot receiver, watchdog helper, root tools, and native plugin                 |
| `capacitor.config.json`                               | Capacitor application and WebView configuration                                              |
| `vite.config.ts`                                      | Web build configuration; generated assets are written to `dist/`                             |

## Prerequisites

- Dependencies installed from the monorepo root with `yarn install`
- Node.js and Yarn versions compatible with the root workspace
- JDK 17
- Android Studio or the Android command-line tools
- Android SDK Platform 34 and matching build tools
- `adb` on `PATH` for command-line installation and debugging
- A physical Android device with USB or wireless debugging enabled, or an
  Android emulator

Set `ANDROID_HOME` or `ANDROID_SDK_ROOT` if the Android SDK is not discovered
automatically. You can confirm the main tools are available with:

```bash
java -version
adb version
```

## Install dependencies

Install workspace dependencies from the repository root:

```bash
yarn install
```

The commands in the following sections are run from
`packages/platforms/android-player` unless stated otherwise:

```bash
cd packages/platforms/android-player
```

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
| webOS firmware           | `/webos/firmware/{model}/{version}.epk`      |

The Castmill server lists the update host and tells the dashboard, and the
update commands, which version is the newest (see
`agents/systems/PLAYER-UPDATES.md`). There are no `latest` files.

Custom servers have no update host.

Other build settings are Vite environment variables, embedded in the web
bundle at build time. Set them in the shell that runs Vite, or place them in
`src/.env.local`. The `src/` location is significant because it is the Vite
project root. Files ending in `.local` are ignored by Git.

```dotenv
VITE_FILE_HOST=192.168.1.10
```

| Variable         | Purpose                                                                    |
| ---------------- | -------------------------------------------------------------------------- |
| `VITE_FILE_HOST` | Replaces `localhost` in media URLs before the Android cache downloads them |

`VITE_FILE_HOST` is useful when
the Castmill backend returns URLs containing `localhost`: on an Android device,
`localhost` means the device itself, so this value should be the hostname or
LAN IP address of the development computer.

The selected server is persisted with Capacitor Preferences and survives
application restarts and upgrades. To reset all application data during
development, use Android's **Clear storage** action or:

```bash
adb shell pm clear com.castmill.android.app
```

This also removes the device's stored Castmill credentials and requires it to
be registered again.

### Playback debug overlay

Build with `VITE_DEBUG_OVERLAY=true` to show the playback debug overlay at
startup. It shows the playing playlist and item of each playlist or layout
area with progress bars and countdowns. From the browser console, call
`castmillDebugOverlay(true|false)`. See `agents/packages/player/README.md` for
details.

### Capacitor and Android settings

The main package settings are split between these files:

- `capacitor.config.json`: application ID/name, web output directory, splash
  screen, and mixed-content behavior;
- `android/variables.gradle`: minimum, compile, and target Android SDK versions;
- `android/app/build.gradle`: application version, dependencies, build types,
  and signing; and
- `android/app/src/main/AndroidManifest.xml`: permissions, launcher activity,
  file provider, and boot receiver.

The current Capacitor configuration permits cleartext traffic and mixed
content so players can reach local servers. WebView debugging follows
Capacitor's default and is enabled only in debuggable (debug) builds.

`versionName` and `versionCode` are derived from the `version` in this
package's `package.json`: `versionCode = major * 10000 + minor * 100 + patch`
(for example `1.2.3` becomes `10203`). Bump the package version before
publishing a release; Android and the in-app updater require each update to
have a higher `versionCode`. Set `CM_ANDROID_VERSION_CODE` to override the
code for a single build. A prerelease suffix only changes `versionName`:
`2.0.0-alpha` and `2.0.0` both get `20000`, so the final release needs a higher
code (for example through `CM_ANDROID_VERSION_CODE`) to update an alpha.

## Web development

Start the Vite development server:

```bash
yarn start
```

This runs only the web application. Capacitor-only APIs are unavailable or may
have browser fallbacks. To inspect a build locally:

```bash
yarn build
yarn preview
```

## Build an Android APK

Build the web assets, synchronize them and the Capacitor plugins into the
Android project, and create a debug APK:

```bash
yarn android:build
```

This is equivalent to:

```bash
yarn build
npx cap sync
cd android
./gradlew assembleDebug
```

The APK is written to:

```text
android/app/build/outputs/apk/debug/app-debug.apk
```

To work in Android Studio, build and synchronize first, then open the native
project:

```bash
yarn build
npx cap sync android
npx cap open android
```

Run `npx cap sync android` again whenever web assets, Capacitor dependencies, or
native plugin configuration changes.

## Install and run on a device

Confirm that Android can see the target:

```bash
adb devices
```

Build, install, and launch a debug APK:

```bash
yarn android:build
yarn android:install
```

`android:install` replaces an existing debug installation and launches the
main activity. To restart an already installed application without rebuilding:

```bash
yarn android:restart
```

When more than one device is connected, use `adb -s <serial>` with the
underlying install and launch commands, or select the target in Android Studio.

Useful debugging commands are:

```bash
adb logcat -s CastmillPlayer CastmillPlugin WatchdogHelper
adb shell am force-stop com.castmill.android.app
adb shell monkey -p com.castmill.android.app \
  -c android.intent.category.LAUNCHER 1
```

Debug builds can also be inspected from `chrome://inspect` in desktop Chrome.

## Runtime behavior and device requirements

On first launch, the shared device application connects to the configured
Castmill server and guides the user through device registration. Credentials,
the selected server, and other player settings are stored with Capacitor
Preferences. Downloaded media is cached in the app's private storage
(`Directory.Data`), so no storage permission is needed and the cache is removed
with the app. On startup, files that older versions cached in the shared
`Documents` folder are moved into private storage. The player never asks for
storage access for this: without it, the migration waits for a later start.
Each file is copied to a temporary name and then renamed, and the old folder is
removed only after every file has moved. Until then, cached content that has not
moved yet (including files with the older naming scheme) is still played from
`Documents`, so an interrupted migration does not lose content offline.

If the player fails to start (for example because the server cannot be
reached), it reports the error and reloads after 30 seconds. Unexpected exits
are reported to the server on the next start.

The Android integration also:

- starts the player after `BOOT_COMPLETED` and after the app is updated
  (`MY_PACKAGE_REPLACED`);
- keeps the screen on, hides the system bars (immersive mode), and ignores the
  back button;
- reports telemetry: storage, memory, CPU usage and load, temperatures,
  uptime, network type, IP address, Wi-Fi SSID and signal, and battery;
- reports hardware details: CPU, memory, GPU (WebGL renderer), display mode,
  and hardware video decoders;
- clears the WebView HTTP cache when the dashboard requests **Clear cache**;
- on Quit, writes `castmill-user-quit.json` to its external files dir
  (`Android/data/com.castmill.android.app/files/`) and deletes it whenever the
  activity resumes (`LifecycleMarker`); and
- launches the separate watchdog app (`com.castmill.android.watchdog`) when
  it is installed.

The watchdog application is not included in this package. The player still
starts without it but cannot rely on the watchdog to recover a stopped
process. On devices with Andromote, the Andromote agent keeps the player
running and in front instead, honours the quit marker, and disables the old
watchdog apps (see `packages/platforms/andromote/README.md`).

### Privileged actions

On start, the player checks whether it can run privileged commands through
`su` (rooted devices) or a local adb shell. Reboot, shutdown (`reboot -p`), and
app updates are only offered to the dashboard when that check succeeds, so
unprivileged devices do not show actions that cannot work. If `su` is still
waiting for the user to grant root, the player keeps waiting in the background
and reports the extra capabilities to the server once root is granted.

Restart works on every device. Privileged devices restart the app process with
a root command; other devices, or a failed root restart, relaunch the player
through a short-lived helper activity in a separate process.

Android 10 and later restrict starting activities from the background. The
player may then fail to start automatically after boot, or after an update,
unless it is the device's home app, is a device owner, or has the **Display
over other apps** permission. Configure one of these on unattended signage
hardware.

### In-app updates

The dashboard's **Update App** action is offered on privileged devices when a
configured server has an [update host](#update-host). The dashboard shows when
a newer version is available, and the command carries the newest version's
manifest URL (`{update host}/android/app/{version}/manifest.json`), chosen by
the Castmill server. The player only installs manifests on the update host of
the server it is connected to. A manifest looks like this:

```json
{
  "versionCode": 10203,
  "url": "castmill-player-1.2.3.apk",
  "sha256": "<sha256 of the APK in hex>"
}
```

`url` may be relative to the manifest and must use HTTP or HTTPS. When the
manifest's `versionCode` is higher than the installed one, the player downloads
the APK (at most 100 MiB) to its private cache, verifies the SHA-256 checksum,
and rejects APKs for another package or whose own `versionCode` differs from
the manifest's. With `su`, root copies the verified APK to
`/data/local/tmp` (readable by the system installer) and runs `pm install -r`;
with a local adb shell, it runs `adb install -r`. The APK must be signed with
the same key as the installed app. The player restarts automatically after the
update. Android stops the player during the installation, so the next start
removes the downloaded and staged APKs.

The player can also be updated by any other app or tool that can install
packages (`adb install -r`, an MDM, or a store), as long as the APK has the
same signature and a higher `versionCode`.

## Build a release

Release builds need the installation's servers (see
[Castmill server URLs](#castmill-server-urls)) and its version:
`CM_ANDROID_VERSION_NAME=1.2.3` sets versionName 1.2.3 and versionCode 10203
(override the code with `CM_ANDROID_VERSION_CODE`); without it the version in
`package.json` is used.

Create a release APK with:

```bash
yarn android:build:prod
```

Install and launch it with:

```bash
yarn android:install:prod
```

The expected APK path is:

```text
android/app/build/outputs/apk/release/app-release.apk
```

There is currently no official Castmill release keystore or automated Android
publishing pipeline in this repository. If release signing variables are not
provided, Gradle signs the release build with the Android debug key so it can
be installed for testing. A debug-signed release must not be distributed as an
official production build.

Andromote must be signed with the same key as this player. See
[Android release signing](../../../agents/infrastructure/ANDROID-SIGNING.md)
for the full production signing procedure for both apps.

### Generate a local signing key

To exercise the release-signing flow locally, generate a private test keystore
outside the repository:

```bash
keytool -genkeypair -v \
  -keystore "$HOME/.android/castmill-local-release.jks" \
  -alias castmill-local \
  -keyalg RSA \
  -keysize 2048 \
  -validity 10000
```

Do not use this local test key for an official release.

### Sign a release with Gradle

`android/app/build.gradle` reads these environment variables:

| Variable                       | Purpose                                     |
| ------------------------------ | ------------------------------------------- |
| `CM_ANDROID_KEYSTORE`          | Absolute path to the JKS or PKCS12 keystore |
| `CM_ANDROID_KEYSTORE_PASSWORD` | Keystore password                           |
| `CM_ANDROID_KEY_ALIAS`         | Alias of the signing key                    |
| `CM_ANDROID_KEY_PASSWORD`      | Password for the signing key                |

Set all four variables before building:

```bash
export CM_ANDROID_KEYSTORE="$HOME/.android/castmill-local-release.jks"
export CM_ANDROID_KEYSTORE_PASSWORD="<keystore-password>"
export CM_ANDROID_KEY_ALIAS="castmill-local"
export CM_ANDROID_KEY_PASSWORD="<key-password>"

yarn android:build:prod
```

Never commit a keystore or its passwords. For a future official release
pipeline, keep the keystore in restricted secret storage, inject the passwords
through CI secrets, limit access, and maintain an encrypted backup. Losing the
production signing key prevents publishing updates signed with the same
identity.

Verify the resulting APK and inspect its certificate with the Android SDK
`apksigner` tool:

```bash
apksigner verify --verbose --print-certs \
  android/app/build/outputs/apk/release/app-release.apk
```

### Build an Android App Bundle

An official store release will normally use an Android App Bundle. There is no
package script for it yet, but Gradle can build one after the web application
has been synchronized:

```bash
yarn build
npx cap sync android
cd android
./gradlew bundleRelease
```

With the four signing variables set, the bundle is signed by the configured
key and written to:

```text
android/app/build/outputs/bundle/release/app-release.aab
```

## Tests and quality checks

Run the TypeScript tests and checks from this package:

```bash
yarn test
yarn lint
yarn format:check
```

`yarn test:coverage` enforces 90% coverage.

Run the native Java unit tests after synchronizing Capacitor. Robolectric 4.8
needs JDK 17; newer JDKs fail with "Unsupported class file major version":

```bash
yarn build
npx cap sync android
cd android
JAVA_HOME=/path/to/jdk-17 ./gradlew test
```

## Troubleshooting

### Android SDK location is missing

Set `ANDROID_HOME` or `ANDROID_SDK_ROOT`, or open the `android/` directory in
Android Studio and let it configure the local SDK path.

### `adb` reports no devices

Enable developer options and USB debugging, accept the authorization dialog on
the device, and run `adb devices` again. For a physical device, also verify the
USB mode and vendor driver where applicable.

### The device cannot reach a local Castmill server

Use the development computer's LAN address rather than `localhost`, ensure the
server listens on a non-loopback interface, and allow the port through the host
firewall. Enter that address with **Settings → Server → Custom…** and, when
returned media URLs contain `localhost`, configure `VITE_FILE_HOST`.

### A changed URL is not being used

The server is chosen on the device: select it again in **Settings → Server**.
Vite variables such as `VITE_FILE_HOST` and `@castmill/device`'s
`VITE_DEFAULT_BASE_URL` are embedded at build time, so rebuild and reinstall
the APK after changing them.

### Release and debug APKs cannot replace each other

Android only permits an update when the installed application and replacement
APK use compatible signing certificates. Uninstall the existing development
application, which clears its data, or sign both builds with the same key.

### Native changes are not present

Run `npx cap sync android`, rebuild the APK, and reinstall it. For Java-only
changes, a Gradle rebuild is still required even if the web bundle is
unchanged.

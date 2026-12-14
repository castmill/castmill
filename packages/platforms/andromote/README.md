# Castmill Andromote (Android agent)

Andromote provides unattended remote management for **rooted** Castmill Android
players: live screen view (H.264 or JPEG), touch/keyboard/navigation input,
clipboard sync and a file manager. The protocol, endpoints and lifecycle are
specified in [`agents/systems/ANDROMOTE.md`](../../../agents/systems/ANDROMOTE.md),
and this package implements that contract.

It supports API 19 (Android 4.4) through API 30+. It is written in Java 8 with
no Kotlin and no AndroidX. The only runtime dependency is OkHttp 3.12.13, the
last version that supports API 19.

## Android version compatibility

One APK supports Android 4.4.4 (API 19), 5.1.1 (API 22) and 11 (API 30), and
rooted Android 14 (API 34) and later (validated on an emulator). Read
[`agents/packages/andromote/ANDROID-COMPATIBILITY.md`](../../../agents/packages/andromote/ANDROID-COMPATIBILITY.md)
before changing dependencies, hidden-API calls, launch scripts or video
encoding, and run its release checklist on a 5.1 and an Android 11 device.

## Architecture

```
┌──────────────── com.castmill.andromote (app uid) ────────────────┐
│ BootReceiver ──► AndromoteService (foreground, START_STICKY)     │
│                   • RootShell: su (verified uid=0) or adb shell   │
│                   • writes files/agent/launch.sh, starts agent    │
│                   • watchdog 30 s (status.json < 45 s old)        │
│                   • AlarmManager every 5 min restarts the service │
│ SessionStateReceiver ──► OverlayBadge "Remote session active"     │
│ MainActivity (status only)                                        │
└───────────────────────────────────────────────────────────────────┘
                 │ su / adb shell: sh launch.sh &
                 ▼
┌──── app_process … com.castmill.andromote.agent.Main (uid 0/2000) ─┐
│ StatusServer (agent.lock = single instance, status on abstract   │
│   socket "castmill_andromote" + status.json every 10 s)           │
│ Enroll ► long poll ► RelaySession (OkHttp WebSocket)              │
│   ScreenStreamer: SurfaceControl virtual display ► MediaCodec AVC │
│                   (or ImageReader ► JPEG fallback)                │
│   InputController: InputManager.injectInputEvent                  │
│   ClipboardCompat: IClipboard via uid-2000 helper process         │
│   FileService: fs_* + FILE_DATA transfers                         │
│ AppBridge: am broadcast SESSION_STATE, restarts the app service   │
│ PlayerKeeper: keeps the Castmill player running and in front,     │
│   disables the old watchdog apps (WatchdogRetirer)                │
└───────────────────────────────────────────────────────────────────┘
```

The agent runs outside the app process. Killing or force-stopping the app does
not stop it, because the launch script moves itself to the root cgroups. On
Android 11+ the script also joins init's mount namespace (`nsenter -t 1 -m`)
so the agent sees all of `/data/data` despite app data isolation. The
agent also restarts the app service if the app process is gone. The agent
never force-stops itself or the app.

## Device identity

The hardware ID is `Settings.Secure.ANDROID_ID`, the same value as Capacitor
`Device.getId()` in the Castmill player.

On API 26+, ANDROID_ID is per signing key. The agent therefore also reads the
player's SSAID (`com.castmill.android.app`) from
`/data/system/users/0/settings_ssaid.xml`. When that value differs, the agent
uses it and reports `id_source: "ssaid_player"`; otherwise it reports
`"android_id"`.

Sign release builds with the **same key as the player** so the two values
match even without root access to that file.

## Provisioning

Base URL resolution, first match wins:

1. `/data/local/tmp/castmill-andromote.json`, e.g.
   `{"base_url": "https://api.example.com"}`, pushed with
   `adb push castmill-andromote.json /data/local/tmp/`. The agent copies it into
   its state (`config.json`) and then deletes the file. It ignores the file
   unless it is a regular file owned by root or shell that only its owner can
   write (for example mode 644). Shared storage (`/sdcard`) is not used, because any app with
   storage permission could redirect the agent to another server.
2. A previously provisioned `config.json` in the state directory.
3. The player's `BASE_URL` in
   `/data/data/com.castmill.android.app/shared_prefs/CapacitorStorage.xml`.
4. `--base-url` passed to the agent.
5. The build default, the installation's server, set with the Gradle property
   `andromoteDefaultBaseUrl` (`-PandromoteDefaultBaseUrl=https://…`). Castmill
   has no default: release builds fail without it.

Release builds accept only `https://`. Blank or malformed values are skipped,
but an `http://` URL from the provisioning file or the player's `BASE_URL`
stops resolution instead of falling back to a later source (for example the
build default), and the agent reports
`http server url not allowed in release builds`. Debug builds also accept
`http://`, for local development servers.

Enrollment is zero-touch when the player is registered. The agent reads the
player credentials from `CapacitorStorage.xml` (`credentials`) or from the
legacy `com.optimalbits` `CASTMILL_preferences.xml` (`CREDENTIALS`) and sends
them with the hardware ID and a persistent random `enrollment_secret`. The
credentials are only sent when the player's server (`BASE_URL`, or `url` in
the legacy wrapper's `assets/config.json`) has the same host and port as the
agent's server; otherwise the agent enrolls by hardware ID without them.

Otherwise the device stays `pending` or `unknown_device` until it is approved
in the dashboard. It retries every 30 s or 60 s respectively. Network errors
back off exponentially up to 60 s.

### Install on a device

```bash
adb install -r app-release.apk
# Start once so the app leaves the "stopped" state; after that BOOT_COMPLETED works.
adb shell am start -n com.castmill.andromote/.MainActivity
```

The service detects root, grants itself the `deviceidle` whitelist and
`SYSTEM_ALERT_WINDOW` (API 23+), and launches the agent.

Magisk/SuperSU must allow `com.castmill.andromote`. Set the superuser prompt to
auto-grant, or grant it once by hand.

### Player keep-alive

The agent replaces the old watchdog apps: it starts the Castmill player when it
is not running and brings it to the front after 60 s in the background,
preferring the Capacitor player (`com.castmill.android.app`) over the legacy
wrapper (`com.optimalbits`). After an in-app or dashboard Quit it leaves the
player alone until the user starts it again or the device reboots. After 10
healthy minutes it disables (does not uninstall) `com.optimalbits.watchdog`
and `com.castmill.android(.app).watchdog`, and re-enables them if the
keep-alive stops working or Andromote is uninstalled. Check
`player_keepalive` in `status.json`. Details: `agents/systems/ANDROMOTE.md`
("Player keep-alive").

### State files

| Path (su mode)                                              | Contents                                 | Mode |
| ----------------------------------------------------------- | ---------------------------------------- | ---- |
| `/data/data/com.castmill.andromote/files/agent/status.json` | status (no secrets), readable by the app | 0644 |
| `…/enrollment_secret`                                       | random enrollment secret                 | 0600 |
| `…/token.json`                                              | device id + agent token                  | 0600 |
| `…/config.json`                                             | provisioned base URL                     | 0600 |
| `…/agent.log`, `…/agent.out`                                | logs, truncated at 1 MiB                 | 0600 |
| `…/keepalive.json`                                          | player keep-alive "armed" flag + boot id | 0600 |
| `…/watchdogs.json`                                          | old watchdogs disabled by Andromote      | 0600 |
| `…/update/` (`update.json`, `new.apk`, `rollback.apk`, `guard.sh`, `guard.state`, `guard.log`, `launch-rollback.sh`) | remote self-update progress, download, backup and guard | 0700/0600 |

In `adb` shell mode (uid 2000) the state directory is
`/data/local/tmp/castmill-andromote`.

## Build

Requirements: JDK 17 and the Android SDK (`ANDROID_HOME`). The Gradle wrapper
is 8.2.1 and AGP is 8.2.1, the same as the Android player.

```bash
yarn workspace @castmill/andromote build          # assembleDebug
yarn workspace @castmill/andromote test           # testDebugUnitTest (JVM)
yarn workspace @castmill/andromote lint           # lintDebug (abortOnError)
yarn workspace @castmill/andromote build:release -PandromoteDefaultBaseUrl=https://…  # assembleRelease
```

`CM_ANDROID_VERSION_NAME=1.2.3` sets versionName and `AGENT_VERSION` 1.2.3 and
versionCode 10203 (override the code with `CM_ANDROID_VERSION_CODE`); without
it the build is 1.0.1 (code 2).

### Release signing

Release signing uses the same environment variables as
`packages/platforms/android-player`, so both apps share a key and an
ANDROID_ID on API 26+:

| Variable                       | Meaning              |
| ------------------------------ | -------------------- |
| `CM_ANDROID_KEYSTORE`          | path to the keystore |
| `CM_ANDROID_KEYSTORE_PASSWORD` | keystore password    |
| `CM_ANDROID_KEY_ALIAS`         | key alias            |
| `CM_ANDROID_KEY_PASSWORD`      | key password         |

If these variables are missing, the release build is signed with the debug key.
Never deploy that build to production players. See
[Android release signing](../../../agents/infrastructure/ANDROID-SIGNING.md)
for obtaining the key, building, verifying and installing both apps.

## Emulator / adb testing

Use a `google_apis` image where `adb root` works, for example `Pixel_C_API_30`:

```bash
$ANDROID_HOME/emulator/emulator -avd Pixel_C_API_30 -no-window -no-audio -no-snapshot &
yarn workspace @castmill/andromote build && yarn workspace @castmill/andromote install:debug

# Offline self-test: display info, ~4.5 s H.264 with a mid-capture key frame request and
# bitrate change (capture.h264), one JPEG (frame.jpg), tap + key injection, clipboard
# round trip, fs_list /sdcard. Results in selftest-out/. Run it with no remote session
# active: a live capture holds the encoder and the H.264 stage then reports 0 frames.
bash scripts/selftest-adb.sh selftest-out

# End-to-end against the bundled mock server (enroll 202 → active, poll → session,
# scripted viewer exercising input, clipboard, files and codec switches; it acks frames).
# run-agent-adb.sh stops a running agent (including the production one) — relaunch the
# production agent afterwards (see "Agent not updated" below).
node scripts/mock-server.cjs --port 4100 --out mock-out &
bash scripts/run-agent-adb.sh --base-url http://10.0.2.2:4100

# Against a local Castmill backend
bash scripts/run-agent-adb.sh --base-url http://10.0.2.2:4000
bash scripts/run-agent-adb.sh --foreground --base-url http://10.0.2.2:4000  # logs in terminal
```

The emulator's `su` only allows uid 0 and 2000, so the app itself reports
**"Root access not available"** (`no_root`). This is expected. Test the agent
with the adb scripts instead. To exercise the app's launch path, copy the
generated `launch.sh` into the app files dir and run it from `adb root`. The
service then reports `agent_running` from `status.json`.

To test the overlay badge:

```bash
adb shell am broadcast --user 0 -a com.castmill.andromote.SESSION_STATE \
  -n com.castmill.andromote/.SessionStateReceiver --ez active true
```

## Troubleshooting

- **Agent never starts after install.** The app is in the "stopped" state and
  does not receive `BOOT_COMPLETED` until it is launched once. Start
  `MainActivity` or run `am start-foreground-service -n com.castmill.andromote/.AndromoteService`.
- **"Root access not available".** The su manager denied the request, or no su
  binary was found in `/system/xbin`, `/system/bin`, `/sbin`, `/su/bin`, `/debug_ramdisk`, ….
  The fallback is loopback adb (`adb connect localhost`), which needs
  `service.adb.tcp.port`. Loopback adb fails while another adb connection
  (such as your network `adb connect <ip>:5555`) is up: the device-side
  transport stays `offline` and the host session keeps dropping. Run
  `adb disconnect` and wait for the watchdog to launch the agent (up to
  5 minutes if root detection already failed). Once the agent is running, the service stops its adb server
  (`adb kill-server`), and the host can connect again without affecting the
  agent. If the app's adb server still holds the slot, run
  `ANDROID_ADB_SERVER_PORT=5038 adb kill-server` on the device (for example
  from a terminal app opened over an Andromote session).
- **Enrollment stays `pending` or `unknown_device`.** Approve the device in the
  dashboard, or register the player first so zero-touch enrollment works.
- **TLS errors on API 19–21.** Check the device clock. The agent enables
  TLS 1.2 explicitly and bundles ISRG Root X1/X2 (Let's Encrypt). Other private
  CAs must already be in the system store.
- **Black or no video.** The agent creates the virtual display as secure, so
  FLAG_SECURE windows are captured. If that fails, it retries with a
  non-secure display, and secure windows then show black. If the H.264
  encoder fails before producing any frame, or fails 3 times within 60 s, the
  agent switches to JPEG and sends `EVENT error capture_fallback`. A failure
  within 3 s of a runtime parameter change (`MediaCodec.setParameters`) marks
  runtime changes as unsafe for the agent process: bitrate changes and key
  frames are then applied by restarting the encoder, rate-limited
  (`EncoderHealth`). This is needed for the Intel `OMX.Intel.hw_ve.h264`
  encoder on 5.1.1, which aborts the next encode after a bitrate change
  (`MFX_ERR_ABORTED` in logcat).
- **Agent not updated after installing a new APK.** The agent checks its APK
  between sessions (never during one). When the file changed, it resolves the
  new path with `pm path` and relaunches itself through `launch.sh`
  ("app updated, restarting agent" in `agent.log`); after three consecutive
  "not installed" results it exits. Agents older than 1.0.1 lack this and keep
  running from the deleted APK; relaunch them once (from a host adb shell the
  job must keep the shell open, for example
  `adb shell "nohup sh <state-dir>/launch.sh </dev/null >/dev/null 2>&1 & sleep 5"`,
  after fixing `CLASSPATH` in `launch.sh` to the current `pm path`).
- **Remote update failed or rolled back.** The dashboard shows the reason
  (also in the audit log). Look in `<state>/update/`: `update.json` (progress),
  `guard.log` (`pm install` output, rollback) and `agent.log` ("update …").
  "preflight: …" means the new version did not start or could not reach the
  server on this device, and nothing was installed. "update is signed with
  another key" (checked before the preflight) or "signed with another key"
  (from `pm`) means the installed app is not release-signed (install by hand).
  "pm install timed out" means the installer hung and was killed. "preparing
  the update took too long" means download, checks and preflight did not
  finish within 20 min (slow connection) and nothing was installed. "cannot
  persist the update state" means the state dir is not writable. When the
  rollback could not reinstall the old APK (Android 7+ user builds refuse
  downgrades), the agent runs from `update/rollback.apk` until the next reboot;
  release a fixed, higher version. Every version must keep supporting
  `--preflight` (see `agents/systems/ANDROMOTE.md`, "Self-update").
- **Clipboard errors.** `IClipboard` checks the calling package against the
  calling uid (uid 0 fails with `Unknown package root` on 5.1), and API 29+
  blocks background access. Root agents therefore use a helper process that
  drops to uid 2000 and calls as `com.android.shell` (`ClipboardHelper`) on
  every API level. `--selftest` reports the root cause in `clipboard_error`.
- **Logs:**
  - `adb logcat -s AndromoteAgent AndromoteService`
  - `adb shell su -c cat /data/data/com.castmill.andromote/files/agent/agent.log`

Tokens, credentials, clipboard contents and file data are never logged.

## Attribution

The hidden-API screen capture and input injection techniques are adapted from
[scrcpy](https://github.com/Genymobile/scrcpy) (Apache-2.0). See [NOTICE](NOTICE).

# Andromote – Android 4.4 / 5.1 / 11 / 14 Compatibility

Andromote (`packages/platforms/andromote`) must keep working unattended on rooted
players running **Android 4.4.4 (API 19)**, **5.1.1 (API 22)** and **11 (API 30)**
from a single APK. Android 14 (API 34) and later are supported through the
fallbacks described below (validated on an emulator only). This document lists what each version needs, why the code
looks the way it does, and what to check before shipping a change.

See also: `agents/systems/ANDROMOTE.md` (architecture, protocol, lifecycle) and
`packages/platforms/andromote/README.md` (build, provisioning, troubleshooting).

## Validated hardware

| Android | Device | Root | Notes |
| --- | --- | --- | --- |
| 5.1.1 (API 22, x86) | Intel `cht_cr_rvp` | loopback adb only (AOSP `su` allows uid 0/2000) | single-client adbd, Intel MFX H.264 encoder quirk, minimal toolbox |
| 11 (API 30) | Android 11 player | `su` usable by apps | app data isolation (mount namespaces), adbd TCP port 5566 |
| 4.4.4 (API 19) | – | – | **Not yet validated on hardware**; covered by build settings and code paths only |
| 14 (API 34) | Emulator `sdk_gphone64_arm64` (UE1A, userdebug) | `adb root` | self-test on both capture paths and mock E2E only; **not yet validated on hardware** |

## Golden rules

1. **One APK for all versions.** `minSdkVersion 19`, `targetSdkVersion 30`,
   no native libraries (players are both x86 and ARM). Gate newer APIs with
   `Build.VERSION.SDK_INT` checks; never raise `minSdk`.
2. **Lint `NewApi` is a hard error** (`abortOnError true`). Do not silence it
   with `@SuppressLint("NewApi")` or `@TargetApi` without an SDK check.
3. **Hidden APIs are reflected, never linked.** Look methods up at runtime and
   handle every signature that exists between API 19 and 34 (table below).
4. **Never block forever.** Every process wait, adb/`su` call and helper call
   has a deadline (`ProcessRunner`). On 5.1, children that spawn daemons (the
   adb server) never close their pipes, so `waitFor()` hangs.
5. **Never `force-stop` Andromote or the player**, and never `am start -S`
   on self; the agent is designed to outlive the app process.
6. **Test on both a 5.1 and an Android 11 device** before release (checklist
   below). Emulators do not reproduce the root, adb or encoder quirks.

## Build and dependencies

| Constraint | Why |
| --- | --- |
| `minSdkVersion 19` | Android 4.4.4 players. |
| `targetSdkVersion 30` | Sideloaded, never on Play. 31+ needs explicit `exported`/PendingIntent mutability/foreground-service types and stricter background starts. Re-validate everything if it changes. |
| Java 8 source, no core-library desugaring | Lambdas and try-with-resources are fine (desugared by D8). **Do not use** `java.util.stream`, `Optional`, `java.time`, `String.join`, `Map.getOrDefault`/`computeIfAbsent`, `List.of` or other API 24+/26+ library APIs: they fail with `NoSuchMethodError`/`NoClassDefFoundError` on 4.4/5.1, often only inside the agent, where lint is the only guard. |
| OkHttp **3.12.x** (pinned) | Last line supporting API < 21; 3.13+/4.x require API 21+ (4.x also pulls in Kotlin). Do not upgrade. |
| No new AndroidX/Kotlin dependencies without checking their `minSdk` | Many current artifacts require API 21+. |
| Release signing = the player's key | See "Device identity". |

## App process (service, receivers, overlay)

| Area | API 19 / 22 | API 30 | Where |
| --- | --- | --- | --- |
| Starting the service | `startService` | `startForegroundService` + notification channel (26+) | `AndromoteService`, `BootReceiver`, `AppBridge.startServiceCommand` |
| Boot | `BOOT_COMPLETED`, `QUICKBOOT_POWERON` (incl. HTC) | same | manifest. On every version the app must be launched once after install to leave the "stopped" state. |
| PendingIntents | no flags | `FLAG_IMMUTABLE` (23+) | `AndromoteService` |
| Overlay badge | `TYPE_SYSTEM_ALERT`, permission granted at install | `TYPE_APPLICATION_OVERLAY` (26+); `canDrawOverlays` check and `appops set … SYSTEM_ALERT_WINDOW allow` via root (23+) | `OverlayBadge`, `AppBridge` |
| Doze | n/a | `dumpsys deviceidle whitelist +com.castmill.andromote` (23+) | `AppBridge`, `AgentLauncher` |
| `INTERNET` permission | also needed by the on-device adb client/server (inet gid) | same | manifest |

## Root and process lifecycle

- **Root strategy** (same as the player, `RootShell`): find an `su` binary,
  pipe the command to it and verify `uid=0`; otherwise use loopback
  `adb shell` (`adb connect localhost:5555`).
  - **5.1 Intel**: AOSP `su` refuses app uids, so only loopback adb works.
    adbd accepts **one TCP client**: while a host has `adb connect <ip>:5555`
    open, the app gets `no_root` and the host session keeps dropping. adbd
    holds 5037, so the on-device adb server uses 5038. Once the agent runs,
    the service runs `adb kill-server` to free the slot.
  - **Android 11**: `su` works for apps. adbd's TCP port can differ (5566 on
    the validated device); the adb fallback still hardcodes `5555`
    (known gap: read `service.adb.tcp.port` if a device needs it).
- **Escaping the app**: `launch.sh` moves itself into the root cgroups
  (`/acct/tasks`, `/sys/fs/cgroup/cgroup.procs`, `/dev/cpuset/tasks`,
  `/dev/stune/tasks`, `/dev/cpuctl/tasks`, whichever are writable). Otherwise
  a 5.1 force-stop kills the whole app cgroup, agent included.
- **Android 11 mount namespaces**: `su` started from the app inherits the
  app's mount namespace, where `/data/data` only shows Andromote. `launch.sh`
  re-execs itself with `nsenter -t 1 -m` when `nsenter` exists and a trial
  `nsenter -t 1 -m true` succeeds. Without it the agent cannot read the
  player's prefs or browse other apps' files. Keep the guard so 4.4/5.1 (no
  `nsenter`) are unaffected. Check with `readlink /proc/1/ns/mnt
  /proc/<agent pid>/ns/mnt` (must be equal).
- **The APK path is not stable**: 5.1 alternates `/data/app/com.castmill.andromote-1`
  and `-2`; Android 11 uses randomized directories. The old file is deleted on
  update. Never cache the path: the agent resolves it with `pm path` and
  restarts itself after an update (`ApkWatcher`, `Main.restartIfUpdated`).
- **Device-side shell scripts** (`launch.sh`, commands run by `scripts/*.sh`)
  must use only POSIX `sh` and basic toolbox commands. 5.1 has **no** `sed`,
  `tail`, `head`, `tr`, `timeout`, `setsid`, `which` or `busybox`, and
  `id -u` fails: detect root with `id | grep 'uid=0('`. Android 11 has toybox,
  but do not rely on it.
- **Stopped state**: a force-stopped package (Settings, `am force-stop`,
  `am start -S`) gets no `BOOT_COMPLETED` until something starts it
  explicitly, and the state survives reboots. The player keep-alive starts the
  player with a plain `am start` (never `-S`), which also clears that state.
  Validated on 5.1: force-stop + quit flag + reboot, player started ~2.5 min
  after boot by the agent.
- **Host adb jobs die with the shell** on 5.1 (even with `nohup`/`trap '' HUP`).
  Keep the shell open (`… & sleep 5`) when launching the agent from a host.

## Agent (app_process) hidden APIs

The agent runs as `app_process` with root (or shell) and calls framework
internals by reflection.

| Feature | Differences to handle | Where |
| --- | --- | --- |
| Screen capture | `ScreenMirror` tries `SurfaceControl.createDisplay(String, boolean)`, `open`/`closeTransaction`, `setDisplaySurface`/`Projection`/`LayerStack` first (API 19–34; secure display first, then non-secure). When `createDisplay` is missing (Android 14 QPR3+/15) it falls back to the hidden static `DisplayManager.createVirtualDisplay(String, int, int, int displayIdToMirror, Surface)`, which mirrors display 0 scaled to the surface. Self-test and logs report the method (`surfacecontrol` / `displaymanager`); force the fallback with `app_process -Dcastmill.mirror=displaymanager`. | `ScreenMirror`, `SurfaceControlCompat` |
| Display info | `IDisplayManager.getDisplayInfo(int)` via `ServiceManager` | `Displays` |
| Input | `InputManagerGlobal.getInstance()` (API 34+, where `InputManager.getInstance()` needs a context) else `InputManager.getInstance()`, then `injectInputEvent(InputEvent, int)`; `InputEvent.setDisplayId` only on API 29+ | `InputCompat` |
| Keys | `KEYCODE_WAKEUP` from API 20 (19: POWER if the screen is off); shade via `service call statusbar 1` (< 26) or `cmd statusbar expand-notifications` (26+) | `InputController` |
| Screen state | `PowerManager.isInteractive` (20+) vs `isScreenOn` (19) | `SystemServices` |
| Top task (keep-alive) | `ActivityTaskManager.getService()` (29+), `ActivityManager.getService()` (26–28), `ActivityManagerNative.getDefault()` (≤ 25); `getTasks(int)` / `getTasks(int, int)` / `getTasks(int, int, IThumbnailReceiver)` (19). The overload with the fewest parameters is chosen and filled by type; `topActivity.getPackageName()` of task 0. After 3 failures: `dumpsys activity activities` (`mResumedActivity` / `ResumedActivity` / `topResumedActivity`). | `ForegroundApp` |
| Clipboard | `IClipboard` signatures change per level (package, attribution tag, user id), so methods are chosen by parameter count. The service rejects uid 0 ("Unknown package root" on 5.1) and API 29+ blocks background reads, so a helper process drops to uid 2000 and calls as `com.android.shell` **on every level**. | `ClipboardCompat`, `ClipboardHelper` |

## Video encoding

- MediaCodec with surface input (API 18+). Output buffers come from
  `getOutputBuffers()` before API 21 and `getOutputBuffer(i)` from 21.
- `max-fps-to-encoder` is set only on API 29+. `KEY_REPEAT_PREVIOUS_FRAME_AFTER`
  is ignored by some encoders (Intel on 5.1 emits nothing for a static
  screen), so "no frames" while idle is not an error.
- Smaller sizes are tried when `configure` fails (`candidateSizes`).
- **Intel `OMX.Intel.hw_ve.h264` (5.1)** aborts the next encode after a
  runtime `setParameters` (bitrate or sync-frame request); logcat shows
  `MFX_ERR_ABORTED`. `EncoderHealth` detects a failure within 3 s of a
  parameter change and from then on applies bitrate changes and key frames by
  restarting the encoder (rate-limited). Route every new runtime parameter
  change through the same `paramsUnsafe` check.
- Always keep the **JPEG fallback** (ImageReader). The dashboard also uses it
  over plain HTTP, where WebCodecs is unavailable.
- Keep the frame ack window and drop frames under congestion; old SoCs cannot
  encode their way out of a backlog.

## Networking

- **TLS**: API 19 ships with TLS 1.1/1.2 disabled. `Tls` enables them on every
  socket and trusts the system store **plus** the bundled ISRG Root X1/X2
  (Let's Encrypt is not trusted before Android 7.1.1). Check the device clock
  when TLS fails.
- All network traffic is made by the agent (app_process), where the app's
  targetSdk 28+ cleartext block does not apply. The agent itself accepts
  `http://` server URLs only in debug builds (`BuildConfig.DEBUG`), so LAN dev
  servers need a debug APK; release builds require `https://`. If networking
  ever moves into the app process, add a network security config for
  cleartext dev hosts.
- The agent may start before Wi-Fi is up; polls and the relay reconnect with
  backoff (up to 60 s), so allow 1–2 minutes after boot.

## Device identity

- The hardware ID must equal the player's `Device.getId()`
  (`Settings.Secure.ANDROID_ID`).
- **4.4/5.1**: ANDROID_ID is device-global, so the values match automatically.
- **8+ (Android 11)**: ANDROID_ID is per signing key. Sign Andromote with the
  **player's release key**. As a fallback the agent reads the player's SSAID
  from `/data/system/users/0/settings_ssaid.xml` and reports
  `id_source: "ssaid_player"`. The file is plain XML on 11 and binary ABX on
  Android 12+; `AbxXml` converts ABX to text XML before `PrefsXml` parses it.
  An entry exists only after the player has read `ANDROID_ID` once.

## Release checklist

Run on **one 5.1 device and one Android 11 device** (and 4.4.4 when one is
available):

1. `cd packages/platforms/andromote/android && ./gradlew testDebugUnitTest assembleDebug lintDebug`
2. Install over the previous version (`adb install -r`) and confirm the agent
   restarts itself ("app updated, restarting agent" in `agent.log`).
3. `bash scripts/selftest-adb.sh <out>` with **no remote session open**: H.264
   frames, a JPEG frame, input, clipboard round trip, `fs_list`.
4. Mock E2E: `node scripts/mock-server.cjs --port 4100 --out <out>` and
   `bash scripts/run-agent-adb.sh --base-url http://<host-ip>:4100`
   (this stops the production agent; relaunch it afterwards).
5. Real dashboard session: whole-system control (home, settings, other apps),
   files and clipboard in both directions, quality changes, a slow network.
6. Reboot with nobody at the device and **no host adb connection** (5.1): the
   agent must come online by itself with the same `hardware_id` as the player.
7. Remote self-update on stage (release-signed builds, server with
   `/andromote/ping`): update from the previous release with **Update** in the
   Remote management panel (state ends `succeeded`, the player keeps running),
   and check `--preflight` directly:
   `CLASSPATH=<new apk> app_process /system/bin com.castmill.andromote.agent.Main --preflight --state-dir <state>`
   must print `CM_PREFLIGHT {"ok":true,…}` and exit 0. Promote only after this
   passes on 4.4/5.1 and 11.

## Known gaps

- Self-update rollback on Android 7+ user builds cannot reinstall the older
  APK (`pm install -d` is refused for non-debuggable apps, and
  `pm uninstall -k` keeps the newer version code). The agent then runs from
  its backup until a reboot. Verified on rk3568 11 userdebug, where `-d`
  works; not yet verified on a user build.

- Android 4.4.4 is not yet validated on hardware.
- The loopback adb fallback assumes `localhost:5555`.
- Android 12+ is validated only on an Android 14 emulator (capture via both
  paths, input, clipboard, files, ABX SSAID, mock E2E). Not yet checked on
  hardware: stricter background starts, secure-display (DRM/FLAG_SECURE)
  content, which the `DisplayManager` fallback cannot capture, and vendor
  root setups. `targetSdk` stays 30.

# Android Legacy Player Troubleshooting

Findings and techniques from debugging the legacy Android wrapper
(`com.optimalbits`, Crosswalk WebView, Android 5.1.1, Intel Cherry Trail board
`cht_cr_rvp`) running the legacy adapter
(`packages/platforms/legacy-adapter-player`). The wrapper APK is deployed at
customer sites and **cannot be changed**; fixes must go in the adapter, the
shared packages, or device configuration. Wrapper source (read-only reference):
`android-app/xwalk/`.

See also [LEGACY-PLAYER-COMPATIBILITY.md](./LEGACY-PLAYER-COMPATIBILITY.md).

## Toolbox

```bash
adb connect <device-ip>:5555
A="adb -s <device-ip>:5555"

$A shell ps | grep optimalbits              # main + :hyper watchdog processes
$A shell dumpsys package com.optimalbits | grep stopped
$A shell dumpsys meminfo com.optimalbits    # PSS breakdown (EGL mtrack = GPU)
$A shell top -n 1 -t | grep com.optimalbits # per-thread CPU
$A logcat -d -v time > /tmp/lc.txt          # buffer only covers ~20-30 min
$A shell "kill -3 <pid>"                    # Java stacks -> /data/anr/traces.txt
```

Device quirks:

- Eng build: `adb root` works; `su` is `rwsr-x--- root shell`, so the **app**
  cannot use it.
- No `head`, `tail`, `cut`, `toybox`; pull output to the host and filter there.
- `service.adb.tcp.port` is not persistent; a reboot may lose Wi-Fi adb.
- Timezone is `GMT+01:00`, which Android/POSIX reads as **UTC−1** (local time
  shows ~2 h behind Stockholm). Compare epochs, not wall-clock strings.

### Remote-debugging the adapter (CDP)

The wrapper enables Crosswalk remote debugging:

```bash
$A forward tcp:9333 localabstract:com.optimalbits_devtools_remote
curl -s localhost:9333/json   # one page: file:///android_asset/www/main.html
```

Connect to `webSocketDebuggerUrl` (Node's global `WebSocket` works), send
`Runtime.enable`, and pick the execution context whose origin is the server
(the adapter iframe; the `file://` context is the wrapper page). Crosswalk's
old Chrome does **not** support `awaitPromise`: store async results on
`window` and read them in a second `Runtime.evaluate`.

Useful stores inside the adapter context:

- IndexedDB `castmill-device`, store `items`: `@castmill/cache` metadata
  (`url`, `type`, `storedAt`, `timestamp`, `cachedUrl`).
- IndexedDB `castmill-android-files`, store `files`: adapter file map
  (`url`, `size`). Data/code entries are data URLs with a
  `castmill-revision=<Date.now()>` MIME parameter, which shows when they were
  written.

Opening a misspelled IndexedDB name creates an empty database; delete it
afterwards. Remove the forward (`adb forward --remove tcp:9333`) when done.

Device credentials live in
`/data/data/com.optimalbits/shared_prefs/CASTMILL_preferences.xml`
(`CREDENTIALS`). They can be used to replay device API requests from a host to
compare server and cached data. Never print or log the token.

## Finding 1: the wrapper force-stops itself and never comes back

Symptom: the player dies after some hours and does not autostart after a
reboot. `dumpsys package` shows `stopped=true` (persisted in
`/data/system/users/0/package-restrictions.xml`). Android sends no
`BOOT_COMPLETED`/`CONNECTIVITY_CHANGE` to stopped apps, so the unit stays dead
until someone launches the app manually. There is no crash, ANR or tombstone.

Mechanism (reproduced):

1. Every wrapper restart path (`RecoveryTools.restart` →
   `RootTools.restartApp`) runs `am start -S -W -n
   com.optimalbits/.CastmillPlayer`.
2. `su` is unavailable to the app, so `AdbRoot` runs the device's own `adb`
   client over loopback (`adb shell`, `adb connect localhost`).
3. `-S` force-stops the whole package, including the `adb` client that issued
   the command. adbd tears down the shell session and `am` dies before it
   starts the activity. Result: `stopped=true`, nothing relaunches.
4. `softRestart` (AlarmManager, safe) is only used when the command result is
   `null`; adb errors go to stderr and return `""`, which counts as success.

Restart triggers in the wrapper:

- `CastmillPlayer.tick` (every 30 s): no Java heartbeat since the last tick.
  The heartbeat is sent every 5 s by the **wrapper page**
  (`assets/www/js/mod/hypervisor.js`), so this needs the shared renderer main
  thread to be blocked for roughly 25–30 s.
- `HypervisionService.tick` (`:hyper`, every 5 s): main process missing or
  last seen > 120 s (> 600 s → reboot).
- `onLowMemory`, uncaught Java exceptions.

The adapter's iframe `'alive'` postMessage (every 20 s) only makes the wrapper
reload the iframe after 2 minutes without it; it never force-stops the app.

**A connected adb client masks the bug.** The on-device loopback adb shows
`offline` while another adb client is or was connected, so restarts silently
do nothing during debugging. Customer units without adb hit the force-stop.

Watchdog hang: `RootUtils.exec` calls `process.waitFor()` without a timeout.
The adb client calls `setsid`, and Android 5.1's `ProcessManager` reaps with
`waitpid(0)` (same process group only), so the zombie is never reaped and the
calling thread blocks forever. When this happens in `:hyper`, its restart and
reboot logic stops running.

Possible mitigations without changing the APK (unverified): reduce long
renderer stalls and memory pressure in the adapter/player; make the `adb`
binary unexecutable for the app so `execCmd` returns `null` and the wrapper
falls back to `softRestart` (requires a system remount per device).

## Finding 2: constant CPU waste from a zombie adb child

On `cht_cr_rvp` the wrapper runs `RootTools.clearDumps()` (`adb shell rm
/data/core/*`) about 2 s after startup (`Hooks.onCreate`). Because of the
reaping problem above, the `adb` child stays a zombie, the calling thread waits
forever, and the Java `ProcessManager` thread spins in `waitpid`, using about
11–19% of total CPU for the lifetime of the process (more than the renderer
thread). Lowering its priority (`renice 19`) did not measurably reduce
playback stalls. It is a constant cost, not a leak, and can only be fixed in
the wrapper.

## Finding 3: playback stalls

The adapter logs `[legacy performance +Nms] ...` (see
`src/components/player-frame.tsx`): `animation frame gap`, `event loop gap`,
and `overlay held=... eventLoopStalled=...`. On this board, a 3-minute sample
showed about 30 frame gaps over 0.5 s (worst ~2.9 s) and ~15 event-loop
stalls, clustered at `template instance changed` (1–1.6 s freezes when
templates switch). Renderer transition stats in the debug overlay
(`runs / cut / forced`, `packages/player/src/renderer.ts`) reflect the same
jank: `forced` counts transitions that overran by more than 1 s or were ended
early. They are a weak signal for Finding 1, which needs a ~25 s stall.

Memory: PSS ~700 MB (about 300+ MB `EGL mtrack`), flat over short samples.
To check for deterioration, sample `dumpsys meminfo` and the stall counts
every 15 minutes over several hours.

## Finding 4: stale playlist after reboot (clock reset)

Symptom: after editing a playlist, the device keeps playing the old version,
even after a refresh or `playlist_updated`.

Cause:

- The board has no working RTC (`/sys/class/rtc/rtc0` reads 2015) and network
  time sync does not correct it (toggling `auto_time` or setting
  `ntp_server` did not help). After a reboot the clock is 2014-12-31.
- `ResourceManager.getData` computed age as `Date.now() - storedAt`. Entries
  downloaded under the correct 2026 clock got a negative age, which was always
  below the freshness limit, so playlists and channels were served from cache
  indefinitely.

Fix: `getData` treats a negative age as stale
(`packages/cache/src/resource-manager.ts`, with a regression test in
`packages/cache/tests/resource-manager.spec.ts`).

With a 2014 clock, HTTPS images (e.g. `broker.images.castmill.io`) can also
fail to load ("Image could not be loaded"), most likely because TLS
certificates are not yet valid. Setting the clock fixed this.

Setting the clock manually (root adb; toolbox `date -s` uses the device's
local zone, which is UTC−1 here):

```bash
$A shell "date -s $(TZ=Etc/GMT+1 date +%Y%m%d.%H%M%S)"
```

Verify by comparing `Date.now()` in the adapter context with the host's epoch.
The clock resets again on the next reboot.

## Checklist for a misbehaving unit

1. `stopped=true`? → Finding 1. Relaunch with
   `am start -n com.optimalbits/.CastmillPlayer`.
2. Device clock correct? (`date`, RTC) → Finding 4.
3. Cached data current? Compare `castmill-device` `storedAt` and the file map
   revisions with the server response.
4. Zombie `adb` child of the main or `:hyper` process? → Findings 1–2.
5. Stalls and memory: `[legacy performance]` logs, `dumpsys meminfo`,
   per-thread `top`.
6. Remember that an attached adb client changes wrapper restart behaviour.

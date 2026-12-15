# Castmill OS platform

[Castmill OS](https://github.com/castmill/castmill-os) is an immutable Linux
distribution for Castmill players (Intel mini PCs, Raspberry Pi 5). It is a
Castmill platform like `packages/platforms/*`, but it does not bundle the
device app: its kiosk shell loads the backend-hosted web player (`GET /`,
`packages/castmill/assets/js/device.js`) and gives it native OS access through
a bridge.

## How the device app detects it

The Castmill OS kiosk shell (Electron) exposes `window.castmillOS` to the main
frame of the backend origin:

```ts
interface CastmillOSBridge {
  readonly version: number; // 1
  call(method: string, ...args: unknown[]): Promise<unknown>;
}
```

`device.js` calls `getCastmillOSBridge()` and, when it finds a bridge, uses
`CastmillOSMachine` (`packages/device/src/integrations/castmill-os.ts`)
instead of `BrowserMachine`. Everything else (registration with pincode,
`devices:<id>` channel, commands, telemetry, cache, schedules) is the normal
device flow.

## Machine methods

| Method | Answered by (on the device) |
|---|---|
| `getSetting` / `setSetting`, `storeCredentials` / `getCredentials` / `removeCredentials` | kiosk shell, files on the data partition |
| `getMachineGUID` | castmill-agent: random ID kept until a factory reset, plus the output name |
| `getDeviceInfo` | castmill-agent + kiosk shell (`appType: "Castmill OS"`, OS version, hardware, Electron/Chromium versions) |
| `getHardwareInfo` (merged into `getDeviceInfo`) | castmill-agent + kiosk shell: `cpu`, `memory`, `gpu`, `graphicsAcceleration` (`hardware`/`software`), `videoDecoding` (formats decoded in hardware), `display` (output and mode). Missing on Castmill OS 0.1, so `CastmillOSMachine` ignores errors and keeps only known, well-typed fields |
| `getTelemetry` | castmill-agent, already in `TelemetryData` shape |
| `getDisplays`, `setDisplays`, `identifyDisplays` | castmill-agent: the PC's outputs and video walls (see below). Missing before Castmill OS 0.5, so `CastmillOSMachine.getDisplays` returns undefined on errors |
| `getTimezone`, `reboot` | castmill-agent |
| `restart`, `clearCache` | kiosk shell |

Not implemented on purpose: `shutdown`, `update` (the shell is part of the OS
image), `updateFirmware` (until the backend manages OS versions) and
`setOrientation` (the device uses CSS rotation). Capabilities follow from this.

## OS updates

Castmill decides which Castmill OS version each device runs
(castmill-os ADR-0010, `Castmill.OsUpdates`):

- `Castmill.OsUpdates.Importer` imports releases hourly from the GitHub
  releases of `castmill/castmill-os` (`manifest.json` per release: bundle URL,
  SHA-256 and size per RAUC compatible). Configure with
  `config :castmill, Castmill.OsUpdates, github_repo: ..., import_interval: ...`.
- Organization policy (`organizations.os_update`): `manual` (default),
  `latest` (pre-releases only if enabled) or `version`. Device override
  (`devices.os_update`): `follow` or `version`, optionally `now`.
- On join (and when the target changes) the device channel pushes
  `os_update` with `{version, url, sha256, size, security, activate,
  override}` or `{version: nil}`. The device app passes it to
  `CastmillOSMachine.setOsUpdate`.
- The device app reports `getOsUpdateStatus` with `os_update:report` after
  login and whenever it changes; it is stored in `devices.os_status` and
  pushed to open dashboards. The first report tells the backend the
  device's hardware family (`compatible`), so the target follows it.
- Dashboard: "Castmill OS" tab on the device page
  (`device-os-update.tsx`); endpoints `GET/PUT
  /dashboard/organizations/:id/os-updates` and `PUT
  /dashboard/devices/:id/os-update` (devices: show / update).

## Video walls

A Castmill OS PC runs one Castmill device per connected output. A video wall
makes one device fill a grid of the PC's outputs (castmill-os ADR-0013,
`Castmill.OsDisplays`):

Walls built from several independent players are a separate, proposed
feature: see [VIDEO-WALLS.md](VIDEO-WALLS.md).

- **The PC of a device** is the machine ID in the hardware ID it registered
  with (`<32 hex>-<output>`), never what it reports later.
- The device app reports `getDisplays` with `displays:report` after login and
  whenever it changes (`devices.displays_report`): outputs, the walls that
  run, the layout revision, errors, and whether a layout is on trial. It also
  calls `getDisplays` when it starts, registered or not: on the device that
  confirms a layout on trial.
- The layout (`os_display_layouts`, one row per organization and PC) is the
  PC's walls and a revision that grows with every change (above the last
  one, above what the PC reports and above the revision it last undid). The
  channel pushes it whole as `displays` (`{host, revision, walls}`). The PC
  ignores a revision that isn't newer and undoes a layout whose players
  don't start within 90 seconds; its report then names that revision
  (`undone`), which is stored and shown, and the layout isn't sent again
  until it is changed. The device app answers a refused layout with
  `displays:error` (`{revision, error}`), shown the same way. `identify`
  (`{outputs: {name => number}}`) shows numbers on the screens.
- **One organization per PC.** Hardware IDs are client-supplied at
  registration, so Castmill can't tell which organization really has a
  screen. When devices of two organizations are registered on one PC, its
  walls can't be changed or identified and nothing is sent to it; the
  Screens tab only shows what the PC reports (`shared: true`).
- Dashboard: "Screens" tab on the device page (`device-displays.tsx`);
  endpoints `GET/PUT /dashboard/devices/:id/displays` and `POST
  /dashboard/devices/:id/displays/identify` (devices: show / update).
- A wall is edited from the device that shows it: its output is the wall's
  first (top left) one. `PUT` takes that one wall (`{wall}` or `{wall:
  null}`); the server merges it into the organization's walls under a lock,
  so two open tabs can't overwrite each other's walls.

## Things to know when changing the device app

- Each output (screen) of a Castmill OS device is a separate Castmill device
  with its own credentials and machine GUID.
- The bridge only answers the top-level page of the origin the device loaded,
  so device code that calls the machine from an iframe won't work there.
- Keep `CastmillOSMachine` backwards compatible: devices in the field run the
  bridge version of their OS image, while the device app updates with the
  backend. New methods must be optional and feature-detected.
- `POST /devices/:id/info` drops keys and values it doesn't know
  (`sanitize_device_info` in `DeviceController`) and stores the rest, so a
  newer device app can report fields an older server ignores. A new field
  is only stored once the server lists it.

## Registration, pincodes and recovery (all players)

These rules apply to every player (Castmill OS, browser, bundled webOS,
Android and Electron builds, the legacy adapter). Code:
`Castmill.Devices` (`create_device_registration/2`, `register_device/4`,
`recover_device/2`, `open_recovery_window/3`), `CastmillWeb.RegisterChannel`,
`DeviceController.start_registration/2`, `DeviceRecoveryController`.

**`POST /registrations`** `{hardware_id, timezone, location?,
registration_id?, registration_secret?}`:

1. Rate limit: 120 requests per client address and minute
   (`Castmill.RateLimiter`, address from `Utils.RemoteIp.client_ip/1`).
   Behind a load balancer this needs `TRUSTED_PROXIES`: without it every
   player shares the proxy's bucket (and `last_ip`), and a node logs one
   warning when requests arrive with `X-Forwarded-For`. Over it: 429
   `rate_limited`, `retry-after: 60`. There is no per-hardware-id limit: it
   would let anyone lock out a chosen screen.
2. Claim handoff (below): with the id and secret of a registration claimed
   in the last 10 minutes, 200 with the device's credentials.
3. Recovery (below): 200 with a new token, or 403 `recovery_blocked`.
4. Otherwise a pending registration, under a row lock on the hardware id.
   A registration is **in use** while all of: `expires_at > now`, younger
   than 24 hours (`inserted_at`, the issue time, which nothing resets), and
   kept alive in the last 150 s (`updated_at`; a listening player refreshes
   it every 60 s, so a node that died without releasing its sockets frees
   the hardware id within 150 s):
   - **R1**, none or not in use: a new one with a new id, a 32-byte secret
     (only its SHA-256 is stored) and a pincode. 201 `{hardware_id,
     pincode, registration_id, registration_secret}`.
   - **R2**, in use, and the request has its id and secret: a new pincode,
     the same id, secret and issue time, `expires_at` an hour away. 201,
     same shape. Players that renew (PR #742) use it.
   - **R3**, in use, without its secret: 409 `registration_in_use` with
     `retry_after` (at most 120 s). No pincode, nothing changes.
   Older players ignore the extra 201 fields and retry any other status
   with back-off, so a 409 only delays them.

**Liveness.** A new registration is reserved for 120 s
(`DevicesRegistrations.grace_seconds/0`). A player listening on its channel
keeps it an hour ahead, every 60 s. When the socket closes, the registration
drops to 120 s (`release_device_registration/1`): a reloaded, rebooted or
reinstalled player gets a new pincode about two minutes later, and a rejoin
in time keeps it. A player that lost the 201 waits the same.

**Pincodes**: 10 symbols of `123456789A-Z`, drawn uniformly from
`:crypto.strong_rand_bytes/1` (rejection sampling); an insert that collides
is retried.

**Topics** (`DeviceSocket`, `RegisterChannel`; joins are not logged):

- `registration:<registration_id>`, joined with `{secret}`. The first join
  binds the registration (`secret_bound_at`). The 24-hour maximum age always
  applies here (`registration:expired`), whatever `renews` says: every
  player that has a secret fetches a new pincode. The claim's
  `device:registered` (`{device: {id, name, token, organizationName,
  networkName}}`) goes here.
- `register:<hardware_id>`, joined with `{pincode, renews}`, for players from
  before secrets. Refused once the registration is bound. The maximum age
  applies only with `renews: true` (older players would show a dead code).
  The claim is broadcast here only for unbound registrations, and
  `handle_out` pushes it only to sockets that joined with the claimed
  pincode, so a socket that joined with an older pincode of the hardware id
  gets nothing.
- Both broadcasts happen after the claim's transaction commits.

**Claim handoff.** A player can miss the claim's broadcast (its socket was
reconnecting, or it was between the leave and the rejoin of a renewal). A
claim keeps a row in `devices_registration_claims` (registration id,
hardware id, pincode, secret hash, whether it was bound, device) for 10
minutes (`DevicesRegistrationClaim.handoff_seconds/0`; the sweep deletes
older ones). Within that time, once, its requester gets the credentials
(`reissue_claimed_registration/1`): by joining `registration:<id>` with the
secret, by joining `register:<hardware_id>` with the claimed pincode if the
registration was never bound, or by `POST /registrations` with the id and
secret. The claim stores the device token hash at claim time. The first
authenticated device join and any successful recovery retire its claims.
Reissue also checks that the original token hash is still current, so an old
handoff cannot rotate credentials after the device has joined or recovered.
The device gets a new token (the claim's stops working and sockets joined with
that exact token generation close, as after a recovery), pushed as
`device:registered` after the join or returned as the 200 recovery response.
The owner's claim is the authorization; the secret or pincode proves the
requester. Event `registration_resent`. A new R1 for the hardware id (the
device was removed) deletes its claims.

The device app (`device.ts`) keeps `{hardwareId, id, secret}` in
`localStorage` (`castmill.registration`) until it is registered, presents it
on every `POST /registrations`, and joins `registration:<id>`; without an id
in the 201 (older servers) it joins `register:<hardware_id>`.

**Remaining limit (until device keys).** Anyone who knows the hardware id of
a screen that is not registered yet can hold its registration: POST first,
listen on the topic, and re-POST when it ages out. The real screen gets 409
and shows no pincode. It is a denial of service, not a takeover (the token
only goes to the holder's own registration), bounded to 24 hours per
registration on `registration:<id>`; the holder must race the real player
for the next one. A holder that listens on `register:<hardware_id>` without
`renews` has no maximum age; R1 after 24 hours applies to its row too, so it
must also race. Device keys end this.

**Recovery.** A player that lost its credentials POSTs its hardware id. Some
hardware ids are guessable (webOS: `sha256(MAC)`), so the owner's window is
the only access control; there is no same-IP recovery.

- `devices.autorecover_until` is nil (closed) unless an organization admin
  or device manager (devices `:recover`; not `manager`) opens it with `PUT
  /dashboard/devices/:id/recovery {minutes}`, 1 to 1440. `DELETE` closes it.
  No other API sets it; `PATCH .../devices/:id` with it answers 422.
- The 24-hour cap also holds when a window is read: `recovery_window_open?/2`
  refuses a window that ends more than 24 hours (+60 s) ahead, and the sweep
  closes it (`recovery_window_capped`). A row written by an older release
  during a rolling deploy (its default was 9999-12-31) is never a window.
- A recovery needs an open window, retires registration claims, gives the
  device a new token, records `recovery_issued_at`, notifies admins and device
  managers on each issuance (`device_recovered`, emailed to admins), and broadcasts
  `credentials_revoked` with the replaced token hash on a private
  `device_credentials:<id>` PubSub topic. The device channel subscribes to
  that topic before verifying its token (without duplicating its normal
  `devices:<id>` subscription) and closes only sockets
  verified with that exact hash, regardless of clock skew or broadcast order;
  their rejoin with the old token fails. The window stays open (within its end)
  until the player joins `devices:<id>` with the new token, so a player that
  lost the 200 or reloaded before storing it asks again. That join
  (`complete_recovery/1`) closes the window only if its verified token hash is
  still the current recovery generation (single use), records
  `recovery_completed` and does not send a second notification.
- Opening, closing, completion and the sweep broadcast `autorecover_until`
  on `device_updates:<id>`; the Maintenance tab also follows the clock.
- Device events record `recovery_window_opened`, `recovery_window_closed`,
  `recovery_window_expired` and `recovery_window_capped`
  (`Castmill.Workers.RecoveryWindowSweep`, every 5 minutes), `recovery_used`,
  `recovery_completed` and `recovery_blocked` (at most one per device and
  hour). Device events are pruned to 100 and can be deleted by users; the
  `Logger.info` lines (`recovery window opened device=... user=...`) are the
  durable record.
- Deploy: **do not roll pairing handlers across this protocol change**.
  Pause registration and claim traffic, drain in-flight claims, and stop all
  old backend nodes (including registration sockets) before starting any new
  ones. Resume traffic only on the new pool. Old nodes neither tag broadcasts
  with `__pincode` nor store handoff claims; never accept untagged legacy
  broadcasts. The Compose deploy builds first, then stops the old backend.
  Migration `20261215100000` closes every existing window (none was
  opened by an admin or device manager), in batches of 5000 rows;
  `20261215100010` builds the sweep's index concurrently; `20261215100300`
  adds the claim token-generation check (existing claims fail closed).

**Device channel.** `DevicesChannel` acts only on `verified_device_id` (the
device whose token joined); the `device_id` and `hardware_id` a player sends
when it connects are ignored. `DeviceSocket` keeps only the client address
(trusted proxies honoured, IPv6 as text).

**Logs.** No hardware id, pincode, secret or token: `filter_parameters`
covers `pincode` and `hardware_id`, and the legacy adapter logs no setting
values or player data.

## Planned backend work

OS updates managed from Castmill: a release registry (version, compatible
hardware, bundle URL, security flag), a desired OS version per device or group
with channels and staged rollouts, and update status reported over the device
channel. See the Castmill OS
[integration document](https://github.com/castmill/castmill-os/blob/main/docs/castmill-integration.md#os-updates).

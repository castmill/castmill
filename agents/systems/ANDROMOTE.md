# Andromote – Unattended Android Remote Management

Andromote replaces TeamViewer for rooted Castmill Android players. Operators
open a device's **Device Details → Maintenance → Andromote** panel in the
dashboard to view the full Android screen, control it, transfer files and
exchange clipboard text. Once Andromote is installed and provisioned, it runs
without anyone at the device and keeps working after reboots.

| Part | Location |
| --- | --- |
| Android app + privileged agent | `packages/platforms/andromote/` |
| Backend context, relay, bridge | `packages/castmill/lib/castmill/andromote/`, `lib/castmill/andromote.ex` |
| Backend web layer | `packages/castmill/lib/castmill_web/controllers/andromote/`, `lib/castmill_web/channels/andromote_relay_socket.ex`, routes in `router.ex`, socket in `endpoint.ex` |
| Dashboard device drawer | Remote tab `andromote-panel.tsx`, Maintenance shortcut `andromote-shortcut.tsx`, shared state `andromote-controller.ts` (in `packages/castmill/lib/castmill/addons/devices/components/`) |
| Dashboard remote view | `packages/dashboard/src/pages/andromote-page/` (route `/org/:orgId/devices/:deviceId/andromote`) |

Supported Android versions: 4.4.4 (API 19), 5.1.1 (API 22) and 11 (API 30), all
rooted. Android 14 (API 34) and later work through a `DisplayManager` capture
fallback, `InputManagerGlobal` and an ABX SSAID parser (emulator-validated).

Per-version requirements (Android 4.4 / 5.1 / 11 / 14) and the release checklist are in
[`agents/packages/andromote/ANDROID-COMPATIBILITY.md`](../packages/andromote/ANDROID-COMPATIBILITY.md).

## Architecture

```
Browser tab ──WSS (binary)──▶ web node A ◀──TCP bridge (HMAC)──▶ web node B ◀──WSS (binary)── Andromote agent
     │                              │                                │                       (outbound only, NAT ok)
     └─ REST /dashboard/... ───────▶│◀──── Postgres LISTEN/NOTIFY ──▶│◀── REST /andromote/poll (long poll)
```

- **Android app** (`com.castmill.andromote`) is a normal app. It starts on
  boot, runs a foreground service, gets root and keeps the privileged agent
  alive. It also computes the device ID and shows the on-device "Remote session
  active" overlay.
- **Agent** (`com.castmill.andromote.agent.Main`) runs with
  `app_process` as root (via `su`) or as the adb shell user (loopback `adb shell`
  fallback). It uses hidden framework APIs, as scrcpy does, for screen capture
  (`SurfaceControl` virtual display + MediaCodec H.264, or ImageReader JPEG),
  input injection (`InputManager.injectInputEvent`), clipboard (`IClipboard`)
  and the file system. Nothing needs to be approved on the device:
  MediaProjection and AccessibilityService are **not** used. The agent owns all
  networking: enrollment, polling and the relay WebSocket.
- **Backend** stores installations, sessions and audit events in PostgreSQL.
  Signals that must reach every web node (a new session request, session end,
  revocation) are sent with `pg_notify('andromote', …)`, and each node relays
  them to its local `Castmill.PubSub`. Web nodes do not need BEAM clustering.
- **Relay**: one `Castmill.Andromote.Relay` process per session runs on the
  session's *home node*, the node where the first peer connected, recorded in
  `andromote_sessions.relay_node`. A peer that connects to a different node is
  piped to the home node over the internal TCP bridge
  (`Castmill.Andromote.Bridge`). Single-node installs never use the bridge.

## Device identity

Andromote must report exactly the `hardware_id` that the Castmill player
registered with:

- **Capacitor player** (`com.castmill.android.app`) uses `Device.getId()`, i.e.
  `Settings.Secure.ANDROID_ID`, unchanged
  (`node_modules/@capacitor/device/android/.../Device.java`,
  `packages/platforms/android-player/src/ts/classes/android-machine.ts`).
- On API ≤ 25, `ANDROID_ID` is device-wide, so Andromote reads the same value.
- On API ≥ 26, `ANDROID_ID` is scoped per signing key. Andromote must be signed
  with the **same key** as the player; its Gradle signing setup reads the same
  `CM_ANDROID_KEYSTORE`, `CM_ANDROID_KEYSTORE_PASSWORD`, `CM_ANDROID_KEY_ALIAS` and `CM_ANDROID_KEY_PASSWORD` environment variables (without them the release build falls back to the debug key). As a fallback (for example
  CI-built debug APKs with different keys), the agent reads the player's value
  as root from `/data/system/users/0/settings_ssaid.xml` (the `<setting>` whose
  `package="com.castmill.android.app"`) and uses it. It also reports
  `id_source: "ssaid_player"` so the mismatch is visible. See
  [Android release signing](../infrastructure/ANDROID-SIGNING.md).
- The legacy wrapper (`com.optimalbits`) also uses `ANDROID_ID`, adding
  `_<mac>` on Minix X68-i. Andromote follows `Device.getId()` and does not add
  that suffix.

## Enrollment and authentication

Device-side endpoints live under `/andromote` and accept and return JSON.
Andromote tokens are random 32-byte URL-safe strings. Only their SHA-256 hash is
stored (`andromote_installations.token_hash`). Tokens and secrets are never
logged.

`POST /andromote/enroll`

```jsonc
// request
{
  "hardware_id": "a1b2…",            // required
  "enrollment_secret": "…",          // required, random, generated once and persisted by the agent
  "device_id": "uuid",               // optional: from the player's stored credentials (read as root)
  "device_token": "…",               // optional: from the player's stored credentials
  "app_version": "1.0.0", "android_version": "11", "sdk_int": 30,
  "model": "…", "root_mode": "su" | "adb" | "shell"
}
// 200 – active (zero-touch: device_id+device_token verified and device.hardware_id == hardware_id,
//        or an operator approved a pending installation whose enrollment_secret matches)
{ "status": "active", "device_id": "uuid", "token": "…" }   // a new token is issued on every successful enroll
// 202 – waiting for operator approval in the dashboard
{ "status": "pending", "device_id": "uuid" }
// 404 – no Castmill device with this hardware_id yet (player not registered)
{ "status": "unknown_device" }
// 403 – installation revoked
{ "status": "revoked" }
```

Player credentials are read as root from:

- `/data/data/com.castmill.android.app/shared_prefs/CapacitorStorage.xml`, key
  `credentials`, JSON `{"device":{"id","name","token"}}`, and key `BASE_URL`
  (the server URL);
- legacy `/data/data/com.optimalbits/shared_prefs/CASTMILL_preferences.xml`, key
  `CREDENTIALS`.

The server URL is resolved in this order: provisioning file
`/data/local/tmp/castmill-andromote.json` (`{"base_url": "https://…"}`, deleted
once read; only trusted when it is a regular file owned by root or shell and
writable only by its owner, never from shared storage), then the player's `BASE_URL`, then
`--base-url`, then the build-time default. Release builds accept only
`https://` URLs; debug builds also accept `http://`. Blank or malformed values
are skipped, but an explicit `http://` URL from the provisioning file or the
player's `BASE_URL` stops resolution in release builds (`lastError`
`http server url not allowed in release builds`) instead of falling back to
another server.

Player credentials are only sent with enrollment when the player's server
(Capacitor `BASE_URL`, or `url` in the legacy wrapper's APK
`assets/config.json`) has the same host and port as the agent's server; the
scheme is ignored. Otherwise the agent enrolls by hardware ID only, so a
device token never leaks to another server.

`POST /andromote/poll` (`Authorization: Bearer <token>`) is both the heartbeat
and the long poll for session requests.

```jsonc
// request
{ "wait": 45,   // seconds, 0..50
  // Metadata below is only sent on the first poll, when it changes, after a
  // failed poll and every 30 min; the server only updates fields that are present.
  "app_version": "1.0.0", "agent_version": "1.0.0", "root_mode": "su", "id_source": "android_id",
  "capabilities": { "h264": true, "jpeg": true, "input": true, "clipboard": true, "files": true, "auto_quality": true, "self_update": true },
  "screen": { "width": 1920, "height": 1080, "rotation": 0, "density": 160 },
  // Sent with every poll while a self-update runs, and once after it ended.
  "update_status": { "id": "uuid", "state": "preflight", "error": null } }
// 200
{ "session": null, "poll_interval": 1 }
{ "session": null, "poll_interval": 1,   // see "Self-update"
  "update": { "id": "uuid", "version": "1.45.0", "manifest_url": "https://update.…/android/andromote/1.45.0/manifest.json" } }
{ "session": { "id": "uuid", "token": "…", "relay_path": "/andromote/relay/websocket",
               "video": { "codec": "h264", "max_size": 1280, "bitrate": 2000000, "fps": 24 } } }
// 401 – bad or revoked token: the agent re-enrolls
```

`GET /andromote/ping` (same Bearer token) returns `200 {"status":"ok"}` or
`401`. It records nothing; a downloaded update calls it from its preflight.

Enrollment rules:

- Zero-touch always wins (unless revoked): the installation becomes `active`
  with `enrollment_method: "player_token"` and the presented secret.
- An `active` installation only issues a token to the same
  `enrollment_secret`; any other secret gets `202 pending` and the state is not
  changed, so an unauthenticated request cannot take over.
- The first secret presented for a `pending` installation is kept. Requests
  with another secret get `202 pending` and change neither the secret nor the
  metadata, so whoever knows the hardware ID cannot swap in their own agent
  before an operator approves. A `revoked` installation also keeps its secret;
  approval (`pending` or `revoked` → `active`) trusts it. Operators should still
  check the reported model and versions before approving.
- Revoking a `pending` or already `revoked` installation deletes it; revoking an
  `active` one marks it `revoked`, clears its token and ends its open session.
  The Maintenance panel offers **Approve** and **Remove** for revoked
  installations. The agent retries enrollment every 10 minutes while revoked,
  so it reconnects within that time after approval. If the app was reinstalled
  (new secret) while revoked, use **Remove**: the next enroll creates a fresh
  pending request (zero-touch agents are re-activated by approval regardless).
- `/andromote/enroll` is rate limited per client IP (20 per minute, `429`).

The server answers immediately when a session is waiting (`requested` or
`active`, so a reconnecting agent rejoins it). Otherwise it waits up to `wait`
seconds for a `session_requested` notification. Each poll updates
`last_seen_at` and the reported metadata. An installation is **online** when
`last_seen_at` is less than 110 s old.

Background traffic is one long poll per ~46 s (about 1,900 a day). Without
metadata a poll is a few hundred bytes of HTTP headers each way, roughly
1.5 MB a day or 45 MB a month; TLS adds a little when connections are reused.
Nothing else is sent while no session is open.

## Sessions

States: `requested` → `active` (device peer connected) → `ended`.
`end_reason` is one of `stopped`, `replaced`, `device_unreachable`
(not active within 90 s), `viewer_gone` (no viewer for 120 s), `max_duration`
(4 h), `revoked`, `device_ended` or `error`.

Only one session per installation can be open (`requested` or `active`,
unique index `andromote_sessions_one_open_per_installation`); creating a new
one ends the previous one with `replaced`. Sessions and audit events carry
`installation_id` and `organization_id`; `device_id` is cleared when the device
is removed. The poll waits on `andromote:installation:<installation_id>`. A session belongs to the user who
created it. Only that user can obtain viewer tokens for it, and any user with
`remote_access` can end it.

Relay tokens are `Phoenix.Token`s (salt `"andromote relay"`, `max_age` 120 s)
containing `%{s: session_id, r: "device" | "viewer", u: user_id | nil}`. They
are single purpose: the relay rejects tokens for ended sessions.

A viewer connection is authorized when it connects and closes when the first
temporary membership (or support grant) that may have authorized it expires.
It also listens on `users:<user_id>`: when a membership of the user ends early
(removal, revoked support access; `Organizations.broadcast_membership_ended/2`)
or keeps going with another role or expiry (`Organizations.update_role/3`,
support access extended or converted; `broadcast_membership_changed/2`), sent
after commit (a caller running `update_role` inside its own transaction, such
as `Agents.update_agent/2`, passes `broadcast: false` and broadcasts after its
commit), it checks the access again and, if it is gone, closes with an
`ended` frame (`reason: "revoked"`); otherwise it keeps the connection with
the new deadline (timers for an earlier one are ignored).

## Relay WebSocket

URL: `<base>/andromote/relay/websocket?token=<relay token>` (`ws`/`wss` matching
the base URL scheme). All application frames are **binary**: the first byte is
the frame type and the rest is the payload. Text frames are ignored. Each
connection allows one peer per role: a second `device` or `viewer` connection
replaces the first, which is closed with a `system` `{"t":"replaced"}`.

| Type | Name | Direction | Payload |
| --- | --- | --- | --- |
| `0x01` | VIDEO_CONFIG | device→viewer | UTF-8 JSON `{"codec":"h264"\|"jpeg","codec_string":"avc1.42C01F","width":1280,"height":720,"rotation":0,"screen_width":1920,"screen_height":1080,"auto_quality":"medium"}` (`auto_quality` only while automatic quality is on: `veryLow`\|`low`\|`medium`\|`high`) |
| `0x02` | VIDEO_FRAME | device→viewer | `flags:u8` (bit0 = key frame, bit1 = codec config), `pts_us:u64 BE`, data (H.264 Annex B access unit, or a JPEG image) |
| `0x10` | CONTROL | viewer→device | UTF-8 JSON (see below) |
| `0x11` | EVENT | device→viewer | UTF-8 JSON (see below) |
| `0x20` | FILE_DATA | both | `transfer_id:u32 BE`, `offset:u64 BE`, chunk (≤ 64 KiB) |
| `0x40` | SYSTEM | relay→peer | UTF-8 JSON from the relay |

The relay keeps the device's `hello` EVENT, the last VIDEO_CONFIG and the
SPS/PPS and replays them to a viewer that joins or rejoins. It does not replay a
cached key frame (it could be stale and large on a slow link); a joining viewer
triggers a key frame request instead, so the first picture is current. CONTROL,
EVENT, FILE_DATA and SYSTEM frames are never dropped.

### Slow networks

Sessions are designed to stay usable (if not pretty) on very slow links:

- **End-to-end video window:** the viewer acks every VIDEO_FRAME it receives
  with `{"t":"ack","pts":N}`; an ack also covers every earlier frame. The agent
  (`FlowWindow`) sends a frame only if nothing is in flight, or if the oldest
  unacked frame's age minus the base RTT is under 500 ms and fewer than 1 MiB
  are in flight. Frames the encoder produces while the window is closed are
  dropped and playback resumes with a key frame (requested proactively at most
  once a second when the window reopens). This bounds the lag on *both* legs,
  including kernel/proxy buffers the agent cannot see, so the picture drops
  frames and catches up instead of falling minutes behind. The base RTT is a
  windowed minimum over 10–20 s, capped at 1 s; unacked frames expire after
  10 s, so with no viewer the device sends at most one frame per 10 s. The
  window resets when a viewer connects or disconnects. Acks are handled on the
  socket reader thread, not behind file I/O.
- **Relay → viewer:** while the viewer's outbound queue is over its limit, the
  relay drops *all* VIDEO_FRAMEs, key frames included, acks them to the device
  on the viewer's behalf (so the window cannot stall), and sends the device
  `{"t":"congestion"}` at most once a second. Once the queue drains it asks for
  a key frame (`{"t":"keyframe"}`, at most once a second) and forwards again
  from that key frame.
- **Device uplink:** the WebSocket's kernel send buffer is capped (32 KiB
  requested, ~64 KiB effective) and TCP_NODELAY is set, so small frames and
  acks-driven sends are not held back by Nagle's algorithm. Above 128 KiB
  queued in OkHttp the agent also treats the link as congested.
- **Adaptive bitrate (AIMD):** a session starts at min(setting, 1 Mbps) and
  doubles every second until the first congestion (slow start). Congestion
  halves the H.264 bitrate at most once a second, down to 100 kbps. It is
  signalled by the relay, or detected in the window: ≥250 ms of queueing
  delay over the base RTT, with at least ~100 ms of the current bitrate
  (≥1500 bytes) in flight, *persisting for 1 s*. WiFi links regularly stall
  for up to ~0.8 s (power save, retransmissions) with only a few bytes in
  flight; such stalls close the window briefly (frames are dropped) but do not
  lower the bitrate. After 5 s without congestion it grows by 25 % every 2 s up to
  the viewer's setting. JPEG quality (25–60) and frame rate follow the same
  level. A static screen sends nothing.
- **Input:** pointer moves are coalesced in the dashboard to one every 40 ms
  (latest position wins, flushed before `up`/`cancel`), so dragging cannot
  flood a slow link; downs, ups, keys and nav are sent immediately and never
  dropped.
- **Files:** downloads use 16 KiB chunks and keep at most 32 KiB queued, so
  video and control frames interleave; a transfer fails only after 180 s
  without any progress. The dashboard waits 90 s for file replies.
- **Liveness:** the agent pings every 30 s (OkHttp fails the socket if the
  pong is missing by the next ping). The dashboard pings every 2 s and, while
  the device is connected, replaces a connection that received nothing for
  45 s (e.g. half-open after a network change), reconnecting with backoff.
- **Automatic quality** (the default): the viewer sends `{"t":"video","auto":true}`
  and the agent (`AutoQuality`) picks the resolution/frame rate/bitrate
  ceiling from the bitrate the AIMD controller sustains:

  | Level | Max size | fps | Bitrate ceiling | Downgrade below |
  | --- | --- | --- | --- | --- |
  | `veryLow` | 480 | 8 | 250 kbps | – |
  | `low` | 720 | 15 | 1 Mbps | 200 kbps |
  | `medium` (start) | 1280 | 24 | 2 Mbps | 500 kbps |
  | `high` | 1920 | 30 | 4 Mbps | 1.2 Mbps |

  It downgrades straight to the fitting level after 4 s below the current
  level's floor, and upgrades one level after 10 s at the ceiling. An upgrade
  followed by a downgrade within 30 s doubles the upgrade delay (up to 120 s);
  it resets once an upgrade has held for 30 s. The ceiling is applied
  gradually, so an upgrade probes the link instead of flooding it. The chosen
  level is reported as `auto_quality` in VIDEO_CONFIG and shown in the quality
  selector ("Automatic: Low"). Choosing a manual preset sends `"auto":false`
  with its values; the **Very low** preset (480 px, 250 kbps, 8 fps) suits very
  slow links.

H.264 is sent as Annex B with SPS/PPS in front of every key frame. The
dashboard decodes it with WebCodecs `VideoDecoder`, configured with
`codec_string` and no `description`. If WebCodecs or the codec is unavailable,
the viewer sends `{"t":"video","codec":"jpeg"}` and the device switches to
JPEG frames.

### SYSTEM messages (relay → peer)

- `{"t":"peer","role":"device"|"viewer","state":"connected"|"disconnected"}`
- `{"t":"ended","reason":"<end_reason>"}`; the relay then closes the socket.
- `{"t":"replaced"}`: another connection took this role.

### CONTROL messages (viewer → device)

Coordinates are normalized (`0.0..1.0`) to the current video frame, which shows
the whole display in its current rotation.

- `{"t":"touch","action":"down"|"move"|"up"|"cancel","id":0,"x":0.5,"y":0.5}` (multi-pointer, `id` 0..9)
- `{"t":"scroll","x":0.5,"y":0.5,"dx":0,"dy":-1}` (wheel steps; positive `dy` scrolls down)
- `{"t":"key","action":"down"|"up","code":66,"meta":0}`: Android `KeyEvent` key code and meta state
- `{"t":"text","text":"hello"}`: types text; characters the virtual key map can't produce are pasted from the clipboard
- `{"t":"nav","action":"back"|"home"|"recents"|"power"|"volume_up"|"volume_down"|"menu"|"notifications"|"wake"}`
- `{"t":"clipboard_set","text":"…"}` sets the device clipboard; `{"t":"clipboard_get"}` asks for it
- `{"t":"video","auto":true|false,"codec":"h264"|"jpeg","max_size":1280,"bitrate":2000000,"fps":24}` (any subset; `auto` enables automatic quality, which overrides `max_size`/`bitrate`/`fps`)
- `{"t":"keyframe"}`
- `{"t":"ack","pts":123}`: video flow control; acks the frame with this `pts` and all earlier ones (also sent by the relay for frames it drops)
- `{"t":"congestion"}` (sent by the relay: lower the bitrate)
- `{"t":"ping","ts":123}`
- Files (every request has a client-chosen `req` id; paths are absolute):
  - `{"t":"fs_list","req":1,"path":"/sdcard"}`
  - `{"t":"fs_mkdir","req":2,"path":"/sdcard/new"}`
  - `{"t":"fs_delete","req":3,"path":"/sdcard/x"}` (directories are deleted recursively)
  - `{"t":"fs_rename","req":4,"from":"/sdcard/a","to":"/sdcard/b"}`
  - `{"t":"fs_download","req":5,"transfer":7,"path":"/sdcard/a.log"}`
  - `{"t":"fs_upload","req":6,"transfer":8,"path":"/sdcard/b.apk","size":12345,"overwrite":false}`
  - `{"t":"fs_upload_end","transfer":8}`
  - `{"t":"fs_ack","transfer":7,"offset":131072}`: download flow control
  - `{"t":"fs_cancel","transfer":7}`

### EVENT messages (device → viewer)

- `{"t":"hello","agent_version","sdk_int","android_version","model","root_mode","uid":0,"screen":{"width","height","rotation","density"},"capabilities":{…}}`
- `{"t":"pong","ts":123}`
- `{"t":"clipboard","text":"…"}`: sent whenever the device clipboard changes (polled every second while a viewer is connected) and as the reply to `clipboard_get`
- `{"t":"fs_result","req":1,"ok":true,"path":"/sdcard","entries":[{"name":"a.log","dir":false,"size":12,"mtime":1700000000000,"link":false}]}`
- `{"t":"fs_result","req":3,"ok":false,"error":"permission_denied"|"not_found"|"exists"|"io_error"|"invalid_path"|"busy","message":"…"}`
- `{"t":"fs_download_start","req":5,"transfer":7,"size":1234}`, then FILE_DATA chunks, then `{"t":"fs_download_end","transfer":7}`
- `{"t":"fs_upload_ready","req":6,"transfer":8}`, then the viewer sends FILE_DATA; the device replies `{"t":"fs_ack","transfer":8,"offset":…}` every 256 KiB, then `{"t":"fs_upload_done","transfer":8}` after `fs_upload_end`
- `{"t":"fs_transfer_error","transfer":7,"error":"…"}`
- `{"t":"error","code":"capture_failed"|"input_failed"|"…","message":"…"}`

Flow control: the side that sends file data keeps at most 1 MiB that the other
side has not acknowledged with `fs_ack`. Each file is at most 2 GiB.

### Audit (`andromote_events`)

The relay JSON-decodes only CONTROL frames that contain `"fs_` or
`"clipboard_` (any key order) and records metadata only (never file data or clipboard text):
`file_download`, `file_upload`, `file_delete`, `file_rename`, `file_mkdir`,
`clipboard_to_device`, `clipboard_from_device` (counted, not stored
per change). Other events: `enrollment_pending`, `enrollment_approved`,
`enrolled` (zero-touch), `revoked`, `session_requested`, `session_started`,
`session_ended` (with `reason` and `duration_s`), `device_removed`,
`device_reregistered` and the self-update events `update_requested` (with the
user), `update_started`, `update_succeeded`, `update_failed` and
`update_rolled_back` (metadata `from`, `to` and `error`). Each event has the installation, organization, device,
session, user and IP where known.

## Dashboard REST API (authenticated user)

Every route requires access to the device's organization. `GET` status needs
devices `show`. Everything else needs the devices **`remote_access`** action,
which only `admin`, `manager` and `device_manager` have.

| Method | Path | Result |
| --- | --- | --- |
| GET | `/dashboard/devices/:device_id/andromote` | `{installation: null \| {status, online, last_seen_at, enrollment_method, app_version, agent_version, android_version, sdk_int, model, root_mode, id_source, capabilities, screen, update, app_update}, session: null \| {id, status, user_id, user_name, user_email, inserted_at}}`; `update` is `{current, latest, available}` (`latest` is `null` when no version is known; `false` unless active), `app_update` the latest self-update `{state, version, from_version, error, requested_at, updated_at}` or `null` |
| POST | `/dashboard/devices/:device_id/andromote/approve` | approves a `pending` installation |
| DELETE | `/dashboard/devices/:device_id/andromote` | revokes the installation (ends its session) |
| POST | `/dashboard/devices/:device_id/andromote/sessions` | `{session:{id,status}, token, relay_path, device_name}` (`device_name` names the viewer window); ends earlier sessions with `replaced` |
| POST | `/dashboard/devices/:device_id/andromote/sessions/:id/token` | fresh viewer token for the session owner (for reconnects) |
| DELETE | `/dashboard/devices/:device_id/andromote/sessions/:id` | ends the session (`stopped`) |
| POST | `/dashboard/devices/:device_id/andromote/update` | requests a self-update to the newest version and returns the status; `409` with `invalid_state`, `not_supported`, `offline`, `updating`, `session_open` or `up_to_date` |
| GET | `/dashboard/devices/:device_id/andromote/events?page=1&page_size=20` | audit events, newest first |
| GET | `/dashboard/devices/:device_id/andromote/connections?limit=10` | `{data: [{id, status, end_reason, client_ip, started_at, ended_at, user_id, user_name, user_email}]}`: sessions that reached the device, newest first (max 50) |

Errors are `{error: code}`: `409 not_enrolled`, `409 invalid_state`,
`409 updating` (opening a session during a self-update),
`403 not_session_owner`, `410 ended` (with `reason`) and `404 not_found`.
Event entries are `{id, event_type, metadata, ip, session_id, user_id,
user_name, user_email, inserted_at}` and the response is `{data, count}`.

Whenever the installation or session changes (enroll, approve, revoke, the
first poll after being offline, session request/start/end), the
`device_updates:<device_id>` channel (UserSocket) pushes `andromote:status`
with the same body as `GET /dashboard/devices/:device_id/andromote`. This works
across nodes through the NOTIFY listener.

### Maintenance panel visibility

Players report the `remote_management` capability in `/devices/:id/info`
(`Machine.supportsRemoteManagement()`, implemented by `AndroidMachine` and
`AndroidLegacyMachine`; whitelisted in `DeviceController`). The **Remote
management** panel is shown when the capability is `true`, or when the device
already has an Andromote installation (older player builds that do not report
the capability). Users with `remote_access` see **Recent connections** (from
`/connections`, reloaded on every status poll or push): one row per remote
session with who, when, IP, duration and end reason. The expandable **Audit
log** (`/events`) lists every Andromote event (approvals, revocations, session
lifecycle, file transfers, clipboard use, device removal). Both sections show a
one-line hint explaining their purpose.

## Removed devices (unregistered installations)

Removing a device from Castmill (`Devices.delete_device/2`) calls
`Andromote.detach_device/1` in the same transaction:

- An **active** installation is kept as *unregistered*: `device_id` becomes
  `nil` and it stores the device's `organization_id`, `hardware_id`,
  `device_name` and `unregistered_at`. Its token keeps working, so the agent
  keeps polling and stays reachable (no agent change needed). An agent that
  lost its token re-enrolls into it only with the same enrollment secret.
- Pending and revoked installations are deleted.
- Sessions and audit events are kept (`device_id` nilified by the database,
  `installation_id`/`organization_id` remain). Deleting the organization
  deletes everything.

**Access**: only `admin` and `device_manager` of the device's last
organization (`Andromote.can_access_unregistered?/2`). Team-based device access
no longer applies once the device is gone. The devices page shows a
**Removed devices with remote access** section (`UnregisteredAndromote`, polls
every 15 s, hidden for other roles or when empty) with **Connect** (opens
`/org/:orgId/andromote/unregistered/:installationId`, the same viewer with an
organization-scoped API) and **Register again** (pincode dialog).

| Method | Path | Result |
| --- | --- | --- |
| GET | `/dashboard/organizations/:organization_id/andromote/unregistered` | `{data: [{id, device_name, hardware_id, online, last_seen_at, last_ip, unregistered_at, model, android_version, app_version, session}]}` |
| POST | `/dashboard/organizations/:organization_id/andromote/unregistered/:installation_id/sessions` | like the device route; `404` once the installation is linked again |
| POST | `.../unregistered/:installation_id/sessions/:id/token` | fresh viewer token for the session owner |
| DELETE | `.../unregistered/:installation_id/sessions/:id` | ends the session |

**Registering again**: `Devices.register_device/4` (and enrollment of a device
without an installation) calls `Andromote.relink_device/1`. The unregistered
installation with the same `hardware_id` **in the same organization** is linked
to the new device, together with its sessions and audit events, and logs
`device_reregistered`. Registration is unauthenticated and the player reports
its own hardware id, so an installation is never moved to another
organization: registering the device elsewhere leaves it unregistered in the
old organization, where its admins can still connect to it.

## Configuration (backend)

| Env | Default | Meaning |
| --- | --- | --- |
| `ANDROMOTE_BRIDGE_PORT` | unset (bridge off) | TCP port for the internal node-to-node bridge |
| `ANDROMOTE_BRIDGE_HOST` | node hostname | address other nodes use to reach this node's bridge |
| `ANDROMOTE_BRIDGE_SECRET` | derived from `SECRET_KEY_BASE` | HMAC key for bridge handshakes |

The bridge carries session traffic between web nodes unencrypted (only the
handshake is HMAC-authenticated). Run it only on a private
network, or keep a single web node. When the bridge is off and the two peers
land on different nodes, the relay closes the second peer with
`{"t":"ended","reason":"error"}`.

Reverse proxies must allow WebSocket upgrades on `/andromote/relay/websocket`
and long-poll requests of 55 s on `/andromote/poll`. Relay WebSocket tokens are
passed as `?token=`; `token` and `secret` are in Phoenix `filter_parameters` so
they never appear in request logs.

## Android lifecycle (unattended)

1. `BootReceiver` (`BOOT_COMPLETED`, `QUICKBOOT_POWERON`, `MY_PACKAGE_REPLACED`)
   starts `AndromoteService` (`startForegroundService` on API 26+).
2. The service obtains root with the player's strategy (`RootShell`): it looks
   for an `su` binary, runs `su` with the command on stdin and checks `id` for
   `uid=0`. Otherwise it falls back to loopback `adb shell`, running
   `adb connect localhost` first when needed. Every command has a timeout, and
   the service never `force-stop`s itself.
   **Loopback adb fails while another adb connection is up.** Some players
   (for example Intel `cht_cr_rvp` on 5.1.1 with AOSP `su`, which only allows
   uid 0/2000) accept a single TCP adb client: while a host is connected over
   network adb, the on-device `localhost:5555` transport stays `offline` and
   the service reports `no_root`, and the on-device client kicks the host
   session (`error: closed`). Loopback adb is needed only to launch the agent:
   once the agent reports a fresh status, the service runs `adb kill-server`
   (its server otherwise auto-attaches `localhost:5555` as an emulator
   transport and keeps the slot), so a host can connect while the agent keeps
   running. To relaunch the agent (after an upgrade or a crash), disconnect the
   host and wait for the watchdog (30 s ticks; up to 5 minutes if root
   detection already failed). Jobs started from
   a host `adb shell` die when that session drops, even with `trap '' HUP`.
   Apps need the `INTERNET` permission (inet gid) to reach loopback adb.
3. The service writes the launch script and starts the agent detached:
   `CLASSPATH=<apk> app_process /system/bin com.castmill.andromote.agent.Main --hardware-id … --state-dir …`.
   The script first moves itself out of the app's cgroup, so the agent survives
   when the app is killed. On Android 11+ (app data isolation) `su` started
   from the app inherits the app's mount namespace, where `/data/data` only
   contains Andromote; the agent could then not read the player's prefs (it
   fell back to the build-default server) or browse other apps' files. When
   `nsenter` exists and its mount namespace differs from init's, the script
   re-runs itself with `nsenter -t 1 -m` (guarded by a trial
   `nsenter -t 1 -m true`, so devices without it keep the old behaviour).
4. The agent holds an exclusive file lock on `agent.lock` in its state
   directory (one instance), serves its status on the abstract socket
   `@castmill_andromote` and writes `status.json` every 10 s. Any app can bind
   an abstract socket name, so the app only trusts the socket when its peer is
   uid 0 or 2000 (otherwise it reads `status.json`), and an agent that finds
   the name held by another uid keeps running with `status.json` only.
   `LocalSocket.connect()` has no timeout and blocks while a squatter keeps
   its backlog full, so the app reads the socket on a helper thread with a 4 s
   deadline (one read in flight at most) and falls back to `status.json`.
   `AndromoteService` is exported with `android.permission.DUMP` so the
   shell-mode agent (uid 2000) can restart it; normal apps cannot start it. The service checks that file every 30 s and
   restarts a stale agent. An `AlarmManager` alarm restarts the service every
   5 min, and the agent restarts the service when its process disappears.
5. On first start, root runs these one-time exemptions:
   `dumpsys deviceidle whitelist +com.castmill.andromote` (API 23+) and
   `appops set com.castmill.andromote SYSTEM_ALERT_WINDOW allow` (API 23+).
6. While a viewer is connected, the agent broadcasts
   `com.castmill.andromote.SESSION_STATE` to the app, which shows the overlay.
7. **App updates.** The service only relaunches a stale agent, so the agent
   updates itself: between sessions it compares its APK (`CLASSPATH` path,
   mtime, size; `ApkWatcher`) and, when it changed, resolves the new path with
   `pm path` and execs `AgentLauncher.startScript` with its own pid, which
   rewrites `launch.sh`, kills the old agent and starts the new one. Three
   consecutive "not installed" results (uninstall) make it exit. Updates can
   also be installed remotely (see "Self-update").

8. **Player keep-alive** (`PlayerKeeper`, see below) starts with the agent,
   independent of enrollment and network.

## Self-update

Users with `remote_access` update Andromote from the **Remote management**
panel: next to the app version it shows "Update available: X" with an
**Update** button, "Up to date", or "Install manually" for agents without the
`self_update` capability (versions before self-update need one manual
install). Updates are one device at a time and never automatic.

**Versions** come from the update host like player updates
(`android/andromote/{version}/manifest.json`, see
[PLAYER-UPDATES.md](PLAYER-UPDATES.md); `PlayerUpdates.andromote_update/1`).
The status (`GET`/`andromote:status`) carries `update` and `app_update`, so a
newly published or promoted version shows up within about a minute.

**Server** (`Andromote.request_update/2`): requires an `active`, online
installation with `self_update`, no open session, no update in progress and
a newer version. It stores `app_update` on the installation (state
`requested`, the target version and manifest URL), logs `update_requested` and
wakes the long poll, which returns the target as `update` while no session is
open. A poll that waited re-checks its token before answering, so a token
rotated or revoked meanwhile gets `401`, never the session or the update. The agent reports progress in `update_status` (`downloading`,
`verifying`, `preflight`, `installing`, `probation`, then `succeeded`,
`failed` or `rolled_back`, with an `error`); each change updates `app_update`
and the final ones are audited. An update without progress for 30 min counts
as `failed` (`timeout`). A requested update counts as succeeded when the agent
reports the target version (installed by other means). Sessions cannot be
opened while an update runs (`409 updating`); the dashboard also disables
**Connect**. Update admission, session creation and the poll's `app_update`
write lock the installation row (`FOR UPDATE`) and re-check under the lock, so
they cannot interleave and a slow poll never overwrites a newer request.

**Agent** (`agent/update/`, state in `<state dir>/update/`, mode 0700):

1. Accepts the offer only when idle; with a session open it reports `failed`.
   `update.json` keeps the progress, so restarts resume or conclude it. Agent
   state files are replaced atomically (temp file, fsync, rename).
2. Downloads the manifest (≤ 64 KiB, https) and the APK (≤ 64 MiB, from the
   manifest's host) to `new.apk` (0600). The manifest must be for the
   requested version with a higher `versionCode`; the size and `sha256` must
   match, and its v1 (JAR) signature must verify and have the same signer as
   the APK the agent runs from (`ApkSigners`, `java.util.jar`), otherwise
   "update is signed with another key". Only then is the new code executed.
3. **Preflight**: runs the new APK with
   `CLASSPATH=new.apk app_process … Main --preflight --state-dir <state>`
   (3 min timeout). Download, verification and preflight together must finish
   within 20 min (below the server's 30 min), otherwise the update fails
   before anything is installed; each download is cancelled at that deadline,
   however steadily it progresses. It reads the token, loads the classes the agent needs,
   calls `/andromote/ping` with its own TLS setup and prints
   `CM_PREFLIGHT {"ok":true,"package","version_code",…}`, exit 0. The package
   and `version_code` must match. **Every version must keep supporting
   `--preflight`.** Nothing is installed when it fails.
4. Copies the APK it runs from to `rollback.apk`, writes `guard.sh` and
   `launch-rollback.sh`, persists `installing` in `update.json` (the update
   fails if that write fails, so a restarted agent never mistakes a running
   guard for an interrupted preflight) and starts the guard detached (it leaves the app's
   cgroups like `launch.sh`).
5. **Guard** (plain `sh`, independent of the new Java code; states in
   `guard.state`, log in `guard.log`): `pm install -r` of the APK staged in
   `/data/local/tmp` (world-readable copy, removed afterwards). Every `pm`
   call has a deadline (install 4 min, `pm path` 1 min); a hung `pm` and its
   children are killed and the call counts as failed. Failure →
   `install_failed` (the error from `pm` is reported, for example "signed with
   another key"). Success → `installed`; the old agent restarts from the
   installed APK (or `ApkWatcher`/the app's service does).
6. **Probation**: the new agent finds `update.json` and confirms by writing
   `ok` once it has polled the server successfully, run for 20 s, started the
   player keep-alive and sees `AndromoteService` itself running in a live
   process (`dumpsys activity services`, not just any app process). The guard waits up
   to 5 min for `ok`; the agent then reports `succeeded` and deletes the
   download and the backup.
7. **Rollback** (no `ok` in time): the guard kills every agent process and
   reinstalls `rollback.apk` with `pm install -r -d` → `rolled_back`, and
   starts the agent from the reinstalled APK. Android 7+ user builds refuse
   downgrades of non-debuggable apps (and `pm uninstall -k` keeps the newer
   version code, so it does not help). Then the new version stays installed and
   the agent runs from `rollback.apk` (`pinned`, reported as `rolled_back`
   with "reinstall failed, running from a backup copy") until the next reboot,
   when the installed (new) app's agent starts again. Fix such a version by
   releasing a newer one. If the app is missing after a failed rollback, the
   guard reinstalls the new APK so the app and its service come back. A hung
   reinstall also ends in `pinned`, so an agent is always relaunched.

The player keep-alive only pauses while the agent restarts; the player is
never stopped. A reboot during probation kills the guard: the new agent then
concludes the update itself (`succeeded` when it works). Device findings
(rk3568, Android 11 userdebug): preflight about 3 s; `-d` downgrade works on
userdebug and on Android 4.4–6.

## Player keep-alive

The agent keeps the Castmill player running and in the foreground, replacing
the old standalone watchdog apps. It runs in the agent because the agent
survives app kills and force-stops, starts at boot without the player, and as
root or shell can start activities from the background (Android 10+ blocks
the Capacitor player's own `BOOT_COMPLETED` activity start, and a force-stopped
package gets no `BOOT_COMPLETED` at all until it is started explicitly).

- **Target**: `com.castmill.android.app/.MainActivity` (Capacitor) if it is
  installed and enabled, otherwise `com.optimalbits/.CastmillPlayer` (legacy
  wrapper). Re-checked every 5 min (`pm list packages -e`) and after a failed
  start. Only one player is managed.
- **Every 30 s** (`PlayerKeeper`, decisions in the pure, unit-tested
  `KeepAlivePolicy`): the main process is found by scanning `/proc/*/cmdline`
  for an argv0 equal to the package (`:hyper` etc. do not count). The top task
  comes from reflected `getTasks` (`ForegroundApp`), falling back to
  `dumpsys activity activities` after 3 reflection failures. A dead player is
  started, and a player in the background for 60 s is brought to the front,
  with `am start --user 0 -a MAIN -c LAUNCHER -f 0x10200000 -n <component>`
  (launcher flags; never `-S`, never force-stop). Nothing happens during the
  first 90 s of uptime (the player's own boot start goes first), during a
  remote session and 2 min after it, or within the launch backoff (1, 2, then
  5 min between starts; reset after 10 min of stable running).
- **Explicit quit**: the player is left alone until the user starts it again.
  The Capacitor player writes `castmill-user-quit.json` to its external files
  dir (`/sdcard/Android/data/com.castmill.android.app/files/`) on Quit and
  deletes it in `onResume`; the dir is created on every start, so a missing
  dir means an old build or unreadable storage (`quit: unknown`). The legacy
  wrapper (unchanged) has `QUIT=YES` in its prefs (root only) or
  `/sdcard/castmill/_castmill_stop.flag`; the flag also exists while its
  Wi-Fi picker is open, so the player is not brought forward then.
  Quit signals survive reboots, so they only count once the agent has seen the
  player running in the current boot ("armed", kept in `keepalive.json` with
  the kernel `boot_id`, so agent restarts keep it). The Capacitor marker also
  carries the `boot_id` at quit time; a marker from the current boot counts
  immediately (`quit: yes_this_boot`), so a quit before the agent's first
  check is honoured too. After a reboot the player is always started; it then
  clears the signal. An unknown quit state stops
  management once armed, so the agent never overrides a quit it cannot see.
- **Old watchdogs** (`WatchdogRetirer`): `com.optimalbits.watchdog`,
  `com.castmill.android.watchdog` and `com.castmill.android.app.watchdog` are
  **disabled** (`pm disable`, or `pm disable-user --user 0` as shell), not
  uninstalled, after the keep-alive has been healthy (target present, quit
  state readable, foreground known) for 10 min. Disabling matters: both
  players launch the watchdog on every start, which fails harmlessly for a
  disabled package. Disabled packages are listed in `watchdogs.json` and
  re-enabled when the keep-alive is unhealthy for 10 min or before the agent
  exits because Andromote was uninstalled.
- **Status**: `status.json` has `player_keepalive` (`target`, `state`,
  `running`, `foreground`, `quit`, `armed`, `launches`, `last_action`,
  `last_action_at`, and `watchdogs` per package: `active`,
  `disabled_by_andromote`, `absent`). Actions are logged to `agent.log`.
- **Limits**: needs a root or shell agent; hung players (process alive, not
  rendering) are not detected. The legacy player's own `:hyper` service also
  restarts it and brings it forward; with both players installed it can still
  compete with the Capacitor player.

H.264 encoder resilience (`EncoderHealth`): an encoder that produced frames is
restarted after a failure, up to 3 failures per 60 s, before falling back to
JPEG. A failure within 3 s of `MediaCodec.setParameters` marks runtime changes
unsafe for the process; bitrate changes (≥ 20 %, after 2 s for decreases and
10 s for increases) and key frames (after 1 s) are then applied by restarting
the encoder. Needed for the Intel MFX encoder on 5.1.1.

TLS on Android 4.4 and 5.1: the agent turns on TLS 1.2 itself and trusts the
system certificates **plus** the bundled ISRG Root X1/X2 (Let's Encrypt), which
older trust stores lack.

## Testing

- Backend: `cd packages/castmill && mix test test/castmill/andromote test/castmill/andromote_test.exs test/castmill_web/controllers/andromote`
- Dashboard: `cd packages/dashboard && npx vitest run src/pages/andromote-page`
- Addon: `cd packages/castmill/assets && npx vitest run ../lib/castmill/addons/devices/components/andromote`
- Android unit tests: `cd packages/platforms/andromote/android && ./gradlew testDebugUnitTest`
  (`GuardScriptTest` runs the real guard script with a fake `pm` and `/proc`)
- Emulator (API 30 `google_apis` image): `adb root`, install the APK, then
  start the agent with `scripts/run-agent-adb.sh` and point it at the dev
  server through `10.0.2.2:4000`.
- Before release, check on physical rooted 4.4.4, 5.1.1 and 11 devices:
  operation after a reboot with nobody at the device, a matching
  `hardware_id`, control of the whole system UI, file transfer in both
  directions, clipboard in both directions, and NAT.
- Validated hardware: Intel `cht_cr_rvp` 5.1.1 (root via loopback adb) and
  Rockchip RK3568 `AIoT3568` 11 userdebug (permissive SELinux, `/system/xbin/su`
  usable by apps; zero-touch enrollment, H.264/JPEG, input, files, clipboard
  and recovery after reboot).

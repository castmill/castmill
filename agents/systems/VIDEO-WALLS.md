# Multi-player video walls: design

**Status: proposal, not implemented.** This describes how several independent players could form one video wall. The existing single-PC wall is described in [CASTMILL-OS.md](CASTMILL-OS.md#video-walls).

File and line references were checked against `main` at commit `7d9c53fd` and will drift as the code changes. References to the legacy player point to its original, non-public source.

## 1. Summary

- **A wall is a new organization resource** (`video_walls` + `video_wall_devices`). It is separate from the existing single-PC Castmill OS wall (`os_display_layouts`). Members are placed by **physical position and size in millimetres**. The server derives one shared canvas in px and a crop rect for each member.
- **One channel per wall, enforced by the server.** A member's `devices_channels` rows are replaced with the wall channel. Channel fetch, the offline cache and `has_access_to_playlist` work unchanged.
- **No leader, no barrier, no peer-to-peer LAN traffic, no new socket topic.** The server clock is the shared reference. Each member estimates its offset over its existing `devices:<id>` socket. The estimator is a port of the legacy player's clock sync, with three fixes. Every member plays the wall playlist as a pure function of time: `pos = (serverNow − origin) mod D`. Members share one LAN, so the error that matters is the error between members, and that is mostly LAN jitter. An optional local time source keeps the wall synchronized through internet outages.
- **Every member lays out the identical canvas in px, crops it and scales the crop to its screen** (`Renderer.setWallViewport`). Text fitting, wrapping and pagination therefore match at the seams. Layout zones that miss a member's screen are **culled**: that member does not fetch, decode or time them.
- **Durations are a pure function of the JSON** (`wallItemDuration`), so culling never changes a slot length. The timeline is strict in wall mode: no holds, skips or `jumpTo`. Automations are off on members.
- **Video drift is corrected locally.** The MVP uses a learned start-latency offset and rare seeks. Phase 2 adds `playbackRate` nudges where the platform supports them.
- **Sync quality depends on the platform, and the product says so.** Electron, Castmill OS and modern Android get about 1–2 frames. webOS and legacy players are best effort. The editor shows each member's expected tier. A filmed test pattern is the release gate.

## 2. Scope and non-goals

**In scope:** 2–16 independent players on **one local network**, each driving one screen, showing one channel as a single spanning canvas. Supported players: Electron, Castmill OS, Android (Capacitor), webOS native, legacy webOS adapter and legacy Android 5.1/Crosswalk (the last two with tier labels).

**Non-goals:**
- **Genlock or frame-locked sync** (BrightSign-style). For frame-level seams, the answer stays the Castmill OS single-PC wall.
- **Peer-to-peer LAN sync between browser players.** Browsers cannot listen on a socket. Legacy players have no native hooks. An https page is probably blocked from `ws://` LAN addresses (*to verify on devices*). This is a Phase 3 option, and only if Phase 0/1 measurements show it is needed.
- Interactive content, live streams and web pages are not synchronized. They are allowed, with a warning.
- Per-tile transcoding in the MVP (see §12).
- **Inherited single-PC limits.** The 2000 px bezel limit and the 8192 px per-side limit belong only to the single-PC Castmill OS wall. Multi-player walls use mm placement and have no such limits. Their canvas is capped at 16384 px per side; the physical size at which that cap takes effect depends on pixel density (§3).

## 3. Geometry and wall entity

```
video_walls
  id uuid, organization_id, name, created_by, timestamps
  channel_id bigint fk channels, on_delete nilify   -- channels.id is bigint
  audio_device_id uuid nullable                     -- the only unmuted member (default: top-left member)
  origin_ms bigint                                  -- timeline origin, server clock (Unix ms)
  revision bigint
  geometry_rev bigint                               -- bumped only when geometry changes
  canvas_w, canvas_h int                            -- derived at save, logical px
  px_per_mm float                                   -- k, derived at save
  grid jsonb null                                   -- editor shortcut params, not authoritative
  tiles_rev bigint                                  -- Phase 2, only if tiles are built (§12)
video_wall_devices
  wall_id fk cascade, device_id fk cascade UNIQUE   -- a device is in at most one wall
  x_dmm, y_dmm, w_dmm, h_dmm int                    -- 0.1 mm; ACTIVE picture area, top-left; no overlap (0.5 mm tolerance)
  res_w, res_h int                                  -- logical px after orientation, from a NEW device report field
  trim_ms int -500..500 default 0                   -- panel-latency trim (Phase 2 UI)
```

- **Units.** Tenths of a millimetre keep values such as a 3.5 mm gap as integers.
- **Resolution report.** No device reports a logical resolution today. The device package gains a report field for `res_w`/`res_h`, measured after orientation. If a member later reports a different size, the wall is flagged as degraded. The canvas is not recomputed silently.

**Derivation** (`Castmill.WallGeometry`, a pure module covered by ExUnit):
1. Normalize positions so the minimum x and y are 0. The canvas is the bounding box, `W × H` in mm.
2. Density per member: `d_i = res_w_i / w_mm_i`. Scale: `k = max(d_i)`, capped at `16384/W_mm` and `16384/H_mm`. For example, five 1200 mm-wide 3840 px panels in a row reach the cap at 6 m.
3. `canvas = ceil(W·k) × ceil(H·k)`. Each member gets `rect = (x, y, w, h)·k` in canvas px.
4. Players never see mm. Each member receives `wall: {canvas: {w, h}, rect, revision, content_rev, origin, switch_at, audio, trim_ms, …}`.

**Validation** (server, on every save). A save is refused when:
- there are fewer than 2 or more than 16 members (os_displays.ex `@max_outputs`, L36-38);
- two members overlap;
- a member's pixels are not square within 3 % (`res` aspect compared with `w/h`; usually a wrong orientation);
- a member has not reported a resolution;
- **the density ratio `max(d)/min(d)` exceeds 1.02 (MVP)**. Shop windows almost always use identical panels;
- devices come from different organizations, a device is already in another wall, or a device drives an OS span wall (`:os_wall`);
- the user lacks `update` on every member device or `show` on the channel.

Members do not have to be contiguous. MVP output scaling (§6) fills each logical screen despite the cap and the permitted density variation; larger mixed-density differences come in Phase 2, only on Full-tier members and only after the Phase 0 transform test passes. `os_displays.ex` keeps its own grid code: the cols/rows/bezel checks (L147-164) are not shared.

**Saving.** One transaction with `FOR UPDATE` on the wall row, the same as `set_wall`. It replaces the members, rewrites each member's `devices_channels` to `[channel_id]` and bumps `revision` (and `geometry_rev` when geometry changed). After commit, it broadcasts to each member's `devices:<id>` topic (the existing fan-out). Removed members get `wall: nil`.

## 4. Editor

- **New "Video walls" page** in the devices addon. It uses `TableView` and `ToolBar`, and edits in a `Drawer` + `DrawerFooter`. Sections are `SectionCard`s:
  - **Screens:** channel `ComboBox`, device picker (platform, resolution, online state, expected-sync badge), audio member, and the grid shortcut button.
  - **Layout:** `RectLayoutEditor`.
  - **Summary:** a `DetailsSummary` with the wall size in mm, the canvas in px with px/mm, "Design content at W × H", and warnings from validation and lint.
- **`RectLayoutEditor<Item>`, new in ui-common.** It is a generic rectangle arranger with no wall knowledge:
  - an SVG `viewBox` in mm at 100 % width, so it never widens the page;
  - drag on fine pointers; tap to select and nudge buttons (≥ 2.75em) on coarse pointers;
  - mm fields for the selected member;
  - overlap errors shown live with the danger token, and Save disabled until they are fixed.
- **Grid shortcut.** A `Modal` (a bottom sheet on phones) with cols, rows, panel size in mm and h/v gaps in mm (bezel + bezel + air). It fills in positions. Device-to-cell assignment uses `GridPlacementEditor`, extracted into ui-common from `packages/castmill/lib/castmill/addons/devices/components/device-displays.tsx`, which the OS Screens tab also uses. The params are stored in `video_walls.grid` only so the form can reopen. Free editing is allowed afterwards.
- **"Create layout for this wall"** is the recommended path for zoned content. It creates a layout with aspect `W_dmm:H_dmm` reduced by gcd (integers satisfy layout.ex:126-140) and one zone per member with exact float % rects. The layout widget then fills the canvas exactly (`fitContain` is the identity), and each member mounts exactly its own zone.
- **Buttons:** ui-common `Button color="success"` (green) for main actions (Save, Create, Arrange, Create layout), `secondary` for Cancel, `danger` for Remove.
- **Conventions:**
  - strings under `videoWalls.*` in all 9 locales, checked with `check-translations`;
  - `--cm-*` theme tokens, verified in both themes;
  - phone, tablet and desktop tests with `mockMatchMedia`/`mockViewport`.
- **Device page:** a "Member of wall X" badge. Its Channels tab is read-only while the device is a member.

## 5. One channel per wall

- `devices_channels` holds only the wall channel. `Devices.add_channel`/`remove_channel` (`devices.ex:524/536`) return `{:error, :in_video_wall}` for members.
- **Calendar resolved on the synced clock.** Use `getPlaylistAt(serverNow())` instead of `getPlaylistAt(Date.now())` (`packages/device/src/classes/device.ts:691`). Apply this to **all** devices once a server clock exists, because legacy boards with a broken RTC already pick the wrong entry today.
- **Fix an existing bug.** `add/update/delete_channel_entry` (`resource_controller.ex:1128-1240`) broadcast nothing; the only broadcasts in that file are at L379-390 and L590. Broadcast `channel_updated` to the channel's devices, and bump any wall that uses the channel.
- **Content version.** The `wall` config carries a `content_rev` for each playlist the wall can play: a hash of a canonical serialization of its complete ordered playback JSON and recursive dependencies, including referenced zone playlists, widget configurations, templates and media metadata/versions used in playback (plus `tiles_rev` if tiles exist). Include item ordering, durations and options; exclude volatile delivery credentials and unrelated timestamps. Compute the hash from the same consistent snapshot that is served to members, and recompute and notify affected walls on every relevant dependency mutation. Parent playlist timestamps alone do not capture item or widget edits. A member verifies the fetched snapshot and refetches until it holds that revision. If it cannot (offline), it plays its cached copy and reports `stale`. Live data refreshes remain subject to §11.

## 6. Crop and zone culling

### 6.1 Runtime crop: `Renderer.setWallViewport({canvas, rect})`
- It sets the renderer element's width and height to the canvas **in px**. Every member then lays out the identical canvas, with identical text wrapping, em font base (template.tsx:130-137) and pagination.
- It sets `left: −x px`, `top: −y px` and `clip: rect(y, x+w, y+h, x)` in px. The clip is constant, so a resize cannot make it stale.
  - The existing %-based `setViewport` (renderer.ts:149-197) reads the parent size once and writes the clip in px (L151-153, L177-182), so its clip goes stale after a resize.
  - `clip: rect` works on Chrome 38 because the content element is absolute. `clip-path` (L189) is ignored there.
- A separate outer crop wrapper maps that `w × h` region to the member's reported logical resolution: `scaleX = res_w/w`, `scaleY = res_h/h`, with origin at the crop's top-left. It clips to the logical screen; the inner canvas and its layout remain unchanged. The small allowed aspect mismatch can cause slight non-uniform scaling, and the canvas cap can require upscaling. This mapping is required in the MVP, even for equal-density panels.
- The wrappers sit inside the orientation wrapper (`packages/device/src/classes/orientation.ts:67-78`; stage `overflow:hidden` at L70, content element at L75-77). Rotated members therefore work in logical coordinates. Validate the outer transform and video-plane clipping on target hardware in Phase 0; a tier that fails needs the tile fallback before it can show spanning video correctly.
- **`clearViewport()`** resets the crop and outer scale, including width, height, left, top, `clip`, `clip-path` and `data-clip`, when a device leaves a wall.
- **Clean-ups.**
  - Delete the dead transform branch (renderer.ts:155-164; `useTransform = false`).
  - `restoreParent` rewrites the whole `style` attribute (clip-parent.ts:34-37), which would undo a viewport applied during a top-level transition. Make it restore only `overflow` and `perspective`, and apply wall changes only at `switch_at`.
- **Wall region in globals.** Add `PlayerGlobals.wall = {visible: CanvasRect, box?: CanvasRect, path: string[], eps, strictTimeline: true}`, where `path` identifies the current occurrence: the playlist id and item id, then the zone id, zone playlist id and item id for each nested layout (§6.3 rule 5; §12 uses it to key tiles) (player-globals.interface.ts:48-94).
  - The device sets `box = canvas`, `visible = rect`, and `eps` to 1 screen px converted to canvas units per axis using the outer scale.
  - Globals already flow into nested zone playlists through `Playlist.fromJSON` (playlist.ts:256-264).
  - The presence of `wall` is what defines wall mode.

### 6.2 Why culling is safe and worth it
- **A zone's media loads only when that zone is shown.** `TemplateWidget.show → load()` (template-widget.ts:320-373) runs per zone. `Layer.fromJSON` passes no `medias` to TemplateWidget (layer.ts:143-150), so `loadMedias` returns `no:medias` (template-widget.ts:273-276).
- **Every zone has a cost.** Each zone gets its own `Playlist.fromJSON`, Renderer and 100 ms timer (layout.tsx:412-417, 458, 482-484).
- **Device pre-caching** does not walk zone playlists today (device.ts:1204-1205, 1252-1269).
- **Occluded zones are not culled.** Zones overlap through zIndex (layout-utils.ts:61-69), and a zone hidden behind another stays mounted.

### 6.3 Culling rules
1. **New pure helpers** in layout-utils.ts: `fitContain`, `zoneBox`, `overlaps`. `Layer.updateWidgetDimensions` (layer.ts:312-337) is refactored to use `fitContain`, so the runtime letterbox and the culling math share one implementation.
2. **`Layer.fromJSON`** (layer.ts:132-169) computes `widgetBox = fitContain(wall.box, effectiveAspect)`. If `json.style` sets width, height, left or top (`computeWidgetStyle`, layer.ts:141), it sets `box = undefined`, and nothing below is culled.
3. **`TemplateWidget`** sets `regionBox` only when the root component is a `LayoutComponent` whose own `json.style` keeps the default zone-container geometry. This style is separate from the layer's `json.style` (rule 2). Item resolves its bindings (item.tsx:73-99, 213), and `<Layout>` merges it over `width/height: 100%`, `position: relative` (layout.tsx:292-300) on the div whose size the zone percentages refer to (L322). The check runs once, on the static JSON. Culling stays enabled only when:
   - `width` and `height` are absent or the literal `'100%'`;
   - `position` is absent or `'relative'`;
   - every other key is purely visual: `background*`, `color`, `opacity`, `overflow`, `font*`, `text-*`, `line-height`, `letter-spacing`, `filter` or `box-shadow`.

   Any other key leaves `regionBox` unset and disables culling for that layout. That covers `left`/`top`/`right`/`bottom`/`inset`, `margin*`, `padding*`, `border*`, `min-*`/`max-*`, `transform`, `zoom`, `box-sizing` and flex keys, and also covers a binding on `width`, `height` or `position`. `LayoutComponent` does not keep `$styles` (layout.tsx:88-94), so conditional styles do not apply. A layout nested in a group, a scroller or another component is never culled.
4. **Zones carry their rect.** Add numeric `zone` rects to `LayoutContainer` for the `layoutRef` and `zones` formats only (layout.tsx:192-198, 53-73). Legacy `containers` and `Layer.fromPlaylist` (layer.ts:181-240) are never culled.
5. **In `<Layout>`'s `For`** (layout.tsx:323-335), a zone whose box overlaps `visible` by no more than `eps` on either axis becomes a `CulledZone`: a hidden div that calls `onReady` and creates no Playlist, Renderer, timer, idle effect or fetch. Visible zones get `globals.wall.box = zoneBox` and `globals.wall.path = [...path, zoneId, zonePlaylistId, itemId]`, so nested layouts recurse.
6. **Other changes in wall mode:**
   - zone divs get `overflow:hidden` (L604);
   - `LayoutComponent.fromJSON` skips building its JSON-only playlists (L147-151);
   - an item whose `widgetBox` misses this member is not mounted at all, and the member simply waits out its slot.
7. **Shared zones.** A zone that spans several screens is mounted whole on every member that sees it, and each member's viewport crops it. It is the same zone box in canvas units on each, so its layout is identical.
8. **Prefetch.** `collectVisibleMedia(playlist, wall)` applies the same `box`/`regionBox` rules as rendering (steps 2-6). It skips an item or zone only where rendering would skip it. It walks every zone of a layout whose layer style (rule 2) or root layout style (rule 3) disables culling. The WallController uses it to cache content ahead of `switch_at`. This also covers the device.ts:1204 TODO for walls.

## 7. Identical durations

**The bug culling would cause.** A layout item is stored with `duration: 0` (playlist-view.tsx:467-472). Its slot then comes from `widget.duration()`, the live maximum over the **rendered** zones (layout.tsx:97-106, 440-444; template-widget.ts:408-419). With more than one top-level item, `loopPlaylistItem` is false (playlist.ts:256-261 → template-widget.ts:94), and the widget timeline **pauses** at `widget.duration()` (timeline.ts:108-113, 411-416). A member that culled the longest zone would therefore get a shorter slot *and* frozen content.

**New `packages/player/src/utils/wall-duration.ts`:**
- `wallItemDuration(json)` takes the first value that applies:
  1. a JSON duration > 0;
  2. the `display_duration ?? duration` option × 1000;
  3. the template duration: for a layout, the maximum over **all** zones (culled or not) of `wallPlaylistDuration`; for a group, the maximum of its children; for a video, `meta.duration` (video_transcoder.ex:76-89);
  4. 10000 ms.

  When the JSON duration is 0, it adds `slack` in the same way `Layer.duration()` does (layer.ts:487-491).
- `wallPlaylistDuration(playlist)` is the sum of `wallItemDuration` over its items.
- A recursion depth guard of 8 protects both.

**How it is applied in wall mode:**
- `Layer.fromJSON` passes both `duration`, which fixes `Layer._duration`, **and** `fixedDuration` to TemplateWidget. TemplateWidget sets `displayDuration` and `timeline.setDuration` (template-widget.ts:128-133). This avoids the end-of-widget pause (timeline.ts:111-113). Setting `_duration` alone is not enough.
- Zone playlists are built with the same globals, so their `playlist.duration()` is fixed. That fixes the zone loop, the seek modulo and the container override (layout.tsx:440-444, 482-484; playlist.ts:967-972, 1033-1035).
- Repeat children are never taken modulo (timeline.ts:116-121). With fixed durations, a zone's phase depends only on the item start and its own period, so it is the same on every member.

**Checks:**
- The wall cycle `D = wallPlaylistDuration(top)`, and the `WallController` asserts it.
- Members report `cycle_ms` in `wall:status`, and the dashboard flags any mismatch (player version skew).
- The dashboard lint imports the same function from `@castmill/player`.
- With no `globals.wall`, nothing changes.

## 8. Clock and sync

### 8.1 Why server time works on one LAN
- All members share one LAN and normally one uplink. Their paths to the server are nearly identical, so path asymmetry is **common-mode**: it shifts every member's offset by about the same amount, and it largely cancels in the **relative** error between members, which is the error the viewer sees.
- What remains is LAN jitter and per-device scheduling noise. **Recommend wired Ethernet for every member.** The main residual risk is a Wi-Fi member next to wired ones, because Wi-Fi adds its own asymmetric delay that the others do not share.
- Cluster nodes must run NTP, because members connected to different nodes inherit the error between the nodes. Document this in infra.

### 8.2 Server (`devices_channel.ex`)
- **Join reply:** add `server_time` and `wall` (the config, or nil). Today it is `%{orientation, heartbeat_ack: true}` (L36).
- **New `handle_in("time", %{"t" => t1})`** replies `{t: t1, s: System.system_time(:millisecond)}` and does no DB work.
  - `heartbeat` calls `mark_online` (L73-80), a DB write, so it cannot serve as a time sample.
  - Samples can still queue behind other messages in the channel mailbox. The RTT filter removes those samples.
  - Only wall members send `time`.
- **`handle_info(%{event: "wall_updated"})`** pushes `"wall"`.
- **`handle_in("wall:status")`** is sanitized like `cast_report` and broadcast to `device_updates:<id>` for the live dashboard. It is not written to the DB in the MVP.
- **`:sync_wall`**, 10 s after join, resends the config if the member's reported revision is older (the same loop as the OS `sync/1`).

### 8.3 Device `ServerClock` (`packages/device/src/classes/server-clock.ts`, new): a port of the legacy clock
**The legacy implementation** (`static/js/dooh/clock.js` in the legacy player source):
- 25 sequential samples (`SYNC_ITERATIONS`, L15) over the socket.io `timestamp` event;
- keeps the minimum-RTT sample; `offset = server + RTT/2 − local` (L65);
- persists the result in `localStorage["clock-sync"]` (L24-44);
- targets ±20 ms (L7);
- syncs only on connect (`static/js/player/socketAdapter.js:69`).

It worked, and the new clock keeps its core: min-RTT selection and the midpoint offset. It fixes three weaknesses.

| Legacy weakness | Fix |
|---|---|
| Syncs only on connect, so drift accumulates for days | **Periodic resync.** A maintenance round of 3 samples every 60 s, and a burst of 8 samples 150 ms apart on join, reconnect and when the page becomes visible. |
| An all-time min-RTT threshold: one lucky fast sample makes every later sample fail the filter, so the estimate freezes | **Sliding window** of the last 32 samples. `minRtt` is the window's minimum. A sample is dropped when `rtt > 1.5 × minRtt`, which also rejects samples caught by main-thread stalls. |
| Based on `Date.now()`, so an Android system clock change (NTP, the user, or a dead-RTC board booting in 2014) makes the offset jump | **Monotonic base** `mono() = performance.now()` (available on Chrome 38). `Date.now()` is never used for timing. |

**Estimator:**
- Per sample: `t1` = mono at send, `t4` = mono at reply, `rtt = t4 − t1`, `offset = s − (t1 + t4)/2`.
- Estimate: the median offset of the 3 lowest-RTT samples in the window. `err = minRtt/2`.
- Quality: good < 20 ms, fair < 75 ms, poor otherwise.
- `now() = mono() + offset`.

**Persistence (kept from legacy, for cold start).** `performance.now()` restarts on every page load, so a mono-based offset is meaningless after a reload. Persist the last good estimate in localStorage as `server − Date.now()`, together with `err` and the save time. On a cold start, use it as a provisional seed, rebased onto `mono()`, and only if `Date.now()` is not earlier than the save time. The first real sample replaces it with a step.

### 8.4 Continuous drift correction
| Mechanism | Rule |
|---|---|
| Offset updates | `|Δ| > 100 ms`, or no estimate yet → **step** and re-seek the timeline once. Otherwise **slew** at ≤ 2 ms/s, so content time never jumps. |
| Timeline position | In wall mode every tick **recomputes** `pos = (now() − origin) mod D` from the shared clock. It does not accumulate `position + delta` (player.ts:315-317), so stalls and timer jitter never build up. |
| Tick phase | Aligned ticks: `setTimeout(tick, res − (now() % res))`, so every tile crosses an item boundary on the same tick. This removes up to 50 ms of timer-phase skew. |
| Video | Sampled every 250 ms against the expected position (§10). |
| Resync | Bursts on join, reconnect and visibility; 3 samples every 60 s. |
| Offline | The last offset is kept. Crystal drift is about 20–50 ppm, roughly 0.1–0.2 s/h between members. After 10 min without a sample the member reports `unsynced`; with a local time source (§8.5) it never does. |

### 8.5 Optional local time source (internet outages)
- **What.** A LAN NTP/time server: a Castmill OS PC on site (configured through `castmill.conf [time]`), or the router.
  - webOS members point their SCAP NTP server setting (`ntpServerAddress`) at it.
  - Castmill OS members point their system NTP at it.
  - Legacy players have no native hook and keep using the server offset only.
- **How the clock uses it.** While the server is reachable, the ServerClock keeps server samples as its primary source, and also tracks `server − Date.now()`, because the system clock is now disciplined by the LAN source. When the server is unreachable, it switches to the system clock plus that last measured difference. Members that share the same LAN source stay aligned for the whole outage instead of drifting apart.
- **Reporting.** Each member reports `clock_source: server | local | cached | none` in `wall:status`. The editor shows a mixed or missing source as a warning.

### 8.6 Player (`packages/player`)
- **New `src/utils/clock.ts`** with a module-level `now()` (default `Date.now`) and `setClock(fn)`. Without `setClock`, nothing changes. `Date.now()` is replaced with `now()` at:
  - `player.ts:84,130,306`;
  - the `timeline.ts` basetime;
  - `layout.tsx:482`;
  - the `template-widget.ts` load make-up;
  - the `renderer.ts` transition start (≈553/561);
  - `image-carousel.tsx` and `active-pages.tsx`;
  - `format/clock.ts` (`@now`).
- **`origin`.** In synced mode today, `startTime = baseline` (L89) and the first tick is `start + (now − baseline)` (L306), so `baseline` cancels out. Add `play({synced, origin})` with `startTime = baseline − origin`. The default `origin = 0` keeps the current behaviour.
- **Strict timeline (`globals.wall.strictTimeline`).** It lives in globals, not in `play()`, so zone playlists inherit it.
  - `PlaylistClock` never holds, releases, re-skews or calls `jumpTo`. This disables `BLOCKED_ITEM_SKIP_MS = 1000` (playlist.ts:44) and the stall jump.
  - A blocked item shows black or its last frame while time moves on, then joins at the clock position.
  - The carousel and active pages stop adding wait time to their durations.
- **Nested layout timers.** `layout.tsx:482` takes the time *after* the async seek, so each zone lags by its own seek latency. Capture `requestedAt = now()` before the seek and start the timer at `offset + (now() − requestedAt)`.
- **Scroller.** `scroller.tsx` accumulates `performance.now()` deltas from mount (L246) and discards non-zero seeks before `markInitialized` (L218-220). In wall mode, compute the pixel offset from `now()` every frame with the existing time→px mapping. Otherwise tickers tear at the seams: 100 ms of skew is 10 px at 100 px/s.
- **Random motion.** Seed it from `item.id` (image.tsx:183 calls `applyMotion` without a seed).

### 8.7 Device wall mode (`wall-playback.ts`, a `WallController` owned by `Device`)
- **On a `wall` config:**
  - call `setClock(serverClock.now)`;
  - stop the 5 s programming loop and the `contentQueue`;
  - call `setWallViewport` and set `globals.wall`.
- **Playback.** Fetch the playlist through the existing `/devices/:id/playlists/:pid` route and cache. Play it **directly** with `Playlist.fromJSON` (`preloadItems = true`) and `play({loop, synced: true, origin})`. Today the device wraps it in `Layer.fromPlaylist` (device.ts:794) and calls `play({ loop: true })` (L821).
- **Effective origin:** `max(wall.origin_ms, activeCalendarEntryStart)`.
- **Audio.** Mute every member except the audio member.
- **Status.** Report `wall:status` every 30 s and on every state change: revision, offset, rtt, err, `clock_source`, item, video err p95, logical size, `cycle_ms`, `rate_ok`, state.
- **Automations are ignored.** `automationPlayback` interrupts programming (device.ts:405, 684), which would knock one tile out of sync.
- **Maintenance** stays on `runMaintenanceAction`. After a reload, the member rejoins at the computed position.
- **`wall: nil`:** call `clearViewport`, clear `globals.wall`, restore normal playback, and re-enable the programming loop and automations.

## 9. Item switches and transitions

- **Inside a playlist.** Boundaries come from the fixed offsets, the shared clock and aligned ticks. The next item is preloaded `PRELOAD_LEAD_MS = 5000` ahead (playlist.ts:59). Transitions run from `now() − at`, so a late tile enters part-way through a transition instead of shifting it.
- **Top-level spatial transitions become crossfade in wall mode** (side-scroll, flip, cube). Otherwise culled zones would slide across screens that never mounted them. Sweep-right and crossfade are kept. Zone-level transitions stay, because `clipParent` clips them to the zone (clip-parent.ts:13-38).
- **New content:**

| Trigger | `switch_at` |
|---|---|
| Playlist edit | `origin + k·D_old`: the exact first cycle boundary at least 8 s ahead. It becomes the new `origin`. If desired, round the lead-time deadline up to a whole second **before** choosing the boundary, never the boundary itself. There is no debounce and no mid-item restart; edits within one cycle coalesce. |
| Channel change, membership change, "Resync" | `now + 8 s` |
| Calendar boundary | the entry start, which every member knows in advance |

- Each push carries the new revision, `content_rev` and `switch_at`.
- **Member side:**
  - when the push arrives, prefetch the JSON and the `collectVisibleMedia` set;
  - at `switch_at − 2 s`, call `renderer.prepare` on the new first layer (mount and decode) behind the current content;
  - at `switch_at` on the synced clock, swap and apply any geometry change.

  Without the prepare step, each tile loads cold, which takes 1–3 s on Crosswalk.
- **A member that is not ready** keeps the old content and joins at the computed position once it is ready. There is no barrier, so one slow tile never stalls the others.
- **Decoder contention (webOS).** The decoder budget never releases a playing video, so if the old content holds the decoders, the incoming layer waits in `whenLoadable()` forever. The wall controller therefore watches the incoming layer's `blocked$` for `DECODER_LIMIT_ERROR_CODE`, both during `renderer.prepare` (which today silently drops a blocked prepared layer, renderer.ts:331-341) and after `switch_at`. On such a block the member does not keep the old content. At `switch_at`, or at once if the block appears later, it unmounts the outgoing layer, which disposes its videos and releases their decoders, and shows black. It then mounts the new layer and joins at the computed position once its videos are loadable (§13). Any other reason the layer is not ready, such as a slow download, still keeps the old content.

## 10. Video sync (`widgets/template/video.tsx`, wall mode)

- **Expected position:** derive video-local elapsed time from the shared clock, traversing each enclosing playlist/layout's fixed item offsets and zone cycle modulo, then the video's timeline offset and repeat behavior. Do not use time since the top-level item start as the video position. For a looping video of duration `V`, `exp = elapsed mod V`; for example, 12 s into a 10 s video loop is 2 s even inside a 30 s layout.
- **Start.** `play(offset)` sets `currentTime`, then calls `play()` (video.tsx:296-310), and the first frame appears 50–500 ms later. Start at `exp + startLatencyEMA`. The EMA starts at 150 ms and is learned from `play` → `playing` and `seeking` → `seeked`. Wrap latency-compensated targets modulo `V` for looping video.
- **Loop.** Sample every 250 ms. For looping video, compare `currentTime·1000` and `exp` using the signed shortest circular difference in `[-V/2, V/2)`; otherwise use their linear difference. Use the median of the last 5 samples. Seek targets including `seekLatencyEMA` are wrapped modulo `V`.
- **Non-looping video.** Clamp expected and latency-compensated positions to the playable duration. At the end, hold the last frame until the enclosing slot ends and stop drift correction rather than repeatedly seeking past the media end.

| \|err\| | MVP (seek only) | Phase 2 (rate available) |
|---|---|---|
| < 20 ms | nothing | `rate = 1` (dead band) |
| 20–150 ms | nothing | `rate = 1 − clamp(err/2000, ±0.05)` |
| ≥ 150 ms (Electron / Castmill OS / modern Android) | seek to `exp + seekLatencyEMA`, at most once per 10 s | rate up to 400 ms, seek above |
| ≥ 500 ms (webOS, via `createVideoPlaybackController`, video.tsx:235) | seek, at most once per 30 s | rate only after a hardware test |
| ≥ 500 ms (legacy Crosswalk / legacy webOS) | seek, at most once per 30 s | none |

- **Rate detection (Phase 2)**, once per session: set the rate to 1.03 for 2 s and check that `currentTime` advanced about 3 % faster. Report `rate_ok`. Nothing in `packages/player/src` uses `playbackRate` today. Use rVFC sampling where it is available.
- **No fit option exists.** `size` is resolved (video.tsx:104) but never applied: `<video>` is 100 % width and height with `display:block` (video.tsx:192-200, 466-469). Content should be designed at the canvas aspect.
- Delete the dead `widgets/video.ts` "VideoWall" stub. It is not exported and has a units bug.

## 11. Non-deterministic widgets and lint

| Class | Widgets | Handling |
|---|---|---|
| Wall-safe | image, video, text, QR, static templates, layouts with fixed-duration zones, opacity and GSAP transitions | full sync |
| Safe in wall mode | scroller (time-mapped), carousel and active pages (no wait inflation), paginated list (same canvas), seeded motion, `@now` (injected clock) | fixed by the changes above |
| Data widgets (RSS, weather, social) | refresh only at item start, never during the item; tiles can disagree only right after the source updates | Phase 2: send `data_at` with `switch_at` so every member requests the same data version |
| Not wall-safe | web pages and iframes, streams, interactive widgets | allowed with a warning; never blocked |

**Lint** (warnings, not blocks). The server-side `VideoWalls.lint(channel)` returns `[{item_id, reason}]`. The per-member checks run in the dashboard with the same player helpers.
- **Dynamic duration:** a dynamic-duration widget (scroller, paginated list, carousel) that falls back to the 10 s default. It stays in sync; only its content is cut.
- **Video length:** a video whose length differs from the item duration by more than 100 ms.
- **Unsafe widget:** see the table above.
- **Too many videos:** the **peak number of concurrently loaded videos per member** exceeds the member's reported `max_videos` (device_controller.ex:47, webos-player/src/shared/hardware-capabilities.ts:9-13, CastmillPlugin.java:309). The count includes each zone's current video, that zone playlist's preloaded next video (`preloadItems`, playlist.ts:251, 481-488) and the top-level `PRELOAD_LEAD_MS` preload. One member can hold three videos at once.
- **Slivers:** a zone covers less than 1 % of a screen. Suggest "fit zones to screens".
- **Audio:** the audio member sees no video zone, so the wall would play silent.
- **Aspect:** a full-canvas media's aspect differs from the canvas aspect by more than 1 %. Suggest designing content at `canvas_w × canvas_h`.

## 12. Media tiles (when they are worth it)

- **Facts.**
  - Devices bind the `poster` rendition (`target: 'poster'`, device.ts:524-531).
  - The poster is capped at about 2.1 MP and 1920 px (video_transcoder.ex:12-15, 294-316).
  - The poster is mod-16 scaled (L316), so a 1920×1080 source becomes **1920×1072**.
  - The original upload is temp-only (upload_controller.ex:182-189).
  - A 2×1 wall of 1080p screens therefore shows about 960 source px per 1920 screen px.

| Case | Choice |
|---|---|
| Video inside one member (a zone) | Culled elsewhere (§6). Never a tile. |
| Spanning video on Electron, Castmill OS, modern Android | Runtime crop of the poster. A 1080p decode is the normal player load. |
| Spanning video on webOS or Crosswalk, **when Phase 0 shows the hardware plane ignores the offset or clip** | **Tile** (the poster cropped per member). The `<video>` then lies entirely inside the screen, with no oversized element at a negative offset. This is the cheapest fix and needs no SCAP. |
| Source sharper than the poster, and visible source px per member < 0.75 × member px | Sharp tile from a kept `master` (Phase 3, opt-in; existing media must be re-uploaded). |

**Mechanics (Phase 2 only if Phase 0 fails on webOS or Crosswalk):**
- **Table.** `media_tiles(media_id, source_file_id, spec_hash, crop px, out px, file_id, status)`, kept out of `files_medias`. Tile storage counts toward quotas the same way `Feeds.Media` does (quotas.ex:322, 351).
- **Encoding.** One `split`/`crop` ffmpeg pass per (media, wall), with its own arguments rather than `ffmpeg_args`, because `-vf scale` (L315-316) cannot share a stream with a crop `-filter_complex`.
  - Crop and encoded output sizes are even and never upscaled; the member's viewport can still scale the resulting tile to its screen (§6).
  - Use `-fps_mode passthrough` and preserve the source audio stream, when present, in every tile with its timestamps aligned to video. The selected audio member can then play its tile's audio; the others remain muted (§8.7). Forcing CFR would shift frame timing relative to audio. Keyframe alignment is unnecessary, because each member seeks its own file.
  - Planner math uses the ffprobe dimensions of the **poster file**, stored in `files.meta`. Using the source's dimensions would put tiles about 0.75 % off, roughly 4–8 px at the seams on a 2× canvas.
  - A tile is rejected if its duration differs from `meta.duration` by more than 1 frame.
- **Reconcile** is enqueued from the transcode **completion listener** (not `handle_process_result`, which only returns a value: video_transcoder.ex:234-247), and on wall save, playlist save and channel-entry changes.
- **Delivery:**
  - tiles belong to a **video occurrence**, not to a media. One media can appear full-canvas, in a member-local zone and in several spanning zones, and each occurrence needs its own crop, or none. The occurrence key is `globals.wall.path` (§6.1, §6.3) plus the video component's name path inside its template. The server planner builds the same key with the same `fitContain`/`zoneBox` helpers;
  - the member's `wall` config carries `tiles: {occurrenceKey: {posterUri, geom_rev, uri, crop: {x, y, w, h}}}`. `crop` is in fractions of the poster frame. `geom_rev` hashes the wall geometry, the member rect, the occurrence's box and the video's displayed rect `V` inside that box. `spec_hash` in `media_tiles` covers the same inputs;
  - only spanning occurrences with a known box get an entry. An occurrence whose box lies inside one member, or whose box is undefined (§6.3 rules 2-3), is never tiled, even when the same media is tiled elsewhere. The lint flags an undefined-box spanning video on tiers that need tiles;
  - in wall mode, `video.tsx` builds its occurrence key and looks it up. It uses the tile only if `posterUri` equals its resolved URL and `geom_rev` matches its current geometry. Otherwise it plays the poster with the runtime crop and, on a tier that needs tiles, reports the member `degraded` (tile missing). A hit places the tile absolutely at `V.x + crop.x·V.w`, … with `object-fit: fill`, which works on Chrome 38. Each occurrence still loads one `<video>`, so the decoder count in §11 does not change;
  - playlist JSON stays byte-identical across members. No capability gate is needed (old players never get a `wall` config) and no template migration;
  - `content_rev` includes `tiles_rev`, and swaps happen only at a cycle boundary.

## 13. Failure handling

| Failure | Behaviour |
|---|---|
| Member offline or rebooting | The other tiles keep playing, and the wall shows as degraded. On rejoin: cached config, clock burst, join at the computed position. |
| Server unreachable, LAN up | With a local time source: the wall stays synchronized on the disciplined system clock. Without one: each tile runs on its last offset (about 0.1–0.2 s/h of relative drift) from the offline cache, and reports `unsynced` after 10 min. |
| Cold start offline | Seed from the persisted offset (§8.3) if `Date.now()` is plausible, or from the local time source. Otherwise play the cached content unsynced and flagged. Step and re-seek on the first sample. |
| Poor clock quality (`err > 50 ms`) | Reported per member, with an editor warning. Usually a Wi-Fi member among wired ones; recommend Ethernet. |
| Clock step > 100 ms | One re-seek of all layers. |
| Content not ready at `switch_at` | That tile keeps the old content and joins mid-item. Exception: if the decoder budget blocks the incoming layer (before or after `switch_at`), the tile releases the old content (at `switch_at`, or at once if later), shows black, and joins once the videos are loadable (§9). |
| webOS decoder budget (2 videos) | No skip: black until loadable, then seek to `exp`. The lint warns beforehand. |
| Crosswalk main-thread stall (0.5–2.9 s) | Ticks recompute from the clock; the next seek corrects video. |
| Stale content on a member | `content_rev` mismatch: refetch, otherwise report `stale`. |
| Player version skew | `cycle_ms` mismatch flagged in the dashboard. |
| Member reports a different logical size | Wall flagged degraded ("needs review"); no silent recompute. |
| Channel deleted | `channel_id` becomes nil, the wall goes idle (black) and the dashboard shows an error. |
| Device deleted | Cascade on `video_wall_devices`; `audio_device_id` falls back to the default member if it pointed at this device. The wall is degraded and asks for a replacement. |
| Device moved to another org | No cascade runs, because only `devices.organization_id` changes. When `organization_id` changes, `Devices.update_device` detaches explicitly in one transaction. It locks the device row `FOR UPDATE`. If the device is a wall member, it also locks the wall row `FOR UPDATE`, deletes the device's `video_wall_devices` row, resets `audio_device_id` to the default member if it pointed at this device, and bumps `revision`. It then deletes all of the device's `devices_channels` rows (every channel belongs to the old org) and updates the device. The wall save takes the same device-row locks before validating orgs, so a concurrent save cannot re-add the device. After commit, the device gets `wall: nil`, the remaining members get the new config on their `devices:<id>` topics, and the wall is degraded and asks for a replacement. Old channels then no longer grant playlist access (`has_access_to_playlist`). |

## 14. Expected accuracy per platform

Steady state, p95 between screens; these are estimates until measured in Phase 0. All assume wired members on one LAN.

| Platform | Clock | Video correction | Expected seam skew | Support |
|---|---|---|---|---|
| Castmill OS single PC (existing OS wall) | one renderer | n/a | ≤ 1 refresh (outputs not genlocked) | Still the best option when one PC can drive every screen |
| Electron / Castmill OS members | `performance.now` + server offset (+ local source) | seek (MVP), rate (P2) | MVP 1–3 frames (≤ 50 ms); P2 1–2 frames (≤ 35 ms) | Full |
| Android Capacitor, modern WebView | same | same | MVP ≤ 60 ms; P2 ≤ 40 ms | Full |
| Android Capacitor, old WebView | same | seek only | 50–250 ms | Supported, with a warning |
| webOS native 4.x+ | same; SCAP NTP to a local source optional | seek ≥ 500 ms / 30 s | 50–150 ms; spikes on decoder blocks | Beta; prefer items of 2–4 min |
| webOS 3.x, legacy webOS adapter | same; must start online | start-aligned + gross seek | 100–500 ms | "Start-aligned only" |
| Legacy Android 5.1 / Crosswalk | server offset only (RTC unreliable) | start-aligned + gross seek | 100–500 ms, with multi-second spikes that recover | Slow-moving content only; warning |
| Mixed wall | — | — | the worst member | Allowed, with a warning |

**Limits to state honestly:**
- No multi-player tier is genlocked. Panels add 20–100 ms of their own processing delay that software cannot measure. `trim_ms`, set from the filmed pattern, is the only fix.
- Clock error between members comes from LAN jitter. A Wi-Fi member can add tens of ms.
- Fast horizontal motion across a seam will show tears on webOS and legacy players.
- Video sharpness is capped by the poster (about 1080p across the whole canvas) until sharp tiles in Phase 3.

## 15. Code touch points

- **Backend** (`packages/castmill`):
  - a new migration, schemas `lib/castmill/video_walls/*`, context `lib/castmill/video_walls.ex`, and `lib/castmill/wall_geometry.ex` (pure; `os_displays.ex` keeps its own grid);
  - `lib/castmill_web/channels/devices_channel.ex`: the join reply, `time`, the `wall` push, `wall:status` and `:sync_wall`;
  - `lib/castmill/devices.ex`: the add/remove_channel guard, and the detach transaction in `update_device` when `organization_id` changes (§13);
  - `lib/castmill_web/controllers/resource_controller.ex`: channel-entry broadcasts and the wall bump;
  - `lib/castmill_web/controllers/playlist_controller.ex`: a wall bump (with `switch_at`) instead of `playlist_updated` for members;
  - a new `video_walls_controller.ex` plus routes in `router.ex`;
  - ExUnit tests for geometry (overlap, aspect, density, k cap, normalization);
  - Phase 2+: `media_tiles`, a tile worker, and a hook in the transcoder completion listener.
- **Device** (`packages/device/src`):
  - new `classes/server-clock.ts` and `classes/wall-playback.ts`;
  - `classes/device.ts`: `setWall`, the direct playlist path, automations off, `getPlaylistAt(serverNow)`;
  - `classes/control-connection.ts`: request/reply timing;
  - the logical-resolution report field;
  - `interfaces/*`: wall config types;
  - an Identify overlay (English only).
- **Player** (`packages/player/src`):
  - new `utils/clock.ts` and `utils/wall-duration.ts`;
  - `interfaces/player-globals.interface.ts` (`wall`);
  - `player.ts`: `origin`, aligned ticks, position recomputed from the clock;
  - `playlist.ts`: strict timeline from `globals.wall`;
  - `renderer.ts`: `setWallViewport` and `clearViewport`, `now()` in transitions, dead branch removed;
  - `transitions/clip-parent.ts`: `restoreParent` fix;
  - `layer.ts`: `fitContain`, widget box, `fixedDuration`;
  - `widgets/template/layout-utils.ts`: `fitContain`, `zoneBox`, `overlaps`;
  - `widgets/template/layout.tsx`: zone rects, `CulledZone`, overflow, no JSON-only playlists, timer fix;
  - `widgets/template/template-widget.ts`: `fixedDuration` and `regionBox`;
  - `widgets/template/{timeline.ts, video.tsx, scroller.tsx, image-carousel.tsx, active-pages.tsx, image.tsx}`;
  - `format/clock.ts`;
  - `collectVisibleMedia` exported from `index.ts`;
  - delete `widgets/video.ts`.
- **Platforms.** There are no new native APIs in the MVP.
  - `webos-player` goes through its existing `createVideoPlaybackController`.
  - Rebuild `@castmill/device` before `legacy-adapter-player`, then run `test:webos-coverage` in both webOS workspaces.
  - Local time source: SCAP `ntpServerAddress` and `castmill.conf [time]`.
  - Phase 3: SCAP `Video.setVideoSize`.
- **Dashboard / ui-common:**
  - ui-common `RectLayoutEditor` and `GridPlacementEditor`;
  - devices addon: the Video walls list, drawer, grid modal, status and lint view, `devices.service.ts`, and the device badge;
  - `videoWalls.*` keys in the 9 locale files.
- **Docs:** a new `agents/systems/VIDEO-WALLS.md`; culling in `agents/systems/LAYOUT-WIDGETS.md`; cross-links to `CASTMILL-OS.md` and `LEGACY-PLAYER-COMPATIBILITY.md`; a row in the AGENTS.md table.

## 16. Phased plan

**Phase 0: spike (about 1 week), ending in go/no-go gates**
- **Build:** the `time` handler, `ServerClock`, `clock.ts` + `origin`, and a canvas-spanning test pattern (a moving bar crossing seams plus a millisecond counter) on a hard-coded `setWallViewport`.
- **Film it at 240 fps** on Electron, modern Android, webOS 4, webOS 3 / legacy, and Crosswalk. Use wired members, plus one Wi-Fi member to measure that risk.
- **Gates:**
  - a spanning `<video>` under the scaled `setWallViewport` on webOS 3/4 and Crosswalk: is the hardware plane scaled, offset and clipped? The answer decides between runtime crop and tiles for those tiers; test the outer scale on all MVP tiers;
  - memory at 2×1 and 2×2;
  - the measured `err_ms`;
  - analytic zone boxes match `getBoundingClientRect` within 1 px;
  - a 2×4 wall with one video per zone keeps each member at 1 decoder (2 during preloads);
  - the transform-scale test for MVP cap/density variation and Phase 2 mixed density;
  - the `ws://` LAN reachability check from https pages (information only).
- **Ship now,** because both are useful on their own: the channel-entry push and `getPlaylistAt(serverNow)`.

**Phase 1: MVP** (target: Electron, Castmill OS, Android; others allowed with tier labels)
- **Backend:** tables, context and REST; mm geometry with `WallGeometry` and equal density only; the logical-resolution report; the `devices_channels` takeover; the `wall` push and join field; `:sync_wall`; `content_rev`; cycle-boundary switches.
- **Editor:** `RectLayoutEditor`, the grid shortcut with `GridPlacementEditor`, "Create layout for this wall", Identify, live status (not persisted), and per-member lint (`max_videos`, slivers, audio, aspect, dynamic durations, video length).
- **Player:**
  - `setWallViewport`, `clearViewport` and the `restoreParent` fix;
  - zone culling and `wall-duration` with `fixedDuration`;
  - strict timeline in globals, aligned ticks, the position recomputed from the clock;
  - the layout-timer fix, the time-mapped scroller, seeded motion and `@now`;
  - top-level transitions mapped to crossfade.
- **Device:** `ServerClock` (periodic resync, sliding window, mono base, persisted seed); `WallController` with direct playback; `collectVisibleMedia` prefetch; first-layer prepare before `switch_at`; mute; automations off.
- **Video:** start-latency compensation and seek-only correction.
- **CI:** a Playwright harness with 4 pages, injected clock offsets (±10 s) and asymmetric jitter (20–200 ms). It decodes the timecode from screenshots and asserts p95.
- **Regression cases:** item reorder/edit, widget-config edit and nested zone-playlist edit each change `content_rev`; unchanged snapshots hash identically. Check capped 5×3 UHD geometry and 2 % density variation fill every logical screen without changing inner layout; fractional-second cycles switch on exact boundaries; nested looping videos and compensated seeks wrap correctly, while non-looping videos hold at end.

**Phase 2: accuracy and resilience**
- **Accuracy:**
  - `playbackRate` correction with detection, and rVFC sampling where available;
  - the webOS rate test on hardware;
  - the `trim_ms` UI, driven by the test pattern.
- **Resilience:** the optional local time source (SCAP `ntpServerAddress`, `castmill.conf [time]`, `clock_source` reporting).
- **Content:** `data_at` alignment for data widgets; larger mixed-density differences, Full tier only.
- **Poster crop tiles:** only if Phase 0 failed on webOS or Crosswalk; otherwise skip. Test an all-tiled wall with and without source audio: only the selected member is audible and tile audio stays synchronized.
- **Product:** wall status history, a "degraded" automation event, a `:video_walls` quota, `teams_video_walls`.

**Phase 3: reach and quality (only on demand)**
- A `master` rendition and sharp tiles.
- SCAP `Video.setVideoSize` / LG `setTileInfo`.
- Castmill OS multi-output PCs as members spanning several rects.
- Peer-to-peer LAN sync, only if measurements show the server and local clock are not enough.

## 17. Decisions (with recommended answers)

1. **Separate resource, or an extension of the OS wall?** A separate resource, sharing the editor components. Steer one-PC installs to the OS wall in the docs.
2. **What happens to a member's channels?** They are replaced while it is in the wall, with a warning before saving. When it leaves, it has no channels (MVP). Restoring a snapshot can come later.
3. **When do playlist edits take effect?** At the next cycle boundary at least 8 s ahead, not immediately and not with a restart.
4. **Mixed hardware?** Allowed with a warning; accuracy is the worst member's. **Identical pixel density (within 2 %) is required in the MVP.** Panel sizes and positions are free.
5. **Legacy Android and legacy webOS?** Supported, labelled "start-aligned only", and recommended for slow-moving content. Not a release target where sync is critical.
6. **Offline cold start without a sample?** Play cached content (seeded or unsynced, and flagged) rather than show black.
7. **Audio?** One chosen member (default: top-left); the others are muted.
8. **Automations on members?** Off in the MVP; wall-level automations later.
9. **Maximum size?** 16 members. There is no physical per-side or bezel limit; the 16384 px per-side canvas cap depends on pixel density and can apply well below 10 m (§3). The member limit may be lower on legacy hardware after Phase 0.
10. **Tiles?** Only as the webOS/Crosswalk fallback (Phase 2, if Phase 0 fails), or for sharpness from a master (Phase 3, opt-in, N× storage).
11. **Permissions?** Devices `show` to view a wall, and `update` on every member to change it. Team-scoped walls in Phase 2.
12. **Local time source?** Optional (Phase 2). Recommended for sites where the wall must stay synchronized through internet outages, together with wired Ethernet for all members.
13. **Peer-to-peer LAN sync?** Out of scope; reconsider in Phase 3 only if measurements demand it.

## 18. Risks

- **Video plane and memory.** The webOS and Crosswalk video plane may ignore the CSS crop, and the enlarged canvas may exhaust memory. This could force poster tiles or a smaller maximum wall on those players. Phase 0 settles it.
- **A second playback path inside `Device`.** Bypassing `contentQueue` and `Layer.fromPlaylist` duplicates part of the lifecycle (idle effect, retirement, maintenance). Keep `WallController` small and test both paths.
- **Strict timeline and culling must never leak into normal playback.** Everything is gated on `globals.wall`, and the existing specs (`layout-duration.spec.ts`, `playlist-transitions.spec.ts`) must pass unchanged.
- **Seek fragility on webOS** (metadata reloads, 2 s stall recovery, the two-decoder budget). Use conservative thresholds; `playbackRate` support is unknown.
- **Panel latency and Wi-Fi.** These can exceed everything the software corrects. Mitigate with `trim_ms`, per-member quality and `clock_source` reporting, and a recommendation of wired Ethernet with identical panels.
- **Content authors** may put dynamic-duration items, iframes or live data in wall channels. The lint warns but does not block, so expect support questions.
- **Expectations.** Customers may expect BrightSign-style frame-locked sync. Publish the accuracy table, and keep the Castmill OS single-PC wall as the answer for frame-level seams.

# Player Package - Agent Documentation

## Overview

The `@castmill/player` package is the core media player logic for the Castmill Digital Signage Platform. It handles playlist playback, widget rendering, and timeline management.

## Playback health and recovery

The debug overlay refreshes at most once a second per playlist. Each active
layout area owns its own summary: item/skip/restart counts over the lifetime
of the playlist instance, seek/show/transition state and peak timings, largest
clock tick gap, and the rendered subtree's DOM, video and image counts.
Active-only lists and photo carousels show their current position, wait or
transition state, and mounted/prepared counts. These are resource proxies, not
memory figures, and include preloads where present.

Device playback retries an item from its beginning in its own renderer after
45 seconds of stalled seek/show or page readiness, or after the expected
transition duration plus five seconds of grace. It can also retry playback
that did not complete within five seconds of the end of its slot. A retry
cancels the original subscriptions, but keeps the last visible layer mounted
until the replacement is ready. If the stalled item is itself visible, the
watchdog builds a fresh layer rather than reusing its pending widget work.
Only the affected zone's clock waits during
retry preparation, so a slow retry cannot consume the item's slot. There are
at least two minutes between retries of the same live playlist, even when an
earlier attempt never became ready. Preview playback does not retry. Existing decoder block/skip
behavior takes precedence. A stopped JavaScript event loop cannot recover
itself; a delayed watchdog callback is not itself treated as a stall.

For a three-zone broker-widget soak on Android, enable the overlay in the
playback frame with `castmillDebugOverlay(true)`. Record the zone and page/photo
index when movement slows and compare the peak tick gap, preparation/transition
time, and mounted/prepared counts with the first few cycles. Collect Android
PSS, native heap and EGL totals periodically with `adb shell dumpsys meminfo
<package>`, and compare with a second run with the overlay off. Rising retained
memory across repeated cycles is more useful than a single high sample. Check
the device Events tab for `playlist-stall-restart` and its playlist/item context.

## Key Components

### Timeline System (`src/widgets/template/timeline.ts`)

The Timeline class manages the temporal coordination of widget animations and content playback.

#### Timeline Items

Each timeline item has:
- `start`: When the item begins (in milliseconds)
- `duration`: How long the item plays
- `repeat`: Whether the item repeats indefinitely
- `child`: The child timeline or component to control

#### Duration Calculation

**Important**: Repeat items with explicit duration DO contribute to total duration (one loop cycle). Repeat items without explicit duration are excluded.

```typescript
duration() {
  // For repeat items, only count them if they have an explicit duration
  // (representing one loop cycle). Repeat items without duration play indefinitely.
  const itemsDuration = this.items.reduce(
    (acc, item) => {
      if (item.repeat) {
        if (item.duration) {
          return Math.max(acc, item.start + item.duration);
        }
        return acc; // Skip repeat items without explicit duration
      }
      return Math.max(acc, item.start + (item.duration || this.childDuration(item)));
    },
    0
  );
  // ...
}
```

This design allows:
- Scrollers with explicit loop duration to define the playlist duration correctly
- Background scrollers without duration to run without extending playlist duration
- Paginated content to define the actual duration
- Proper calculation of playlist total runtime

### Template Value Formatting

Bindings `fmt`, `list` and `first` (`widgets/template/binding.ts`, formatters in `widgets/template/format/`)
format raw integration data on the player: numbers, dates (bundled locale tables for the nine dashboard
languages; ISO strings parsed by hand for Chrome 38), list filtering/sorting/limiting. `@now` is a reactive
clock that re-evaluates dependent options every minute. The playlist JSON carries `locale` (organization
display locale), copied into `PlayerGlobals.locale`. The server validates the same grammar
(`Castmill.Widgets.TemplateBindings`); both suites share `packages/player/tests/fixtures/fmt-grammar.json`.
See `agents/systems/TEMPLATE-VALUE-FORMATTING.md`.

### Template Components

Template components (`layout.tsx`, `text.tsx`, `animation.tsx`, `image-carousel.tsx`) create
timeline items with `start: 0` to allow parallel playback rather than sequential stacking.

`image-carousel` resolves its image URLs in order and assigns all backgrounds
up front, keeping them assigned across transitions so the browser can load
incoming images early. Both regular images and carousel photos wait up to five
seconds for cache resolution before trying the original URL. The cache can
finish in the background; a late result does not replace the displayed image.
A photo that fails to load or decode (including the 30-second load timeout)
blocks the widget, so multi-item playlists skip it, and is retried after 5
seconds, doubling up to 60 seconds. The block clears when a retry succeeds.
Without the retry a single-item playlist would stay blank indefinitely.
`opts.transition` is `"slide"` (default) or `"fade"`. The playlist editor sets
`PlayerGlobals.freezePreviewDuringLoad` to wait up to five seconds for image
loads and keep a paused preview at its requested position. Playlist previews
use a callback so loading-time compensation resumes if playback starts.
Device playback does
not wait for image preloading; a very slow or failed image may therefore be
unavailable at its scheduled transition.

`motion.ts` provides generic screensaver motion (zoom, pan, Ken Burns, random)
as a decorative GSAP timeline item (`applyMotion`): decorative items
(`TimelineItem.decorative`) play with the content but never count towards
`Timeline.duration()`, so motion cannot shorten or lengthen a playlist slot.
Motion is linear and lasts 1.5x the display time; as a `coast` item it keeps
running when playback ends (`Timeline.pause({ coast: true })` from
`TimelineWidget`'s play teardown, or a wrap) until the next seek/play/stop, so
it keeps moving while the layer transitions out; unload seeks and stops it. The `image` component uses it for
`opts.motion`, animating an inner `data-motion` layer clipped by the component;
without `motion` the image DOM is unchanged. The system Image widget exposes a
`motion` on/off switch (`true` = random effect per item) shown only while
`autozoom` is on (migrations `20261129100000_add_motion_to_image_widget.exs`
and `20261202100000_make_image_motion_a_switch.exs`). Only transforms are animated
(Chrome 38 safe). Tests: `tests/motion.spec.ts`.

An `image` with `opts.optional: true` reports ready immediately and loads in the
background. When it can't be loaded (e.g. an untrusted HTTPS certificate on an
old device) the component turns transparent, showing what the template draws
behind it, and its URL is skipped until the player reloads. Players that predate
the option block and retry as for any image.

The playlist editor measures dynamic item durations using a separate offscreen
playlist. Measurements are hints for uninitialized preview widgets; their actual
runtime duration supersedes the hint once loaded. Priming must not seek or reset
the visible player, including while the user is playing or seeking.

### Resource Authentication

`ResourceManager` sends the device token only to `authOrigins` (the device passes
its API base URL). External hosts, such as listing image servers, receive no
`Authorization` header, which also avoids CORS preflights there. They must still
send `Access-Control-Allow-Origin` for their media to be cached.

### Optional Video Playback Controller

`PlayerGlobals.createVideoPlaybackController(video, { reportError })` creates a
separate `VideoPlaybackController` for each resolved video element. Device options
forward the same factory through scheduled playlists, including nested layouts.
Without a factory, the shared component uses its normal HTML video behavior.

Controllers implement synchronous `seek(offsetMs)`, `play(offsetMs)`, `pause()`,
and `dispose()` entry points. Offsets are milliseconds. A controller owns any
asynchronous preparation, must report failures and handle rejections, and must
cancel stale seeks/playback on a newer request, pause, or disposal. Seek alone
must not start playback. The shared component still owns cache resolution, initial
readiness, duration, muting, DOM rendering, and timeline registration. The
factory context provides `refreshMedia()` for controllers that can identify a
stale local source; the optional `recoverMedia()` method allows the component
to retry an initial load once. A WebOS-specific metadata fallback prevents
readiness from waiting indefinitely for `canplaythrough`.

Platform selection and decoder workarounds belong in the integrating platform
package, not in shared URL checks or rendering-target branches. The legacy WebOS
adapter is one such integration. Rendered hook/default-behavior tests run in
`legacy-adapter-player/src/components/video-playback.test.tsx` using its existing
Solid/Vitest harness; controller tests live alongside the adapter implementation.

### Playlist Transitions (`src/transitions/playlist-transition.ts`)

A playlist can animate between consecutive items. The setting is stored in
`playlist.settings.transition = { type, duration }` (validated by
`Castmill.Resources.Playlist.changeset`) with `type` `none | crossfade |
sweep-right | side-scroll | flip | cube` and `duration` preset `short | medium | long` (500/1000/2000 ms,
`PLAYLIST_TRANSITION_DURATION_MS`). Presets, not milliseconds, are stored so
players can tune them. Missing or unknown values mean no transition. The
`target` global only picks the media file variant (devices use `poster`), so
it never disables transitions.

Each item can override the transition *into* it (from the previous item; the
first item's override applies when the playlist loops, a single item's when it
repeats). `playlist_items.transition_opts` is exposed as the item field
`transition` (`Castmill.Resources.PlaylistTransition` validates both
settings), patched through `PATCH .../playlists/:id/items/:item_id` with
`options.transition` (`null` restores the playlist default). The player maps it
with `resolveItemTransition` to `Layer.transition`: `undefined` inherits,
`null` (`type: "none"`) cuts. `Playlist.transitionInto(layer)` resolves the
boundary; unlike the removed legacy layer transitions it never changes
durations. In the dashboard, `ItemTransition` (playlists addon) renders the
tab on each item card and its in-place popover. When a playlist update
changes `settings`, `ResourceController.update` calls
`PlaylistController.notify_devices_of_playlist_update`, so devices playing the
playlist (or a layout that contains it) refetch it; renames do not notify.

- **Timing**: slot and playlist durations never change. The transition runs
  over the first `T` ms of the incoming slot while the outgoing item stays
  frozen (videos hold their last frame). `clampTransitionDuration` limits `T`
  to half of each slot and cuts below 100 ms. A late incoming layer starts the
  transition part way (`elapsed`), or cuts when it would already have ended.
- **Preloading**: `Playlist.playMonitoredItem` calls `Renderer.prepare(next)`
  once `max(PRELOAD_LEAD_MS, 2·T)` remain in the slot. The layer is appended
  hidden and seeked/shown without playing, and `Renderer.play` reuses it at the
  boundary. A prepare request waits while a transition runs or another layer is
  loading, so at most two layers (two video decoders) are mounted. A prepared
  layer that reports `blocked$` is dropped and loaded again normally.
  Playlists from `Playlist.fromJSON` (`preloadItems`) also preload the next
  item with transition `none` and cut to it; the device content queue
  (`new Playlist`, whole playlists) never preloads.
- **Cuts without a black frame**: on a cut (`none`, or a transition that got
  ready too late) `Renderer.cut` makes the incoming layer visible underneath
  and keeps the outgoing layer on top, painted with the backdrop so its
  letterbox hides the incoming one, until `whenPainted`
  (`utils/when-painted.ts`) reports that the incoming images have loaded,
  its videos present moving frames (`requestVideoFrameCallback`, or
  `timeupdate` with an advancing `currentTime` on Chrome 38) and two
  animation frames passed, capped at `PAINT_HOLD_MAX_MS` (1 s). Playing,
  showing, clearing or blanking another layer releases the held layer first,
  and preparing waits for it, so at most two layers are mounted. The debug
  overlay shows the last hold as `hold <ms>`. `Renderer.show()` (seek/scrub)
  still swaps at once.
- **One at a time**: the renderer owns a single `activeTransition`. Playing
  another layer, `show()`, `clear()`, `blank()` or a stall reset finishes it
  first (counted as `forced`); a deadline of `T + TRANSITION_DEADLINE_GRACE_MS`
  ends a transition whose animation never completes. The renderer owns the
  subscription, so it survives the Player's loop-boundary restart.
  `Renderer.show()` (seek/scrub) always cuts.
- **Wrap and single items**: with `loop`, the last item transitions into the
  first. Devices keep a single channel layer looping while the calendar still
  points at the same playlist (`Device.isOnlyQueuedContent`), so the inner
  playlist's last→first transition is never cut by the outer content queue
  swapping in a second copy of the playlist. Changed content is queued behind
  it; once playback enters the newer layer, `Device.retireFinishedProgramming`
  removes the finished layers (`Renderer.discard` unmounts a preloaded one)
  and restarts the player at the same position, so the queue drains back to
  one layer. Looping `Player.play` reads offsets and the loop length live and
  only restarts at a wrap when layers were added or removed: a restart
  re-seeks the layers, and a layout layer's seek shows its inner playlist's
  first item with a cut (finite playback still restarts when item durations
  change). A single item alternates with a twin from `Layer.clone()` (the
  `retryFactory`), so it transitions into itself every loop; `endOnWrap` ends
  its slot when the clock wraps. Layers that can't be cloned keep looping
  without a transition. Without a transition, a single item still loops inside
  its widget (`loopPlaylistItem`) and nothing is preloaded.
- **Animations** (cheapest first): `SweepRight` (the outgoing layer on top
  moves `xPercent` 0→100 with `force3D`), `SideScroll` (push: outgoing
  `xPercent` 0→-100, incoming 100→0), `CrossFade` (incoming fades in on top)
  and `Flip` (3D `rotationY` with a size-relative perspective on the parent,
  in two halves: the outgoing layer turns to 90° and is hidden, then the
  incoming layer is shown at -90° and turns to 0°. Videos ignore an
  ancestor's `backface-visibility`, so the layers are hidden explicitly with
  opacity; `visibility` would make slow players paint the incoming layer at
  the midpoint and pause edge-on), and `Cube` (both layers turn
  `rotationX` by 90° together about a `transformOrigin` half the area's
  height behind the screen: the outgoing layer turns up and away while the
  incoming one rises from the bottom. Layers are drawn in stacking order,
  not by depth, so a face is hidden with opacity while it shows its back:
  the outgoing face becomes the top face seen from below, the incoming one
  starts as the bottom face seen from above. `cubeFaceLimit` gives the angle,
  `acos(h / (2·perspective + h))`, and the opacity switches sit on the
  timeline so seeking works. Both layers are 3D at once, about as costly as
  `Flip`). Moving
  transitions clip the parent
  (`clip-parent.ts`). Sweep right is not mirrored in RTL.
- **Letterbox**: `GsapTransition.init` paints both layers with the first opaque
  background colour behind the playlist (`findBackdrop`, default black), so an
  item's letterbox moves or fades with it instead of uncovering the other item.
  It is skipped when a background image is behind the playlist; then
  `CrossFade` also fades the outgoing layer out. With a backdrop, the outgoing
  layer stays opaque, avoiding a dip to black. `GsapTransition.reset()`
  restores the layers' and parent's inline styles.
- **Debug overlay**: `describeDebugTransition` returns a bold
  `Transition <type> · <preset>` title (`Transition none · cut` without a
  transition; and `twin`) followed by indented
  `state` (running, preload/ready with prep time, or idle), run/cut/forced
  counts and preload count/peak. The overlay draws them as one group with a
  yellow left border (`data-debug-transition`) above the health lines. The overlay
  uses a fixed 10px font and 32.8em width.
- Tests: `tests/playlist-transitions.spec.ts`.

### Playlist Priming

The `primeAllLayers` function in playlist-preview.tsx ensures all auto-duration widgets
are primed before displaying the playlist. After priming:
1. Each layer's duration is calculated based on its actual content
2. The controls are updated with the correct total duration
3. Layer offsets are computed for proper sequential playback

### Idle Effect (`src/idle-effect.ts`)

`createIdleEffect(document, { logoUrl?, label?, still? })` returns Castmill's
signature "nothing to play" screen: three soft brand-coloured lights
(blue, violet, cyan) drifting over dark navy. It is plain DOM plus one shared
`<style>` per document, so both Solid templates and the device shell can use
it. The lights are drawn on a tiny canvas (about 1/16 of the screen, at most
192px) that CSS scales up, redrawn at about 30 fps only while visible and
playing; the GPU then composites one layer. Do not go back to large animated
CSS gradient layers: they cost several full screens of blending per frame and
dropped below a few fps without GPU compositing. Only the logo breathes (CSS
opacity), and `setVisible` fades in and out (`IDLE_FADE_MS`) instead of
cutting. No filters, blend modes or Grid, so it runs on Chrome 38 players.

- Layout zones without a playlist render it. Previews add the English label
  "No playlist selected"; screens (`target: 'poster'`) show no text, and
  thumbnails show a still frame.
- The device shows it, with the Castmill logo, at the bottom of its content
  element while the content queue is empty. It fades out when content
  is queued and shows again only after three empty one-second checks, to bridge
  the gap between playlists (`Device.startIdleEffect`).

### Playback Debug Overlay (`src/debug.ts`)

A debug overlay shows the item that each playlist is playing: its position
(`2/3`), widget name, template type, layer name, slot duration, and media
name, a progress bar with a countdown to its right, and the next item when
known. When the item reports a duration that differs from its slot, it adds
`(item …)`, for example a video whose real length is only known after its
metadata loads.

- `Playlist.playLayers` updates `renderer.debugOverlay` on every timer tick
  with the item state and the playlist's own position (`playlist.name`, the
  elapsed time in the loop, and the loop duration). Each renderer has one box
  in its upper right corner with a `Playlist` section (name, item count,
  duration, bar, and countdown to the end of the loop) and an `Item` section.
  A layout area's overlay hides the overlays of the renderers that contain it,
  and a containing overlay hides itself while a descendant overlay is visible.
  The containing playlist (for example the device's channel wrapper from
  `Layer.fromPlaylist`) would be the same in every area, so it isn't shown.
  The lower right is left free for the legacy adapter diagnostics panel.
- Layer metadata comes from `Layer.debugInfo`, which `Layer.fromJSON` and
  `Layer.fromPlaylist` fill in.
- The flag is shared through `window.__castmillDebugOverlay` because
  `@castmill/device` bundles its own copy of the player. Toggle it with
  `setDebugOverlay(enabled)` or `toggleDebugOverlay()`, or with
  `castmillDebugOverlay(true|false)` from the console. It is enabled at
  startup by the `debugOverlay=1` URL query parameter or by
  `localStorage['castmill:debugOverlay'] = 'true'`. Disabling it hides every
  overlay at once.
- Every player app also enables it at startup when built with
  `VITE_DEBUG_OVERLAY=true` (or `1`): the Android, WebOS, Electron, and legacy
  adapter player frames call
  `enableDebugOverlayFromEnv(import.meta.env.VITE_DEBUG_OVERLAY)` before
  creating the `Device`. The Phoenix browser player (`assets/js/device.js`) is
  bundled by esbuild, so `config/config.exs` inlines the value with
  `--define:import.meta.env.VITE_DEBUG_OVERLAY`; set the variable when
  starting `mix phx.server` or running `mix assets.build`/`assets.deploy`
  (config is read at startup, so restart the server after changing it). The
  flag is read in the apps, not in `@castmill/player` or `@castmill/device`,
  because those libraries are prebuilt and Vite inlines env values at build
  time.
- The overlay uses plain DOM, inline styles, `textContent`, and
  inline-block progress bars (no flexbox or grid). It reuses its elements and
  only writes values that changed, so it works on Chrome 38 (legacy WebOS).
  The box has a fixed width (32.8em at 10px) so it doesn't jump as the text
  changes; long lines are truncated with an ellipsis. While disabled, ticks
  only hide the overlay.

## Testing

Tests are in `packages/player/tests/`:

- `timeline.spec.ts` - Timeline unit tests including duration calculation
- `scroller.spec.ts` - Scroller widget tests
- `binding.spec.ts` - Data binding tests
- `model.spec.ts` - Model tests
- `debug-overlay.spec.ts` - Debug overlay formatting, flag, DOM, and playlist wiring
- `playlist-skip.spec.ts` - Holding, skipping, and waiting for blocked playlist items
- `template-widget-show.spec.ts` - Concurrent `TemplateWidget.show()` calls wait for the template to be ready

Run tests:
```bash
cd packages/player
yarn test
```

## Common Patterns

### Device maintenance capabilities

The `Machine` integration exposes optional privileged commands (`restart`,
`quit`, `reboot`, `shutdown`, `update`, and `updateFirmware`). `Device` derives
these as boolean `DeviceCapabilities` and includes them in its authenticated
device-info report. The dashboard must use the reported values rather than
inferring support from the player type or version; missing capabilities are
unsupported. Runtime-level `refresh` and `clear_cache` commands do not require
an optional machine capability. `clear_cache` additionally calls the optional
`Machine.clearCache()` hook (WebOS: SCAP `Configuration.clearCache`; Android:
`WebView.clearCache(true)`) after cleaning the content cache; failures are
logged and the player still reloads.

Because capabilities come from `!!integration.method`, a player that can only
support an action on some devices must omit the method rather than stub it.
The Capacitor Android player (`packages/platforms/android-player`) builds its
`AndroidMachine` with the async `AndroidMachine.create()` factory: it asks the
native plugin for root/adb privileges and only defines `reboot`, `shutdown`,
and `update` (the latter also needs an update host on a configured server)
when privileged. `restart` is always present because the native side
falls back to relaunching through a separate-process `RestartActivity`. Native
code must not show its own toasts or delays. Android Java tests (Robolectric
4.8) need JDK 17; see the package README.

Every maintenance action shows an English on-device toast (for example
"Rebooting") through `showDeviceToast` before it runs, whether it comes from
the device menu or a dashboard command. `Device.runMaintenanceAction` waits
`MAINTENANCE_TOAST_DELAY_MS` so the toast paints before a reload or reboot,
then catches failures, reports them, and shows a failure toast. Unsupported
actions show nothing. The toast uses direct DOM updates because old WebOS can
miss Solid updates after mount. Add new actions to `MAINTENANCE_TOASTS`.

### Status menu

The device menu's **Status** entry (`components/status-menu.tsx`) shows a dot:
black while the on/off timer turns playback off, otherwise green (server
connected, `Device.getServerConnectionStatus`), orange (network but no server)
or red (`navigator.onLine === false`). Opened, it has a Network section and a
Playback section with the channel and playlist from `Device.getPlaybackInfo`
(the queued layer at the content queue's time). Connection and playback are
polled every 2 s; timer state is read when the menu opens, because it may go
through the platform. Texts are English only. Use margins rather than flexbox
`gap`, which Chrome 38 and Chrome 83 WebViews lack.

### Server selection

All players except the legacy adapter share **Settings → Server** in the
device menu (`packages/device/src/components/menu.component.tsx`). The options
come from `DEFAULT_SERVERS` in `packages/device/src/classes/servers.ts`
plus **Custom…**, which opens `ServerDialog`
(`server-dialog.component.tsx`). Its key handler stops propagation so remote
keys never reach BaseMenu's window listeners. `normalizeServerUrl` validates
typed addresses with regexes (no `URL`, for Chrome 38) and `Device.setBaseUrl`
rejects invalid ones, saves `BASE_URL`, and reloads. A saved address that is not
in the list is treated as the custom server. Players must not add their own
server lists. Castmill has no built-in servers: `serversFromEnv` builds
Production and Development from the `@castmill/device` build's
`VITE_PRODUCTION_*` and `VITE_DEV_*` variables (base, dashboard and update
URLs), and falls back to **Local** (`http://localhost:4000`) when none is set.
`build:release` (`scripts/check-release-env.js`) requires them. The default
is `VITE_DEFAULT_BASE_URL` (`withDefaultServer`, falling back to the
Development, then the Production server): a listed address becomes the
default, and any other address is prepended as a **Default** entry. Players
update from the update host of their server: the server picks the newest
version and sends it as the command's `target`, and `requireUpdateTarget`
rejects targets outside `getServerUpdateUrl` (see
`agents/systems/PLAYER-UPDATES.md`). The
server-hosted web player (`packages/castmill/assets/js/device.js`) adds its own
origin the same way. Switching to another server clears the stored device
credentials. The legacy
adapter passes the
`serverSelection: false` Device option (its embedding player decides the
server), and `Device.init(baseUrl)` with an explicit URL also fixes the server;
`canSelectServer()` then hides the Settings menu.

### Auto-Duration Widgets

Widgets that determine their own duration (RSS feeds, paginated lists) use:
- Default duration of 10000ms until data loads
- Duration recalculated based on content (items × page duration)
- Parent playlist updates when duration changes

### Blocked Items

A platform video controller can mark its video as unable to play right now
through the `setBlocked` hook of the `createVideoPlaybackController` context
(WebOS does this while a video waits for a hardware decoder). Each
`TemplateWidget` hands its components a copy of the globals whose
`setPlaybackBlocked` records the block, so it reaches the nearest playlist
item as `Layer.blocked$()`. While playing an item, `Playlist.playLayers`:

- Holds the playlist clock while the item is blocked, so the item still plays
  from its beginning. `TemplateWidget.show` excludes blocked time from its
  load-time compensation for the same reason.
- Skips the item after `BLOCKED_ITEM_SKIP_MS` (1 s): it reports the block via
  `Layer.reportError` and shifts the clock to the next item's start.
- Stops skipping once every item was skipped in a row, calls
  `Renderer.blank()` to leave the area empty, and waits for the item.

`Playlist.show` also completes when the item is blocked, so a layout zone
starts playback (and can skip) even if its first item never gets ready. The
clock shift lasts for one `play()` call, so it resets when a layout loops or
the player restarts; synced playback can drift until then. Tests:
`tests/playlist-skip.spec.ts`.

### Loop Duration Refresh

`Playlist.playLayers` computes layer offsets and the total duration once, and
`Player.play()` fixes its timer period at start. Items saved with duration 0
(dynamic widgets, or videos whose length was unknown when saved) fall back to the widget's default
(10 s for video) until their media metadata is loaded. To pick up real lengths,
a non-synced looping `Player` compares `playlist.duration()` with its timer
period at each wrap. When they differ by at least 1 ms, it drops the wrap tick
and restarts from 0 on the next task (`setTimeout(0)`), which recomputes the offsets.
The restart is ignored if the player was stopped or replaced in the meantime.
Synced playback is never restarted, because its position derives from a shared
baseline.

Devices wrap each channel playlist in a layout layer (`Layer.fromPlaylist`), so
the outer slot length comes from `LayoutComponent.resolveDuration()`. Each
rendered `LayoutContainer` registers its live `Playlist` through
`attachRenderedPlaylist()`, and `resolveDuration()` uses the longest rendered
playlist. It keeps the last live value after unmount and falls back to the
never-rendered JSON copies only before anything is rendered. Without this, the
outer slot keeps the sum of fallback durations (e.g. 3 videos = 30 s) and cuts
the last video on every loop.

The JSON copies are built in `LayoutComponent.fromJSON()` from the containers
resolved against the widget config (`TemplateComponent.fromJSON(..., config)`,
passed by `TemplateWidget`). Layout widgets bind their zone playlists through
`options.layoutRef`, so the raw template options contain no playlists. Without
the config the layout reported a 10 s default before rendering, and the player
restarted it (and its videos) at the first 10 s wrap.

Stored video durations: the video transcoder saves the ffprobe duration (ms) in
`media.meta.duration`. Whenever the dashboard inserts a playlist item, or edits
one and so may change its video, `resolveWidgetDuration` in
`addons/playlists/components/playlist-view.tsx` stores that length as the
item's `duration`. It uses `resolveVideoWidgetDuration`
(`addons/playlists/utils/video-duration.ts`), which reads the media option
bound to each video component (`options.<key>.files[...]`), including videos in
groups. For media without `meta.duration`, it probes the file's metadata in the
browser. If the length is still unknown, the item keeps duration 0 and the
loop refresh above applies. The refresh remains the fallback for items without
a stored duration and for other dynamic widgets.

Show readiness: `TemplateWidget.show()` renders the template once and keeps a
`ready$` subject that emits when the template calls `onReady` (e.g. after a
video's metadata has loaded). Every `show()`, including one that arrives while
the first render is still loading, waits for it before seeking and completing.
A layout calls `onReady` right away, and the resulting seek makes each
`LayoutContainer` show and start its playlist. Without the wait, a container
could start before its first video had loaded, with that item's slot fixed at
the 10 s default. The video would then restart from 0 after 10 s on the
layout's first pass. Test: `tests/template-widget-show.spec.ts`.
Tests: `tests/player.spec.ts` ("Player loop duration refresh"),
`tests/layout-duration.spec.ts`, `addons/playlists/utils/video-duration.test.ts`
and `test/castmill/workers/video_transcoder_test.exs`.

### Repeat vs Non-Repeat Items

| Type | Duration Calculation | Use Case |
|------|---------------------|----------|
| Non-repeat | Always included in total | Paginated content, main display |
| Repeat with duration | Included (one loop cycle) | Scrollers, tickers with known duration |
| Repeat without duration | Excluded from total | Indefinite background elements |

## Resource cleanup

Players run for weeks without a reload, so anything that outlives a widget,
layer or download adds up. Follow these rules in player, device and platform
code:

- **Window/DOM listeners and observers are attached lazily.** `Layer` sets up
  its `ResizeObserver` (or the window `resize` fallback on Chrome 38 / old
  WebOS) in `show()`, never in the constructor, and removes it in `unload()`.
  Hidden duration-only playlists (for example the copies `LayoutComponent`
  builds to compute zone durations) are never shown, so they must not hold
  window listeners.
- **Nested timelines are always stopped.** `Timeline.remove()` and
  `Timeline.pause()` also pause a nested `Timeline` that is running but not yet
  moved into `playing` by the parent tick. `Layout` and `LayoutContainer` clear
  their start timers and pause their own timeline in `onCleanup`.
- **Caches stay bounded even when deletes fail.** `MemoryCache` evicts with
  `invalidate()` (metadata first, delete errors logged) so a file that cannot be
  removed never lets the map grow past `maxItems`.
- **Long-lived maps are pruned.** Do not key per-playlist or per-rule state in
  maps that are never cleared (`AutomationEngine.load()` keeps cooldowns only
  for loaded rules).
- **Partial downloads are cleaned up on start.** Android and Electron storage
  delete stale `*.tmp` files in `init`/`initStorage` (Electron skips temp files
  of downloads still active in the main process). The Android legacy adapter
  deletes a native download whose file map could not be persisted.
- **Electron downloads always settle.** `downloadFile` uses `stream.pipeline`
  (backpressure), drains and aborts non-200 responses, and aborts after an idle
  timeout.
- **Native registrations happen once.** WebOS `SystemMonitor.start()` reuses an
  in-flight registration; Android installs its `BridgeWebChromeClient` once in
  `MainActivity.onCreate`, never in `onStart`.

## Legacy Android Compatibility

For JavaScript, CSS, layout, SVG, auto-fit text, build-order, and ADB verification
requirements for the Android 5.1/Crosswalk legacy player, see
[LEGACY-PLAYER-COMPATIBILITY.md](./LEGACY-PLAYER-COMPATIBILITY.md).
For debugging deployed Android units (self force-stop, stalls, clock resets,
stale cache, remote debugging over ADB), see
[ANDROID-LEGACY-TROUBLESHOOTING.md](./ANDROID-LEGACY-TROUBLESHOOTING.md).

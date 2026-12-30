# Castmill Device Package

This package provides a library for implementing Castmill devices for any platform. A device allows playing content
on a given device. The device could be a TV, a tablet, a phone, a desktop computer, Raspberry Pi, etc.

New devices can be added by implementing the `Machine` interface. This interface provides the machine specific methods
that are required by the device to work. You can check the integrations folder for examples on how to implement the
interface for different platforms.

## Device registration

The registration QR code opens the dashboard and carries the pincode through login
to the device registration form. Set `VITE_DASHBOARD_URL` when building the device
package to use a custom dashboard URL (for example, `http://localhost:3000`).
When unset, it uses the current origin if a phone can open it (an http(s)
origin other than `localhost` or a loopback address); players served from the
device itself, such as Android and webOS builds, then show only the pincode.
This URL belongs to the default (or
fixed) server; a server selected from the server list shows its own
`dashboardUrl`, or only the pincode when it has none. The player page hosted by
the Castmill server (`/device`) always connects to that server and offers no
server selection, because other servers only accept their own player origins.
It saves that server on startup and removes credentials saved for another
server. It uses the server's `DASHBOARD_URL` environment variable for the QR
code; without it, the page shows only the pincode.

## Device history

With credentials, Device starts recording before login, including on a cached
offline boot. Only servers advertising `history_v1: true` on the authenticated
channel receive uploads. A five-minute timer also runs without a dashboard
viewer. It shares a native telemetry read with concurrent live requests,
without scanning the media cache. The initial read supplies a system boot
estimate if uptime is available. Unsupported readings are omitted. Temperature
and fan slots follow the first four and two distinct labels, truncated to 64
characters and stored locally for this server/device. Servers advertising
`history_sensor_labels` receive these names with the sync watermark, not with
each sample. No media URLs, content identifiers or raw snapshots are uploaded.

Activity records playback observed within each UTC minute, not proof of display
output or sub-minute durations. The renderer reports advancing, visible items
between history checks. Video alone also needs observed media progress;
an optional background cannot invalidate a playing text widget.
Recognized local media include file, blob and loopback cache sources. Widgets
without observable local sources are never labelled cached. Standby means the
player actually entered timer-off mode, not that the display lost power.
Clean shutdown markers describe expected exits, not confirmed power loss.

The versioned localStorage queue is scoped to server and device, separate from
media storage. It checkpoints six-hour chunks, budgets UTF-16 keys and values
under 1 MiB and retains up to 30 days. Older metrics compact from five-minute
to hourly and, under pressure, six-hour intervals. Storage failures fall back
to bounded memory with incomplete coverage; this cannot survive a process
exit. The player must be able to start offline to collect offline observations.
Only sealed records are sent, oldest first, in acknowledged batches up to
512 records and 32 KiB, followed by a separate completion watermark.

## Playback orientation

The dashboard device **Details** form saves clockwise orientations of **0, 90,
180, or 270 degrees**. The server persists desired orientation, accepts offline
edits, sends it on every device-channel join/rejoin, and broadcasts live changes.
Players cache their last successfully applied value under the Machine setting
`ORIENTATION`; cached/default orientation is used until the server connects.
Saving is not an application acknowledgement. The Details form shows pending
or error feedback for connected players and next-connection feedback for offline
players; successful application needs no persistent status message.

Dashboard subscriptions request a fresh player acknowledgement on join and when
the player comes online. If a report is missed, online heartbeats retry the
request until a matching applied/error report arrives. Changed preferences and
offline transitions invalidate the subscription's previous confirmation. These
requests reuse the normal orientation apply/report path; already-applied angles
are acknowledged without repeating native rotation or rewriting the cached
setting. No saved preference or online notification is treated as proof of
application.

Deploy the backend orientation migration before enabling the updated dashboard
and players. Existing devices default to 0 degrees; older players remain
identifiable through their missing orientation capability.

`Machine.setOrientation?(orientation)` can return `{ mode: 'native' }` after a
verified native content-rotation operation or `{ mode: 'css' }` for unsupported
native rotation. An absent hook uses CSS. Unexpected native failures reject;
they must not be hidden as successful fallback. Native mode must not also rotate
the DOM. No automatic application restart or display reboot is performed.

`OrientationManager` rotates only the playback subtree, keeping menus and
registration outside it. Its separate wrapper swaps logical width/height for
90/270 degrees without overwriting Renderer viewport clipping or remounting media.
Resizes are observed where supported, with a Chrome 38-compatible fallback.
Player text fitting, pagination, and scrolling use logical dimensions beneath
`data-castmill-orientation`, rather than treating rotated DOM axes as layout axes.
Stopping releases wrapper observers/listeners. Deregistration resets the cached
orientation.

Native WebOS uses `Custom.Configuration.getNativePortraitMode` /
`setNativePortraitMode`, mapping 0 to `"off"` and other angles to degree strings.
Legacy WebOS delegates numeric angles to its embedding player's existing
`setRotation` bridge operation. Native mode rotates the application/display
(including shell UI) and uses the native viewport without extra CSS rotation.
Only a missing native Custom API selects CSS; native/bridge failures and
10-second timeouts are reported as errors. The shared selection/mapping policy
is in `@castmill/webos-player/shared`; do not introduce SCAP globals into it.

## Learn more

- Official website: https://castmill.com/
- Guides: coming soon.
- Docs: coming soon.

## License

This software is open source and is covered by the [AGPLv3 license](./LICENSE.md). If you require a different license for commercial
purposes, please get in touch with us.

## Copyright

(c) 2011-2023 Castmill AB

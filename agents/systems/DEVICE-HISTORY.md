# Device telemetry history

The **Telemetry** tab in the devices addon keeps the existing live request separate
from `GET /dashboard/devices/:device_id/telemetry/history?range=24h|7d|30d`.
History requires device read access and never calls the device. Times are UTC
epoch milliseconds; intervals are half-open. The chart uses device time, not
the operator's browser zone. The default 24-hour view requests five-minute
points; longer views use hourly points. Do not interpolate missing data.

## Evidence

- `DevicesChannel` records the authenticated topic device's join and first
  heartbeat in each minute. A contact means connected at some point in the
  minute; overlapping sessions union together. Unmodified players provide
  this track only. Last contact uses the full retention period regardless of
  the selected chart range. A retained contact before the chart lookback
  establishes a disconnected baseline, without overriding synced gaps or
  playback evidence. There is no backfill from free-text device events.
- `packages/device/src/classes/device-history.ts` records local activity even
  before the device can log in. Observed playback requires more than queued
  content. A local resource and a progressing player are evidence of cached
  playback, not proof of a visible frame. For new video elements check played
  ranges; on subsequent checks compare playback time and, where supported,
  frame counters so exact loops aren't mistaken for stalls. Motion images
  carry the background on the animated child. A nested layout can advance
  independently of the outer queue. The renderer health monitor reports the
  current unblocked item while its clock advances. Inspect it before a
  transition replaces it; a visible Messages text layer can play even if its
  optional background fails. Sample short items on an advancing tick before
  they finish. Visible rendered QR codes count as playback, not caching.
  An iframe load (including a failed navigation) unblocks the playlist but
  is not playback evidence. Web-only playback stays unknown unless blocked.
  A minute with observed playback is not
  reclassified as stalled by a later missed check in the same minute.
  Offline refers to the Castmill
  connection, not all network traffic.
- `Castmill.Devices.History` combines contact and observation minutes. A
  software timer stopping the player is **not** evidence that the display
  lost power. At software OFF, clear the renderer and queue, stop programming
  and automations, and leave the menu, control connection, history and timer
  checks running. The next ON reloads the player. A missing heartbeat alone
  means disconnected. A synced gap
  without sufficient evidence is unknown. A likely-off estimate requires a
  gap of at least five minutes, a new session, no contradictory uptime or
  known data loss, and corroborating shutdown/boot or schedule boundaries.
  Do not substitute a scheduled interval for observed activity.
- `HistorySchedule` uses schedule, timer mode and timezone revisions captured by the
  database trigger, starting at deployment. Weekly windows are Monday-first,
  end hour 24 means next midnight. The revision is configured intent, not
  device acknowledgement. An explicitly empty or absent schedule means always
  on; unknown revisions and invalid zones are not assumed to be always on.
  Keep the revision spanning the retention boundary. Only age-based pruning
  removes revisions; never cap them by count or size within retention.
  Software-timer windows follow the latest resolved ON/OFF event, including the
  one preceding the range, so DST-reordered events match the player.
- The dashboard groups playback into playing, scheduled off, issue and no data.
  Playing is green online and amber offline (including cached playback).
  Both count equally toward availability.
  Only `t` confirms timer standby, even while online. A disconnected hardware
  timer outside hours is consistent with scheduled off, not proof of power loss.
  Allow two minutes after a known schedule boundary before flagging mismatches,
  including adjacent revisions with the same on/off value.
  During that grace period label a confirmed mismatch as a schedule change
  alongside the observed state, not missing data. For unconfirmed disconnects
  outside scheduled hardware shutdowns, show disconnected and awaiting sync.
  Availability divides observed playing time by playing plus confirmed interruption
  time within expected hours. Exclude estimates, gaps and unresolved transitions.
  Show the latest status separately from the selected period. Playback data
  coverage compares observed time with scheduled playback hours; a high
  availability percentage can be based on very little data. Show scheduled
  time off only for configured schedules, never as proof of shutdown.
  The schedule strip shows intent and defaults to visible when configured.
  Timeline checkboxes toggle it and connectivity independently without changing
  assessments. Connectivity defaults to hidden except on connection-only
  devices, where it is the primary track and cannot be hidden.
  Each chart column uses its longest-running state. The tooltip describes the
  selected instant, not a pixel's mix of states. Show the activity interval
  separately from the metric bucket; only multi-sample buckets need an average
  label and sample count. Keep chart inspection accessible by keyboard and touch.
  Left/right step by minute. Up/down jump to timeline boundaries so even
  sub-minute interruptions are reachable.

## Transport and storage

`schedule_report` on join enables the local timezone, offset in minutes east of
UTC and timer mode on existing heartbeats. The channel ignores repeated reports.
Use the timer's actual mode, not a platform name: failed native timers can
fall back to software. When Crosswalk reports UTC or omits its zone, retain
a stored zone matching its current offset. Otherwise use the matching
whole-hour `Etc/GMT` zone (reversed sign). A conflicting fractional
offset leaves the zone unknown rather than applying UTC. These fallbacks
only override timer history and its chart axis, not the canonical timezone
used by clock automations. A verified named report or a change to the
canonical zone clears the override. Software schedules
follow JavaScript local time: shift skipped times by the DST gap and use the
first occurrence of repeated times. Changes apply from report time and never
reinterpret earlier schedules.

Players advertising `idempotent_timers` serialize startup and channel writes,
compare weekly timer occurrences rather than native readback, and reload only
on standby transitions. They also receive explicit schedule clears on rejoin.
Direct timer POSTs persist the raw ON/OFF lists in place of weekly windows
before delivery. Startup and reconnect replay them until the next schedule
write. Standalone alarms do not establish expected playback windows for history.
Both editors use `direct_timers` to warn that saving a weekly schedule replaces
direct alarms. For older players, suppress the third automatic replay within a
minute since the last device edit. Mark only connections that actually received
a push attempt; short joins and live dashboard edits do not count.
Hardware-capable players persist the applied mode with `TIMERS` so software
fallback still runs after an offline restart. At startup, a stored hardware
schedule whose latest event is ON clears stale standby without reprogramming
native alarms or starting software checks. After a failed native write,
clear and verify both native timer lists before using software timers. Retry
native writes on the next schedule sync even if the schedule is unchanged.
Before a native write, persist a hardware-mode guard so a restart cannot run
software timers alongside partially installed native alarms. If persistence
fails after verified cleanup, restore the previous software schedule when
possible; otherwise keep the guard and attempt to wake the player from standby.
Dashboard timer requests opt
into a separate receipt (`ack_receipt`). Wait up to five seconds for a reply
and, after receipt, up to fifteen more seconds for application. A receipt alone
means pending, not success. `timers_sent` requires a positive final reply;
schedule persistence is independent of that reply.

Phoenix join advertises `history_v1` and `server_ms`. Existing heartbeat
acknowledgements also carry `server_ms` so the recorder can correct drift
over one minute without reconnecting. A join timestamp has no reliable
round-trip measurement (including automatic rejoins), so the recorder waits
for a fresh heartbeat timestamp before initially trusting its clock. Without
one, new history stays queued. Ignore stale replies, preserve in-flight
batches and mark discontinuities rather than filling gaps. Clients send `history`
messages `{v: 1, records: [...]}` on the authenticated channel, not on the
dashboard socket. A final empty batch with `through` advances the sync
watermark. When the join advertises `history_sensor_labels`, this batch also
includes the player's stable slot-to-name map (`sensor_labels`). History
returns `sensorLabels` even offline. When a family has no saved mapping, the
dashboard uses live order as a best-effort fallback only for a complete,
uniquely named list matching contiguous slots. Stored names take precedence.
Maximum 512 records / 32 KiB per batch. ACK only after commit;
retry transient failures, isolate permanent rejections. No raw snapshots,
addresses, SSIDs, media identifiers or URLs in history.

`HistoryStore.Validation` is the wire contract. Records use `at`, `minutes`,
optional activity (`p` playing, `c` cached, `i` idle, `s` stalled, `t` timer
standby, `u` unknown), lifecycle evidence and/or metrics. Each metric is
`[sum, count, min, max]`. Preserve zero and calculate weighted means. Up to
12 series: CPU, five-minute load, RAM, storage, battery, Wi-Fi, four temperature
and two fan slots. Hardware sampling is jittered every five minutes, including
storage. The recorder skips the live cache aggregates.

`HistoryQueue` uses device/server-scoped local storage, with a bounded memory
fallback when persistence fails. Six-hour chunks keep minute activity apart
from the metric summaries. Stay below 1 MiB including UTF-16 storage and
replacement headroom. Defer age-based expiry until the server clock is trusted.
Keep observations from the current untrusted clock separate within each chunk;
do not compact its metric slots before reanchoring. If quota requires dropping
them, retain minute activity and mark the first dropped sample minute incomplete.
Defer clock corrections even for a trusted clock while a record batch is
pending, so its ACK cannot erase newer observations. Shift only an untrusted
epoch after the immutable retry is resolved. If a reboot or clock discontinuity
breaks the monotonic timeline before a trusted heartbeat, discard that epoch
and mark the next observation incomplete. Keep previously anchored records,
even in the same chunk. Wait for server time before sending new batches.
Uploads drain oldest first; persist the end of the last transmitted metric
before sending. Never compact across that boundary: after an ACK is lost,
the server must see the original individual slots, not an overlapping aggregate
whose new readings cannot be separated. Reserve a fixed-width boundary in
storage. If updating it fails, send activity only, retry the metrics later
and withhold the sync watermark. Compact older unsent metrics first; never convert lost
observations into downtime. Offline cold start still depends on the host.

`device_history_days` stores contact bits and activity bytes. Hourly metric
rows are packed by `HistoryStore.Metrics` on the server, never decoded from
client-provided binaries. `DeviceHistoryMaintenance` runs on the existing
BullMQ maintenance queue every 15 minutes. Worker nodes independently supervise
the schedule, checking at startup and every 15 minutes. They restore missing
or over-30-minute-late schedules and retry failures after one minute.
The job compacts detailed hours older
than 48 hours, expires whole buckets beyond 30 days and prunes revisions.
Queries enforce the rolling cutoff even between runs. Deploy migrations and
backend before updating players. Verify that the maintenance worker runs.

For sizing, 48 detailed hours and 672 hourly summaries mean 1,248 logical
metric buckets per continuously running device. A synthetic indexed PostgreSQL
table with ten devices measured about 423 KiB/device for six series and
688 KiB/device for twelve, **metrics only**. Allow approximately 1 MiB/device
for history (0.98 GiB per 1,000 or 9.77 GiB per 10,000), plus WAL, backups,
replication and bloat. This is a planning estimate, not a guaranteed quota.
Monitor `pg_total_relation_size` on the history tables, compaction backlog,
write volume and reconnect latency. Verify abrupt power loss, network-only
loss and timer standby separately on target hardware before fleet rollout.

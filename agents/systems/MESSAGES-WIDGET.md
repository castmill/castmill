# Messages system widget

Use `messages` for announcements and messages. Each entry in
`options.messages` has plain `text` and optional `support`. A line break stays
in the same entry; adding a message starts a new page. Put the announcement
in the first field and details like time or location in the second. Prefer natural wrapping
over manual line breaks when the same copy will play in several shapes.

## Authoring and timing

The system widget normally uses the `messages` slug. If an installed package
already owns it, the migration keeps that package intact and assigns the new
widget a unique slug. `meta.system_widget` identifies it as `messages` within
system scope. Playlist responses include scope to distinguish custom widgets.

The playlists addon's `messages-editor.tsx` edits 1–10 entries. Select a
numbered summary to edit and preview that message. New instances use Editorial,
gentle photo motion and a Subtle overlay. The schema supplies defaults on create;
explicit choices, including `photo_motion: false`, survive edits. `page_duration`
is seconds per message (5–60, default 10). `utils/messages.ts` calculates
preview offsets and total milliseconds. `Castmill.Widgets.Messages` validates
the active media reference against the playlist organization and MIME type,
drops inactive media and writes `round(count * page_duration * 1000)` and zero
offset in the config transaction. A separate playlist timing update cannot
trim the sequence. The player fixes the same duration before loading media
and shows a settled frame when a paused preview seeks to a page boundary.

## Rendering

- `paginated-list` renders one active entry at a time. Centered uses the
  optional RSS serif; Editorial uses a leading-edge rule and a sans-serif
  headline. Night, Paper (`poster`) and Brand share RSS colours. The accent
  never determines text contrast.
- The text component's `caption` option fits both lines together. Wide bars
  put them side by side. On wide and ultrawide Editorial banners the text
  blocks share a vertical center and face each other across an accent rule.
  `dir="auto"` follows the copy. Editorial titles and supporting lines use
  bundled static Noto Sans Latin WOFFs (`@fontsource/noto-sans` 5.2.8, SIL OFL);
  other scripts fall back to device fonts. All players balance short captions
  by narrowing the text without adding lines. Explicit line breaks are preserved.
  At the readable floor, `autoscroll` moves the entire caption once. A
  bubbling `castmill-message-density` event with `{index, text, support, dense}` lets the
  editor recommend splitting the copy or increasing the slot when scrolling
  would exceed 0.5 em/s. It does not truncate or extend playback.
- Still cuts between pages. Calm fades in; Full adds a rise and slight delay
  on the supporting line. Overflow scrolling, `photo_motion` and muted video
  are independent of this setting.
- A single optional cover image or looping video sits behind the paginator.
  `retryOptional` retries failed library photos with backoff without blocking
  the message. RSS photos retain their session-wide failure policy.
  With media selected, `themed` applies the original full-frame gradient.
  `none` leaves the media untouched. `subtle` adds neutral shading at the
  center or along the lower edge for Editorial, white for Paper and black
  otherwise. Neither changes the text or accent. For blur use pre-blurred media.
  Missing or failed media leaves the theme visible. See
  [legacy compatibility](../packages/player/LEGACY-PLAYER-COMPATIBILITY.md)
  for optional playback, prefetch and decoder limits.

## Updating and releasing

Run `yarn build:messages-template` from the root; `--check` compares the
migration snapshot and player fixture. After release, use a new migration
and snapshot rather than changing the frozen input to
`20261227090000_add_messages_widget.exs`. Tests live in
`messages_widget_test.exs`, the playlists addon's widget config/view and
playlist view specs, and the player's `text-autoscroll.spec.ts` and
`playlist-skip.spec.ts`.

Deploy the updated player/device bundle before relying on optional backgrounds.
Older players can read the combined `text` fallback but lack caption styling,
entrance timing and nonblocking video handling. Rebuild the playlists addon
and apply the migration. Before release check actual legacy Android and WebOS
frames, rotated overlays, looping clips, decoder contention and offline media.

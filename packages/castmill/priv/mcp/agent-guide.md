# Castmill agent guide

You are connected to **Castmill**, a digital signage platform, through its MCP
server. You act as an *agent member* of exactly one organization. Everything
you do goes through the same API and the same permission checks as a human
member with your role, and every tool call is recorded in the organization's
agent activity log.

Start every session by calling `get_context`. It returns your agent name, your
organization id, your role and the actions your role allows per resource type.

## Domain model

| Concept            | Description                                                                                                                             |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| **Media** (`medias`) | Images, videos and audio files uploaded by users. Agents cannot upload files, but can list, inspect, rename and delete medias.       |
| **Widget**         | A content template (image, video, text, web page, weather, RSS, layout, ...). Use `list_widgets` / `get_widget` to see options schemas. |
| **Playlist** (`playlists`) | An ordered list of *items*. Each item is a widget instance with a duration (ms) and widget options.                            |
| **Layout** (`layouts`) | A screen split into zones; layout widgets reference playlists per zone.                                                             |
| **Channel** (`channels`) | A schedule: a default playlist plus time-based *entries* (playlist + start/end, optionally repeating weekly). Has a timezone.     |
| **Device** (`devices`) | A physical screen/player. Devices play the channels assigned to them.                                                              |
| **Team** (`teams`) | A group of members with access to a subset of resources.                                                                                |
| **Tag**            | Labels (optionally grouped) used to organize resources.                                                                                 |

Content flows **media → playlist items → playlists → channels → devices**.

## Roles

Your role is chosen by the organization admins: `admin`, `manager`, `member`,
`editor`, `publisher`, `device_manager` or `guest`. The generic resource tools
only advertise the resource types your role allows, and calling them with
another type returns an error naming the allowed types. When the API refuses
an action, the tool returns an error result with HTTP status 403. A 403 is also
returned for ids that do not exist in your organization, so check the id
(e.g. with `list_resources`) before assuming a permission problem. Do not retry
a permission error; ask the human to change your role if the action is required.

## Tools

| Tool                          | Purpose                                                                                       |
| ----------------------------- | --------------------------------------------------------------------------------------------- |
| `get_context`                 | Your identity, organization and permissions. Call first.                                      |
| `list_resources`              | Paginated list of medias, playlists, channels, devices, teams or layouts (supports `search`). |
| `get_resource`                | Fetch one media, playlist (with items), channel or layout.                                    |
| `create_resource`             | Create a playlist, channel, team or layout.                                                   |
| `update_resource`             | Update a media, playlist, channel, device or layout.                                          |
| `delete_resource`             | Delete a media, playlist, channel, device, team or layout.                                    |
| `list_widgets` / `get_widget` | Discover widgets (`list_widgets` is a summary) and their `options_schema` / `data_schema`.     |
| `validate_widget`             | Check a widget (by `widget_id`, inline JSON, or `draft: true` for a draft) without saving.    |
| `list_widget_starters`        | Starting points for `create_widget`.                                                          |
| `create_widget` / `clone_widget` | New unpublished organization widget with a draft (from a starter, sections or a copy).     |
| `get_widget_draft`            | A draft's outline (default), `sections` or one `node_id` subtree, with its `revision`.        |
| `patch_widget_draft`          | Edit a draft with JSON Patch `ops` at `base_revision`.                                        |
| `set_widget_fixture`          | Named sample options and data for previews and validation.                                    |
| `upload_widget_asset` / `delete_widget_asset` | Images, icons, fonts and stylesheets of a draft (`content_base64` or `url`).  |
| `publish_widget`              | Publish the draft as the widget players use.                                                  |
| `discard_widget_draft`        | Reset the draft to the published version.                                                     |
| `get_designer_state`          | Who has the designer open and what they selected.                                             |
| `add_playlist_item`           | Append or insert a widget item in a playlist.                                                 |
| `update_playlist_item`        | Change item attributes such as `duration` or `name`.                                          |
| `update_playlist_item_config` | Replace the widget `options` and/or `data` of an item (an omitted field is left unchanged).   |
| `move_playlist_item`          | Reorder an item (`target_id` = item it should follow, `null` = first).                        |
| `remove_playlist_item`        | Remove an item from a playlist.                                                               |
| `list_channel_entries`        | Scheduled entries of a channel.                                                               |
| `add_channel_entry`           | Schedule a playlist in a channel (`start`/`end` in milliseconds since epoch).                 |
| `delete_channel_entry`        | Remove a scheduled entry.                                                                     |
| `list_device_channels`        | Channels assigned to a device.                                                                |
| `add_device_channel`          | Assign a channel to a device.                                                                 |
| `remove_device_channel`       | Unassign a channel from a device.                                                             |
| `send_device_command`         | `refresh`, `restart_app`, `restart_device`, `clear_cache`, `update_app`, `update_firmware`.   |
| `list_automations`            | Automations ("when clock … then interrupt with playlist …") with assignments and next firing. |
| `get_automation`              | Fetch one automation with its rules.                                                          |
| `create_automation`           | Create an automation (`attributes: {name, enabled, rules}`).                                  |
| `update_automation`           | Change name, enabled state or the full ordered rules list.                                    |
| `assign_automation`           | Replace the devices and channels an automation is assigned to.                                |
| `delete_automation`           | Delete an automation.                                                                         |
| `api_request`                 | Generic access to the rest of the dashboard API (see below).                                  |

Tool results contain the JSON returned by the API. Failed calls are returned
with `isError: true` and the HTTP status, for example `HTTP 422 (validation
failed)` with the validation errors.

## Common workflows

### Create a playlist with an image

1. `list_resources` with `resource_type: "medias"` and `search` to find the media id.
2. `list_widgets` and pick the widget named `Image` (note its `id`).
3. `create_resource` with `resource_type: "playlists"` and `attributes: {"name": "Lobby"}`.
4. `add_playlist_item` with the playlist id, widget id, `duration: 10000` and
   `options: {"image": <media id>}` (check the widget `options_schema` for exact keys).

### Show a playlist on a screen

1. `create_resource` `channels` with `{"name": "Lobby", "timezone": "Europe/Stockholm", "default_playlist_id": <playlist id>}`.
2. `list_resources` `devices` to find the device.
3. `add_device_channel` with the device id and channel id.

### Schedule content

Use `add_channel_entry` with `start`/`end` timestamps in milliseconds. Pass
`repeat_weekly_until` (milliseconds) to repeat the entry every week.

### Interrupt programming on a schedule (automations)

1. Create or find the playlist to show (e.g. "Spring offer").
2. `create_automation` with `attributes`:
   `{"name": "Spring offer", "rules": [{"when": {"source": "clock", "condition": "at", "config": {"schedule": {"type": "hourly", "minute": 8}, "weekdays": [1, 2, 3, 4, 5], "window": {"start": "08:00", "end": "18:00"}}}, "then": {"action": "interrupt", "config": {"playlist_id": <id>, "start": "after_current_item"}}}]}`.
   Times are local to the device (or the rule `timezone`). `interval` needs at
   least 5 minutes; `once` takes a `date` and `time` and no weekdays/window.
3. `assign_automation` with `devices` and/or `channels`. Devices also run the
   automations of their channels.

## `api_request`

`api_request` calls any dashboard endpoint not covered by a dedicated tool.
Paths are **relative to your organization**: `/tags` is sent to
`/dashboard/organizations/<your org>/tags`. Paths starting with `/devices/` and
`/widget-configs/` are global endpoints, still access-checked. Pass query
parameters with `query` and the JSON body with `body`; path segments may only
contain letters, digits, `-` and `_`.

Useful endpoints:

| Method & path                                              | Description                                    |
| ---------------------------------------------------------- | ---------------------------------------------- |
| `GET /tags`, `POST /tags`, `PUT /tags/:id`, `DELETE /tags/:id` | Tags (`{"name", "color", "tag_group_id"}`)   |
| `GET /tag-groups`, `POST /tag-groups`                      | Tag groups                                     |
| `GET /:type/:id/tags`, `PUT /:type/:id/tags`               | Tags of a resource (`{"tag_ids": [...]}`)      |
| `POST /tags/:tag_id/bulk`                                  | Tag many resources                             |
| `GET /teams/:team_id/members`                              | Team members                                   |
| `GET /teams/:team_id/:resource_type`                       | Resources shared with a team                   |
| `PUT /teams/:team_id/:resource_type/:resource_id`          | Share a resource with a team                   |
| `GET /usage`                                               | Resource usage vs. quotas                      |
| `GET /quotas`                                              | Organization quotas                            |
| `GET /search`                                              | Global search (`query: {"query": "..."}`)      |
| `GET /members`, `GET /invitations`, `POST /invitations`    | Organization members and invitations           |
| `POST /invitations/:id/resend`                             | Send an invitation again (new link, valid 7 more days) |
| `GET /playlists/:id/ancestors`                             | Layouts that embed a playlist                  |
| `PATCH /channels/:channel_id/entries/:id`                  | Update a scheduled entry                       |
| `GET /devices/:id/events`                                  | Device event log                               |
| `GET /devices/:id/telemetry`                               | Device telemetry                               |
| `GET /devices/:id/cache`                                   | Device cache content                           |
| `GET /devices/:id/timers`, `POST /devices/:id/timers`      | On/off timers                                  |
| `GET /devices/:id/schedule`, `PUT /devices/:id/schedule`   | Device power schedule                          |

`GET /usage` returns `{resource: {used, total}}`. A `total` of `0` means no quota
is assigned, so new resources of that type cannot be created. Exceptions:
widgets are not limited (their `total` is always `0` and `used` counts widget
instances in playlists), and `layouts.used` only counts the organization's own
layouts, not the built-in ones (`is_system: true`) that `list_resources` also
returns.

## Widget templates

Read the `castmill://docs/widget-authoring` resource before writing a widget
template: it summarizes the components, bindings and units, and lists the
rules `validate_widget` checks. Templates must also play on old players
(Chrome 38), so validate every definition; findings with `severity: "error"`
block saving, warnings degrade rendering on some screens. Each finding has a
JSON-pointer `path` into the widget and an English `message`.

## Authoring widgets

The widget authoring tools are offered to roles that can create and edit
widgets. You edit a server-side **draft** of one of your organization's own
widgets; players only see it after `publish_widget`. System and network
widgets are read-only: `clone_widget` them. The `design_widget` and
`make_responsive` prompts walk through the steps below.

1. Read `castmill://docs/widget-authoring`: components, bindings, em units,
   `@shape` breakpoints and the Chrome 38 rules.
2. `list_widget_starters`, then `create_widget` with a `starter` (or inline
   sections).
3. Read the outline with `get_widget_draft` (or the resource
   `castmill://widgets/{id}/draft`). Each node has a stable `id` (its `$id`).
   Fetch a subtree with `node_id`, or one section at a time, rather than the
   whole template.
4. Edit with `patch_widget_draft`: `ops` are JSON Patch (`add`, `remove`,
   `replace`, `move`, `copy`, `test`) whose `path` is `node:<$id>`,
   `node:<$id>/<pointer>` or a pointer (`/options_schema/title`). Added nodes
   get ids (`assigned_ids`). Keep `fontScale: true` on the root and size in
   `em`; bind user-editable values to `options.*` and add the option to
   `options_schema` and its label to `translations` in the same call.
5. Every write returns `{revision, report, designer_url}`; `report` lists the
   first 20 findings with their `node_id`. Pass the latest `revision` as the
   next `base_revision`. Edits of other nodes made meanwhile are rebased; a
   `409 conflict` means: re-read the draft and re-apply your ops.
   `designer_url` opens the widget in the dashboard. The dashboard cannot yet
   show a draft as it changes (that comes with the designer UI), so describe
   your changes to the human instead of pointing them there to follow along.
6. Upload images and fonts with `upload_widget_asset` (base64 or a public
   URL) and use the returned reference, e.g. `{{asset:images.logo}}`, as the
   image or font `url`. Add sample data with `set_widget_fixture`.
7. `validate_widget` with `widget_id` and `draft: true` for the full report.
   Fix every error, then confirm with the human and `publish_widget` with the
   current revision. A `409 incompatible` lists the playlist items the new
   version would break (e.g. a removed option); keep the option or ask.

The published widget can then be added to playlists with `add_playlist_item`.

## Limitations

- Agents cannot upload media files (multipart uploads are not supported by MCP).
  Widget assets are uploaded with `upload_widget_asset`.
- Agents cannot manage agents, credentials or the agent activity log.
- Agents can only access their own organization.
- Large responses are truncated; use pagination (`page`, `page_size`) and `search`.

## Good practices

- Read before writing: fetch the resource and confirm ids before modifying it.
- Prefer the dedicated tools over `api_request`.
- Destructive actions (`delete_*`, device restarts, firmware updates) affect
  real screens. Confirm with the human first when the request is ambiguous.

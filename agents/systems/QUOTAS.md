# Quotas System

The Castmill Quotas system manages resource limits for organizations and networks. It supports flexible quota assignment through plans, organization-specific overrides, and network-level defaults.

## Architecture Overview

```
┌─────────────────────────────────────────────────────────────────┐
│                     Quota Resolution Order                       │
├─────────────────────────────────────────────────────────────────┤
│ 1. Organization-specific quota override (QuotasOrganizations)   │
│ 2. Organization's assigned plan quota (PlansOrganizations)      │
│ 3. Network's default plan quota (network.default_plan_id)       │
│ 4. Network's direct quota (QuotasNetworks)                      │
│ 5. Zero (final fallback)                                        │
└─────────────────────────────────────────────────────────────────┘
```

## Network Device Limit

Besides per-organization quotas, a network can limit the devices of all its
organizations together: `networks.max_devices` (`nil` means no limit). It is
checked on every device registration (`Castmill.Devices.create_device/1`),
which locks the network row so concurrent registrations in different
organizations cannot exceed it together.

- Set it only from trusted code with `Castmill.Networks.set_device_limit/2`
  (for example a licence subscription). It is not part of the network settings
  changeset, so network admins cannot change it.
- Lowering it below the current devices keeps them; no new devices can be
  registered until the network is back under the limit.
- Both limits apply: a registration needs room in the organization's `devices`
  quota and under the network limit. A network can therefore share a pool of
  devices among its organizations (high organization quotas) or assign each
  organization its own share (organization quotas adding up to the limit).
- The organization `devices` quota check locks the organization row
  (`FOR NO KEY UPDATE`) until the device is inserted. Code that lowers an
  organization's `devices` quota and refuses to go below the devices in use
  (for example castmill-saas paid screens) must take the same lock before
  counting the devices, so no registration slips in against the old quota.

## Network Storage Limit

`networks.max_storage_mb` (`nil` means no limit) caps the storage of all a
network's organizations together: their media files and copied feed media.
`Castmill.Quotas.check_storage/2` checks it together with the organization's
`storage` quota; uploads, feed media copies and widget designer assets use
it, and it returns `{:error, :quota_exceeded}` or
`{:error, :network_storage_exceeded}`. Set it with
`Castmill.Networks.set_storage_limit/2` (trusted code only, like the device
limit); `Castmill.Quotas.get_network_storage_used/1` returns the bytes in use.

### Storage quota lock and reservations

A check alone is racy: two writers can both pass it and together exceed the
limits. Every storage writer therefore checks again with
`Castmill.Quotas.reserve_storage/2` inside the transaction that commits its
usage. It takes `Castmill.Quotas.lock_storage/1` (a transaction advisory lock
on the organization's network, or on the organization when it has none) and
then runs `check_storage/2`, so writers in a network are serialized until the
usage they add is committed.

Lock order: `lock_storage/1` first takes the organization row lock
(`Castmill.Organizations.lock_organization/1`, `FOR SHARE`), which must come
before any lock on, or insert of, a row of the organization (media, files,
widgets, widget asset locks). Deleting an organization locks it and then its
rows (deleting a network locks its organizations, then the network
`FOR UPDATE`; agents/systems/SUPPORT-ACCESS.md has its full order), so a
writer that locks a child row first can deadlock with it. Network deletion
first takes its network's organization-set lock exclusively
(`Castmill.Networks.lock_organization_set/2`); writers that lock a network's
organizations (`NetworkAccess.lock_owners/2`) take it shared first, so an
organization created after their locks cannot make them and a deletion wait
on each other. Writers
that need child-row locks before the storage check take
`Organizations.lock_organization/1` explicitly at the start of the transaction
(as `Castmill.Widgets.Authoring` does). Feed locks are the only exception and
may come first, as deletion takes them first too. Only the advisory storage
lock itself should be taken as late as possible.

| Writer | Where the usage is committed under the lock |
|--------|---------------------------------------------|
| Media uploads | `Castmill.Resources.create_media/2` with `reserve_storage: bytes` |
| Feed media copies | `Castmill.Feeds.Media` finalize (the stored copy is deleted if it no longer fits) |
| Widget designer assets | `Castmill.Widgets.Authoring.put_asset/7` via `Packages.lock_assets(slugs, quota: org_id)` |
| Clones' copies of ZIP-uploaded widget assets | `Castmill.Widgets.Authoring.clone/4` with `reserve_storage/2` (a `WidgetStoredAsset` row per copied directory) |

Uploaded media has no files until it is transcoded, so `create_media` records
the upload size in the media's `meta["upload_size"]`
(`Quotas.upload_reservation_key/0`) and sets `medias.reserved_until`
(`Quotas.upload_reservation_expiry/0`). Storage usage counts the upload size
while the media is still `:uploading` or `:transcoding` and `reserved_until`
has not passed (`Quotas.reserving_uploads/1`); once the media is `:ready` its
files count instead (`:failed` media reserves nothing). `:ready` and `:failed`
are terminal however they were set. Only the server sets the size,
`reserved_until` and the status: a client-supplied size is dropped, and
`Resources.update_media/2` (`Media.update_changeset/2`) accepts only the name,
so ordinary media edits (which bump `updated_at`) neither extend nor revive a
reservation.

The reservation ends with one terminal transition, in a single transaction
under the storage quota lock, for both the image and the video transcoder:

- `Castmill.Resources.complete_media_transcode/3` inserts the transcoded file
  records and sets the media `:ready` together (progress updates keep it
  `:transcoding`, even at 100%), so no other writer sees neither or both.
  The outputs can be larger than the upload, so after dropping the media's
  own reservation it runs `Quotas.check_storage/2` on their total under the
  same lock; if they do not fit, the media is set `:failed` instead, no file
  records are stored, the stored outputs are deleted through
  `Castmill.StorageCleanups`, and it returns `{:error,
  :storage_quota_exceeded | :network_storage_exceeded}`.
- `Castmill.Resources.fail_media_transcode/4` sets it `:failed`, via
  `Castmill.Workers.Helpers.fail_transcode/4` once BullMQ will not retry the
  job (an attempt that will be retried keeps the reservation). The transcoder
  queues' BullMQ `on_failed` callback (`Helpers.on_transcode_failed/2`) also
  fails the media when BullMQ fails a job without its processor returning,
  for example a job that stalled too often.

Both transitions clear `reserved_until`. A reservation whose transcoder has
not reported progress for `Quotas.upload_reservation_ttl_hours/0` (24 hours;
each `Resources.update_media_transcode/2` progress update renews
`reserved_until`, and video progress is continuous) stops counting, so a lost
job cannot block uploads forever. `Castmill.Workers.JobRecovery` uses the
same rule: on startup and daily (from the maintenance job,
`Castmill.Workers.FeedMediaCleanup`) it re-enqueues stuck media that still
reserves storage and marks the rest `:failed`. Failure messages are cut to
the column's 255 characters so a long decoder error can't stop the failure.

Each transcoder output is tracked as a `"file"` storage cleanup with its
`media_id` right after it is stored (`Helpers.track_outputs/3`): kept while
the media is transcoding, then deleted unless a file record uses it, so the
outputs of an attempt that fails for good, crashes, or whose media or
organization is deleted are not left behind.

Transcoders only change a media that still reserves storage
(`Quotas.reserving_uploads/1`, used by `Resources.update_media_transcode/2`
for the start, progress, completion and failure updates). A late job for a
media that is already `:ready` or `:failed`, or whose reservation lapsed, is
skipped, so it can never bring the media back and store files past the
limits without reserving storage again.

A cheap unlocked `check_storage/2` may still run first to refuse early
(before uploading or downloading).

## Changing Quotas

The dashboard API (`/dashboard/organizations/:id/quotas`) is read-only; its
retired write routes answer 405. Quotas are changed server-side only:

- Phoenix Admin: an organization's **Quotas** tab sets or removes overrides
  (`Castmill.Quotas.set_organization_quota/3`), and a network's **Limits** tab
  sets its device and storage limits.
- Code: `Castmill.Quotas` and `Castmill.Networks.set_device_limit/2` /
  `set_storage_limit/2` (network tooling, SaaS add-ons).

The dashboard cannot move an organization to another network or parent
organization (only `name`, `logo_media_id`, `default_role` and
`visibility_mode` are accepted there), so organizations cannot leave their
network's limits.

## Core Modules

### Context Module
- **`Castmill.Quotas`** - Main context module with all quota operations

### Schema Modules
Located in `lib/castmill/quotas/`:

| Module | Table | Purpose |
|--------|-------|---------|
| `Castmill.Quotas.Plan` | `plans` | Defines named plans (e.g., "Basic", "Pro", "Free") |
| `Castmill.Quotas.PlansQuotas` | `plans_quotas` | Links plans to specific resource quotas |
| `Castmill.Quotas.PlansOrganizations` | `plans_organizations` | Assigns plans to organizations |
| `Castmill.Quotas.QuotasNetworks` | `quotas_networks` | Direct quotas for networks |
| `Castmill.Quotas.QuotasOrganizations` | `quotas_organizations` | Organization-specific quota overrides |

## Database Schema

```
┌──────────────────┐     ┌─────────────────────┐     ┌──────────────────┐
│      plans       │     │    plans_quotas     │     │     networks     │
├──────────────────┤     ├─────────────────────┤     ├──────────────────┤
│ id               │────<│ plan_id             │     │ id               │
│ name             │     │ resource (string)   │     │ default_plan_id  │──┐
│ network_id       │     │ max (integer)       │     │ ...              │  │
│ timestamps       │     └─────────────────────┘     └──────────────────┘  │
└──────────────────┘                                                       │
        │                                                                  │
        └──────────────────────────────────────────────────────────────────┘

┌────────────────────────┐     ┌─────────────────────────┐
│  plans_organizations   │     │  quotas_organizations   │
├────────────────────────┤     ├─────────────────────────┤
│ plan_id                │     │ organization_id         │
│ organization_id        │     │ resource (string)       │
└────────────────────────┘     │ max (integer)           │
                               └─────────────────────────┘

┌─────────────────────┐
│   quotas_networks   │
├─────────────────────┤
│ network_id          │
│ resource (string)   │
│ max (integer)       │
└─────────────────────┘
```

## Key Functions

### Reading Quotas

```elixir
# Get quota for a specific resource in an organization
Castmill.Quotas.get_quota_for_organization(organization_id, resource)

# Get quota for a specific resource in a network
Castmill.Quotas.get_quota_for_network(network_id, resource)

# Get all quotas for an organization
Castmill.Quotas.list_quotas(organization_id)

# Get all quotas for a network
Castmill.Quotas.get_all_quotas_for_network(network_id)
```

### Checking Quota Usage

```elixir
# Check if organization has enough quota
Castmill.Quotas.has_organization_enough_quota?(organization_id, resource, amount)

# Check if network has enough quota
Castmill.Quotas.has_network_enough_quota?(network_id, resource, amount)

# Get current usage for a resource (count for most resources, bytes for :storage;
# storage includes media files, copied data feed media and widget designer
# assets, see WIDGET-AUTHORING.md)
Castmill.Quotas.get_quota_used_for_organization(organization_id, schema_module)
Castmill.Quotas.get_quota_used_for_organization(organization_id, :storage)
```

### Byte-safe Quota Lookups

Storage and max_upload_size quotas are stored in **MB** in the database, but file
sizes and usage are measured in **bytes**. Use `get_quota_for_organization_bytes/2`
to get quotas already converted to bytes so comparisons are unit-safe:

```elixir
# Returns bytes for storage/max_upload_size, raw count for everything else
Castmill.Quotas.get_quota_for_organization_bytes(organization_id, :storage)
Castmill.Quotas.get_quota_for_organization_bytes(organization_id, :max_upload_size)
Castmill.Quotas.get_quota_for_organization_bytes(organization_id, "medias")  # unchanged
```

Prefer this over `get_quota_for_organization/2` whenever you are comparing a quota
limit with byte-level usage (uploads, storage totals, etc.).

### Managing Plans

```elixir
# Create a plan with quotas
Castmill.Quotas.create_plan("Pro", network_id, [
  %{resource: "devices", max: 100},
  %{resource: "storage", max: 1024}       # 1024 MB = 1 GB
])

# List plans
Castmill.Quotas.list_plans()
Castmill.Quotas.list_plans(network_id)

# Delete a plan
Castmill.Quotas.delete_plan(plan_id)

# Assign plan to organization
Castmill.Quotas.assign_plan_to_organization(plan_id, organization_id)

# Set network's default plan
Castmill.Quotas.set_network_default_plan(network_id, plan_id)
```

### Managing Quotas Directly

```elixir
# Add/update network quotas
Castmill.Quotas.assign_quota_to_network(network_id, resource, max)
Castmill.Quotas.update_quota_for_network(network_id, resource, max)

# Add/update organization quota overrides
Castmill.Quotas.add_quota_to_organization(organization_id, resource, max)
Castmill.Quotas.update_quota(quotas_organization, %{max: new_max})
```

## Resource Types

The `resource` column in all quota tables uses `Ecto.Enum`, which means:

- **In Elixir code**: resources are **atoms** (`:medias`, `:storage`, `:max_upload_size`, etc.)
- **In the database**: Ecto.Enum stores them as their **string** representation (`"medias"`, `"storage"`, etc.)
- **In queries**: both atoms and strings work — Ecto.Enum coerces strings to the matching atom before querying, so `get_quota_for_organization(org_id, "medias")` and `get_quota_for_organization(org_id, :medias)` are equivalent.

The full list of allowed values (defined identically in `PlansQuotas`, `QuotasNetworks`, and `QuotasOrganizations`):

| Resource | Atom | Description | Unit |
|----------|------|-------------|------|
| organizations | `:organizations` | Number of organizations | count |
| medias | `:medias` | Number of media items | count |
| playlists | `:playlists` | Number of playlists | count |
| channels | `:channels` | Number of channels | count |
| channels_entries | `:channels_entries` | Number of channel entries | count |
| devices | `:devices` | Number of devices | count |
| users | `:users` | Number of people in the organization (AI agents excluded) | count |
| teams | `:teams` | Number of teams | count |
| layouts | `:layouts` | Number of layouts | count |
| feeds | `:feeds` | Number of data feeds (default 20 per plan) | count |
| automations | `:automations` | Number of automations (default plan: 50) | count |
| automation_rules | `:automation_rules` | Rules across all automations (default plan: 500) | count |
| tags | `:tags` | Number of tags (default plan: 500) | count |
| tag_groups | `:tag_groups` | Number of tag groups (default plan: 50) | count |
| agents | `:agents` | Number of AI agents (default plan: 5); agents do not count as `users` | count |
| storage | `:storage` | Total file storage quota | **MB** |
| max_upload_size | `:max_upload_size` | Max upload size per file | **MB** |

> **MB vs bytes**: The `max` value for `storage` and `max_upload_size` is stored
> in megabytes. However, `get_quota_used_for_organization(:storage)` returns
> **bytes** (sum of file sizes). Use `get_quota_for_organization_bytes/2` for
> comparisons — it converts MB resources to bytes automatically and passes
> through count-based resources unchanged.

## Integration with Billing (castmill-saas)

When using the billing addon in castmill-saas, the quotas system integrates with Stripe subscriptions:

1. **Plan Mapping**: Stripe subscription plans map to Castmill plans by name
2. **Subscription Changes**: When a subscription changes, `update_organization_plan` updates the `plans_organizations` association
3. **Cancellation**: When cancelled, organization is moved to "Free" plan

```elixir
# In CastmillBilling module
defp find_or_create_plan(name) do
  case Castmill.Repo.get_by(Castmill.Quotas.Plan, name: name) do
    nil ->
      %Castmill.Quotas.Plan{}
      |> Castmill.Quotas.Plan.changeset(%{name: name})
      |> Castmill.Repo.insert()
    plan ->
      {:ok, plan}
  end
end

defp update_organization_plan(org_id, plan_id) do
  import Ecto.Query
  
  # Remove existing plan associations
  from(po in Castmill.Quotas.PlansOrganizations, where: po.organization_id == ^org_id)
  |> Castmill.Repo.delete_all()

  # Add new plan association
  %Castmill.Quotas.PlansOrganizations{}
  |> Castmill.Quotas.PlansOrganizations.changeset(%{
    organization_id: org_id,
    plan_id: plan_id
  })
  |> Castmill.Repo.insert()
end
```

## Usage Pattern in Controllers

```elixir
# Check quota before creating a resource
def create(conn, params) do
  org_id = params["organization_id"]
  
  if Castmill.Quotas.has_organization_enough_quota?(org_id, "devices", 1) do
    # Proceed with creation
  else
    conn
    |> put_status(:forbidden)
    |> json(%{error: "Quota exceeded for devices"})
  end
end
```

## Important Notes

1. **Fallback Behavior**: If an organization has a plan but the plan doesn't define a quota for a requested resource, it falls back to the network's default plan, not zero.

2. **Storage Calculation**: Storage quota is calculated by summing file sizes from `files` table via `files_medias` join.

3. **User Count**: User quotas count entries in `organizations_users` join table, not the users table directly. Only active memberships count; AI agents and network support staff with a support grant (`support_grant_id` set, see `SUPPORT-ACCESS.md`) are free until made permanent members.

4. **Plans are Network-Scoped**: Plans belong to a network via `network_id` field.

5. **One Plan Per Organization**: An organization can only have one plan assigned at a time (enforced by unique constraint).

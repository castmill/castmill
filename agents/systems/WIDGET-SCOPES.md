# Widget Scopes

Widgets are scoped so each organization only sees and uses the widgets meant for it.
This matters for multi-tenant deployments: for example, one real-estate agency must
never see another agency's templates.

## Scopes

| Scope        | Columns                                   | Available to                                 | Managed by                         |
| ------------ | ----------------------------------------- | -------------------------------------------- | ---------------------------------- |
| System       | `is_system = true`, no owner              | Every organization                           | Migrations, seeds, widget loader   |
| Network      | `network_id`                              | Organizations of that network                | Network admins (`/network/widgets`, uploads), SaaS addons |
| Organization | `organization_id`                         | That organization only                       | Its admins and managers (upload, designer) |
| Unassigned   | `is_system = false`, no owner             | No organization                              | Root admin (assign a scope)        |

A system or network widget with `restricted = true` is only available to the
organizations listed in `widgets_organizations` (per-organization enablement). For
example, a network-wide real-estate widget enabled only for configured offices.

Database constraints keep the scope consistent: a widget has at most one owner,
system widgets have no owner, and organization widgets cannot be restricted.

## Rules

- `Castmill.Widgets.available_query/1` is the single definition of availability,
  including network curation of system widgets (see below). Use
  `list_available_widgets/2`, `get_available_widget/2`, `get_available_widget_by_slug/2`
  and `available?/3` in organization-facing code, never `list_widgets/1` or
  `get_widget/1`.
- Dashboard endpoints (`/dashboard/organizations/:id/widgets...`) require membership
  (`widgets` `:list`/`:show`) and return 404 for widgets that are not available.
- Organizations can only update (name/description), author (drafts, see
  [WIDGET-AUTHORING.md](./WIDGET-AUTHORING.md)) and delete widgets they own
  (`get_organization_widget/2`); admins and managers may (widgets `:update` in
  `Permissions`). System and network widgets are cloned instead.
- Widgets created in the designer are unpublished (`published = false`) until
  their first publish: `available?/3` (playlist insertion) refuses them and the
  widget list leaves them out unless `drafts=true` (the widgets page).
- Organization uploads always create organization widgets; scope fields in a
  `widget.json` are ignored.
- Playlist items can only use widgets available to the playlist's organization
  (`Resources.insert_item_into_playlist/6` checks with a share lock).
- Integration endpoints and OAuth start check that the integration's widget is
  available to the organization. Widget-scoped credentials must belong to an
  integration of the configured widget.
- Network-admin organization integration settings are derived from available widgets,
  including organization-owned widgets. Revoking access hides settings without deleting
  their saved values; stale saves for unavailable keys are rejected.
- The API adds `scope` and `can_manage` to widgets for the requesting organization
  (`Castmill.Widgets.put_access/2`); the dashboard shows the scope and only allows
  deleting widgets with `can_manage`.

## Changing scope (trusted callers)

Use `Castmill.Widgets.set_widget_scope/2`, `enable_widget_for_organization/2` and
`disable_widget_for_organization/2` (root admin, network tooling, SaaS addons).
They refuse (`{:error, {:in_use, organization_ids}}`) any change that would leave an
organization with playlist items using a widget it can no longer use, so playlists
never reference unavailable widgets. Enable the organizations first, then restrict.
`set_widget_scope/2` key-share locks the widget's current and new owners
(`NetworkAccess.lock_owners/2`: organizations, then networks) before the widget
row, the order organization and network deletion use, so they never deadlock.

## Network curation (network admins)

Root administrators can manage network admins in the Phoenix admin tool at
`/admin/networks/:id/admins`. Add an existing user by email; a user outside the
network is also added as a network member. Removing an admin demotes them to a
member without removing them from the network. The admin tool requires a root
admin passkey and uses a separate admin session. Root email/password credentials
can only bootstrap the first passkey, not bypass an enrolled key. See the backend
[admin passkey setup and recovery guide](../../packages/castmill/README.md#admin-passkeys).

Network admins curate the widget catalog of their network at `/network/widgets` in
the dashboard (`Castmill.Widgets.NetworkAccess`), for example to hide widgets for
services that are unavailable in their region or that need a subscription they don't
offer. Every system widget the platform offers to the network and every network-owned
widget has one access mode:

| Mode       | Meaning                                                                    |
| ---------- | -------------------------------------------------------------------------- |
| `all`      | Every eligible organization, including organizations created later        |
| `except`   | Every eligible organization except the listed ones; new ones are included |
| `selected` | Only the listed organizations; new ones are not included                  |
| `hidden`   | No organization of the network                                             |

The mode is stored per network, so a network never affects others:
`network_widget_policies` (network, widget, mode) and `network_widget_organizations`
(the listed organizations: excluded for `except`, included for `selected`). No policy
row means `all`. `available_query/1` applies the policy on top of the platform scope
for both system and network widgets.

Rules:

- Core widgets (`image`, `video`, `layout-widget`) are always available because
  playlists and media depend on them (`{:error, :core_widget}`).
- Platform-restricted system widgets (`restricted = true`) are only listed if the
  platform offers them to at least one organization of the network, and only those
  organizations are eligible.
- Network widgets restricted through `widgets_organizations` (for example by the scope
  backfill) are presented as `selected`/`hidden`; their first change opens that owner
  restriction and moves them to a network policy.
- Switching modes never changes who can use the widget: `all` → `except` starts without
  exclusions, `except`/`all` → `selected` lists the organizations that can currently
  use it. Turning an organization off for an `all` widget excludes it (`except`), so
  organizations created later still get it. Turning one on for a hidden widget selects it.
- Bulk changes (`%{search: text, enabled: boolean}`) apply to every eligible
  organization matching the search, not just the loaded page.
- Like other scope changes, curation refuses changes that would leave organizations
  with playlist items using a widget they can no longer use. The API answers 409 with
  the names of those organizations.

Dashboard API (network admins only, scoped to the caller's network):

| Method & path                                        | Purpose                                     |
| ---------------------------------------------------- | ------------------------------------------- |
| `GET /dashboard/network/widgets`                     | Paginated list with access summaries (`access`, `listed_count`, `enabled_count`), counts per mode; `search`, `kind`, `access` filters |
| `GET /dashboard/network/widgets/:id/organizations`   | Paginated eligible organizations with `enabled`/`in_use`; `search`, `status` filters |
| `PUT /dashboard/network/widgets/:id/access`          | Set the mode (`access`: `all`, `except`, `selected`, `hidden`) |
| `PATCH /dashboard/network/widgets/:id/organizations` | `enable`/`disable` ids, or `all_matching` with `enabled` and `search` |

The page is a master/detail view built for hundreds of widgets and organizations:

- Widget list: server-side search and filters, incremental loading, icons and access
  summaries.
- Access modes as four cards; hiding asks for confirmation.
- Organizations table (shared `Table`, `Pagination` and `SelectionActionBar`): search,
  status filter, per-row access switch, row selection for bulk changes, and
  "enable/disable all matching" with confirmation. In-use organizations are locked
  with an explanation.

Deleting an organization widget removes its playlist items through
`Resources.remove_item_from_playlist/2`, repairing the playlists' linked lists.

## Slugs and assets

Slugs stay globally unique; uploads check the slug before storing assets, so an upload
cannot overwrite another widget's assets. Slugs must match
`^[A-Za-z0-9][A-Za-z0-9_-]*$` (`AssetStorage.valid_slug?/1`) because they are used as
asset directory names.

## Migration of existing widgets

`AddWidgetScopes` (with `Castmill.Widgets.ScopeBackfill`) infers owners for existing
non-system widgets without widening access:

- used by one organization: organization widget,
- used by several organizations of one network: restricted network widget enabled
  for exactly those organizations,
- used across networks: restricted system widget enabled for those organizations,
- unused: unassigned.

`location-display-demo` and `intro` (shipped with the platform) become system widgets.
The widget loader (`WidgetsLoader`) always stores the widgets it loads as system
widgets.

## Network widget packages

Network admins upload widget packages as network widgets
(`POST /dashboard/network/widgets`, `Castmill.Widgets.Packages`), so new widgets
(e.g. a customer's listing template) need no deploy:

- The server sets the scope (`network_id` of the admin's network) and ignores scope
  fields and `meta.managed_by` in the package. New widgets start `hidden`.
- A package with the slug of one of the network's widgets is a new version: the widget
  is updated in place (fields the package omits are reset) and keeps its access.
  Slugs of other scopes or networks are refused (`slug_taken`), and so are widgets
  with `meta.managed_by` (installed by the platform, e.g. castmill-saas at deploy).
- A declared `integration` (top level or `meta.integration`) must name an installed
  fetcher (`Fetchers.*`, checked with `Refresh.fetcher_module/1`), and its `config`
  can't set `fetcher_module` or `endpoint` (`Integrations.validate_integration_meta/1`),
  so packages never reach the unrestricted `do_fetch_integration_data/2` fallback. It
  is created or updated with the widget (`Integrations.sync_integration_from_meta/1`),
  so its organization settings can be set before first use. A new version can't
  rename or remove it (its credentials, cached data and polling belong to it). After
  a new version commits, `IntegrationPoller.reconcile_schedulers/1` removes its
  polling schedulers when it became on-demand, or moves them to its new interval.
- `Packages.incompatible_items/2` refuses a version if saved `widgets_config`
  options or data (absent data is skipped) would fail `Schema.validate_data/2` or the
  editable-text overrides (`TextOverrides.validate/2`) with the new definition (409
  `incompatible`). The check and save run under the widget's `FOR UPDATE` lock;
  playlist insertions and `Widgets.update_widget_config/4` hold `FOR SHARE` on it
  through validation and commit. Deletion checks usage under the same lock. After a
  new version, the upload endpoint notifies the playlists using the widget
  (`PlaylistController.notify_devices_of_playlist_update/1`).
- Assets go to `Castmill.PublicStorage` under content-hash keys
  (`widget-assets/<slug>/<hash>/<path>`); `{{asset:category.name}}` placeholders are
  replaced with their URLs (`PackageProcessor.resolve_asset_references/2`, also used
  for organization uploads, where files stay under `/widget_assets/<slug>/`). The
  URLs are absolute and replaced before the widget is validated, so `url` options
  can default to an asset.
- Every upload is stored in `widget_packages` (the last 10 versions) for download,
  with the storage keys of its assets (`asset_keys`). Network admins can delete an
  uploaded widget that no playlist uses. Assets that no kept version and no saved
  playlist item (options/data, e.g. a copied asset default) uses are deleted
  from storage after a refused upload, when old versions are dropped and when the
  widget is deleted (failed deletes are logged). Storing, committing and cleaning up
  a slug's assets hold a per-slug advisory transaction lock, so cleanup never deletes
  an asset a concurrent upload stored but has not committed yet.

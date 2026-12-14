# Widget Authoring

Organizations create and edit their own widgets in the dashboard designer and
through MCP tools. Both edit a **server-side draft**; players only see a
widget's **published** version. This document covers the backend: the context
(`Castmill.Widgets.Authoring`), its dashboard routes, the designer channel and
the MCP tools that map onto those routes. The designer UI builds on them.

| Piece                    | Location                                                                                                           |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| Context                  | `Castmill.Widgets.Authoring` (`lib/castmill/widgets/authoring.ex`)                                                 |
| Op language (pure)       | `Castmill.Widgets.Authoring.Ops`                                                                                   |
| Starters                 | `Castmill.Widgets.Authoring.Starters`, `priv/widget_starters/*.json`                                               |
| Draft and op log schemas | `Castmill.Widgets.WidgetDraft`, `WidgetDraftOp` (`widget_draft.ex`)                                                |
| Shared op cases          | `packages/player/tests/fixtures/widget-ops-cases.json`                                                             |
| TypeScript op mirror     | `applyOps` in `@castmill/player/lint` (`src/widgets/template/authoring/ops.ts`)                                    |
| Validation               | `Castmill.Widgets.Validation` ([WIDGET-TEMPLATE-LINT.md](./WIDGET-TEMPLATE-LINT.md))                               |
| Versions, assets, notify | `Castmill.Widgets.Packages` ([WIDGET-SCOPES.md](./WIDGET-SCOPES.md#network-widget-packages))                       |
| Dashboard routes         | `CastmillWeb.WidgetAuthoringController`                                                                            |
| Live sync and presence   | `CastmillWeb.WidgetDesignerChannel`, `CastmillWeb.Presence`                                                        |
| MCP tools and prompts    | `CastmillWeb.MCP.Tools`, `CastmillWeb.MCP.Prompts` ([AI-AGENTS-MCP.md](./AI-AGENTS-MCP.md#widget-authoring-tools)) |

## Who may author

- Only an organization's **own** widgets have drafts (`get_organization_widget/2`).
  System and network widgets stay read-only for organizations: `clone/4` them.
- Admins and managers author (widgets `:create`/`:update` in
  `Castmill.Authorization.Permissions`; editors and publishers have them too).
  The context checks ownership. Callers check the role:
  `WidgetAuthoringController.check_access/3` (also for MCP, through the
  Dispatcher) and the designer channel's join. `PATCH /organizations/:id/widgets/:id` now follows the matrix
  (`has_access(..., "widgets", :update)`) instead of admins only.

## Draft document

One `widget_drafts` row per widget. Its document, addressed by ops, has these
sections (`WidgetDraft.sections/0`):

| Section          | Content                                                                      |
| ---------------- | ---------------------------------------------------------------------------- |
| `template`       | The template; every node has a stable, unique `$id` (8 base32 characters)    |
| `options_schema` | As on the widget                                                             |
| `data_schema`    | As on the widget                                                             |
| `translations`   | As on the widget (`{locale: {name, description, options: {key: {label}}}}`)  |
| `fonts`          | `[{name, url, optional}]`; URLs may be `{{asset:fonts.x}}`                   |
| `assets`         | The asset manifest `{category: {name: {path, url, key}}}`, read-only for ops |
| `fixtures`       | Sample data `[{name, options, data}]` (unique names)                         |
| `active_fixture` | The fixture previews and validation use: `null` or the name of a fixture     |
| `settings`       | `description`, `aspect_ratio`, `update_interval_seconds` (5-3600)            |

Sections can't be removed (`{:invalid_document, "<section> can't be removed"}`):
replace `active_fixture` with `null` to clear it, so the saved draft matches the
broadcast ops. Asset uploads to a widget without a valid slug (stored asset
keys are under it) are refused with `{:invalid_asset, message}`.

A draft may hold incomplete fonts, but the report has a `field` error (which
blocks publishing) for each font without a non-empty `name` and `url`.

The widget's `name` stays on the widget row (it is globally unique; rename with
the existing `PATCH`). `revision` increments on every write. `asset_keys` lists
the public storage keys the manifest uses; `Packages.release_assets/3` keeps a
key while any draft or kept version uses it. `updated_by_id` records the last
writer. Agents are users, so it also records an agent.

`{{asset:category.name}}` placeholders stay as written in the draft. They are
resolved at publish, and in the validation report, from the manifest entries'
`url` (`PackageProcessor.resolve_asset_references/2`, the same resolver uploads
use). So players only ever get absolute URLs, and device pre-caching and legacy
players work unchanged. Anything written as a placeholder (`{{asset:...}}`,
also without a category or with spaces in the name) must resolve: a malformed
one is an error like an unknown one, never published as a literal URL
(`PackageProcessor.asset_reference_errors/2` lists them all with their paths).
MCP `validate_widget` warns of placeholders in an inline widget, which has no
manifest to resolve them against.

Direct asset URLs are not placeholders and are checked less: a write that
makes the draft reference a stored-asset directory (`widget-assets/<slug>/<hash>/`)
that no longer exists is refused (`invalid_document`), but only the directory
is checked, not the file name, and local ZIP-asset URLs
(`/widget_assets/<slug>/...`) are not checked at all. Prefer placeholders.

## Ops: the only write path

`Authoring.apply_ops(org, actor, widget_id, base_revision, ops)` is the only
way to change a draft's document. Ops are a JSON Patch (RFC 6902) subset:
`add`, `remove`, `replace`, `move`, `copy`, `test`. A `path` (and `from`) is
either:

- a JSON pointer into the document (`/template/components/0/style/color`,
  `/fixtures/0/data/title`), or
- a node address: `node:<$id>` or `node:<$id>/<pointer>`
  (`node:k3f9a2ab/style/color`).

Rules (`Ops`):

- A write is atomic. The first failing op fails the write as
  `{:invalid_op, index, message}`. A document that loses its shape, such as a
  template without `type`, an unknown setting or duplicate fixture names, is
  `{:invalid_document, message}`.
- Ops can't write `$id` keys or `/assets` (the asset API manages it), and can't
  replace the whole draft.
- A batch has at most `limits.opsPerBatch` ops (500; `{:invalid_op, nil, _}`
  otherwise). While a batch applies, the template's node skeleton (paths and
  `$id`s) is computed once and kept across ops that don't write where nodes
  are (a node, its `component` or `components`), so tests and edits of
  `style`/`opts`/settings don't rescan the template under the draft lock.
  Each op that adds, moves or removes nodes scans the template again, and a
  batch scans at most `limits.nodeScansPerBatch` nodes (500,000, about half a
  second; `{:invalid_op, index, _}` at the op that goes over), so large
  templates take fewer such ops per batch.
- `add`, `copy` and `replace` give a new `$id` to nodes that have none or a
  taken one, so a copy never steals the original's. Results report these as
  `assigned_ids`. `move` keeps ids, except ids the template already has
  (a value moved in from outside the template).
- Ops can't grow the document past a budget: 8,000,000 bytes of JSON and a
  template of `limits.templateBytes / 18` nodes (as many as fit in the template
  size limit), nested at most `limits.templateDepth` levels deep (checked
  before anything builds the paths of a value's nodes; drafts are created only
  from templates within it). Each op is checked before it runs, from the sizes
  of what it adds and removes (including what it overwrites). Nodes that will
  get a new `$id` count the bytes it adds (its eight characters over the
  replaced `$id`'s value, or the whole member when they have none); moved
  nodes keep theirs and count none,
  so reorders still apply at the byte budget. Only values written where nodes
  go (the template, a node's `component`, an element or array of its
  `components`) count as nodes, so edits of `style` or `opts` still apply to a
  template at the node limit. Adds and removals count a value's
  key and separator the same way (an object member its key as encoded JSON,
  with its quotes and escapes, and colon; a comma only when its container
  holds other members, since the only member of a container has none), so the
  estimate is the exact size: replacing a value only adds the size difference
  and no sequence of ops lowers the estimate below the real size;
  copies of a value into itself can't blow up a write. Ops that
  shrink a document already over budget still apply. The writes the server
  makes for an op of its own (asset manifest entries, the description that
  `update_details/4` syncs) keep the same rule (`Ops.check_budget/2`) and
  fail with `{:invalid_document, message}`.
- Every write runs `Validation.report/2` on the compiled draft, with the active
  fixture's data and options as sample values (`data` and `options` errors,
  validated like `put_fixture/5`, missing ones as empty), and returns it. Template findings get a
  `node_id` (`bindings` findings carry the JSON pointer of the value, so it is
  the component containing it). Each unresolvable or malformed placeholder is
  an `asset` error at the pointer of its string (with its `node_id` in the
  template), built and budgeted like the other findings (clipped params, report
  byte and count limits); the schema values holding one are left out of the
  schema checks so they aren't also reported as type errors. Drafts with errors are saved; they can't be published.
- Every write is broadcast on PubSub `widget_designer:<widget_id>` as
  `{:widget_draft, %{widget_id, revision, ops, actor_id, actor_name}}`. `ops`
  is nil for discard, publish (which also adds `published_version`) and
  writes that gave new nodes `$id`s, since the ops don't carry them. The
  designer channel pushes it (see below).

### Revisions, rebase and conflicts

The draft row is locked (`FOR UPDATE`) for each write. Each write is logged in
`widget_draft_ops` with the keys it **touched**; the last 100 writes are kept.

When `base_revision` is older than the draft, the ops apply to the current
draft if their keys are disjoint from the keys touched since `base_revision`.
Otherwise the result is `{:error, :conflict, current_draft}`, and the client
re-applies its pending ops on the new revision, guarded by `test`. A revision
that is no longer logged, a future revision, or ops that no longer apply also
conflict.

Keys are JSON pointers **anchored to the deepest template node** that contains
them: `#k3f9a2ab/style/color`, `#k3f9a2ab` for a whole node, `/settings/x`
outside the template. Two keys overlap when one is a segment prefix of the
other. The anchoring has these effects:

- Edits of different nodes, or of a node that was moved, commute.
- Adding or removing an array element writes the whole array
  (`#<parent>/components`).
- Overwriting or removing a value (`replace`, `remove`, or `add`/`copy`/`move`
  onto an existing key) writes its **position** (the array for an element,
  `/template` for the root, else its key anchored to the node containing it)
  and every node inside it (`#<id>`), so it conflicts with concurrent edits of
  its descendants and with stale paths that would now reach the replacement.
- A `move` out of the template (into a fixture, say) also writes every node it
  takes out (`#<id>`); moves within the template keep commuting with edits.
  A `move` onto its own location (`from` and `path` resolve to the same
  value) changes nothing: it writes no keys and reads the positions of both.
- Ops also **read** keys, which are compared but not logged: `test` and `copy`
  sources with every node inside them, and the positions a path goes through:
  every array an index goes through and every template node a JSON pointer
  goes through (`/template`, `#<parent>/component`). A stale pointer-addressed
  op (`/template/components/1/...`) therefore conflicts once what it goes
  through changed. A node-addressed op does not, because it is resolved
  against the current draft.
- `discard_draft/3` touches `""` (everything).

### TypeScript mirror

`applyOps(document, ops)` from `@castmill/player/lint` applies ops with the same
semantics (paths, `$id` assignment, errors, `touched` and `reads` keys) without
mutating the document, so the designer applies its own and remote ops locally.
It returns `{ok: true, document, touched, reads, assignedIds}` or
`{ok: false, index, message}`. Also exported: `templateNodes`, `resolvePath`,
`nodeIdAt`, `assignIds`, `stripIds` and `newId`. `tests/widget-ops.spec.ts`
runs the shared cases against it (the parity test; keep both in step).

## Publish

`Authoring.publish(org, actor, widget_id, base_revision)` takes the slug's
asset lock, the widget row lock (which playlist items share while saving their
options) and the draft lock, in that order. Then it:

1. refuses a draft that is not at `base_revision` (`{:error, :conflict, draft}`);
2. compiles it: strips `$id`s, resolves placeholders, and maps settings to widget fields;
3. refuses validation errors (`{:invalid, report}`);
4. refuses versions that would break saved playlist items
   (`Packages.incompatible_items/2`, `{:incompatible, items}`);
5. saves the widget (`Widget.changeset`, `published: true`) and records a
   package version (`Packages.record_version/3`). The version's content is the
   draft as a `widget.json` with placeholders and manifest, plus `asset_keys`
   and `asset_dirs` (the stored-asset directories the saved widget row
   references, e.g. another widget's assets used by URL, indexed in
   `widget_asset_dir_refs` so they stay while the version is kept; deleting the
   widget releases them right away, and versions recorded before the column
   existed, JSON and ZIP, were backfilled from their content; a ZIP's
   `widget.json` over 10 MiB is scanned while inflating, not skipped);
6. after commit, releases the assets and directories of pruned versions and notifies the
   playlists using the widget (`Packages.notify_playlists/1`, the same path as
   network package updates).

The draft is kept as it is. `discard_draft/3` resets it to the published
version (taking publish's locks): the latest package's `widget.json`, which
keeps the `{{asset:...}}` placeholders, when it compiles to the widget's
template (else the widget's fields), with new node `$id`s. A never-published
widget has nothing to reset to (`:not_published`).

Transactions touch the widget tables in different orders (a publish locks
the widget, then its draft and packages; an install and an asset release read
`widget_deferred_assets` first), so no single lock order fits them all. A
migration that locks several of them (DDL, creating or dropping triggers)
first runs `Castmill.Repo.lock_tables_sql(tables, mode)`, which takes them
all at once with `NOWAIT`, retrying until none is taken, so it never holds
one while waiting for another (a deadlock).

## Unpublished widgets

`create_widget/3` and `clone/4` create widgets with `published = false` and a
placeholder template that is never played.

- `Widgets.available?/3` requires `published`, so playlist insertion
  (`Resources.insert_item_into_playlist`) refuses them.
- `list_available_widgets/2` and `count_available_widgets/2` leave them out
  unless `drafts: true`. `GET /organizations/:id/widgets?drafts=true` is used
  only by the widgets page (`widgets.service.ts`). The playlist widget chooser
  and MCP `list_widgets` use the default.
- `published` is part of the widget JSON.

## Create and clone

- `create_widget(org, actor, attrs)` takes `name` and optional `description`
  and `aspect_ratio`, plus either `starter` or the draft sections (`template`,
  `options_schema`, `data_schema`, `fonts`, `translations`, `fixtures`,
  `active_fixture`, `settings`).
- `create_widget/3` and `clone/4` refuse a document over the budget ops keep
  (`Ops.check_budget/1`: nesting depth, node count and bytes, counting the
  `$id` each node will get) with `{:invalid_document, message}`, before the
  name lock is taken. A clone that rewrites local-asset URLs to its own
  (possibly longer) slug checks the rewritten document again before storing it.
- Names and slugs are made unique globally (`Name (2)`, `name-2`), so a name
  taken by another organization neither fails nor leaks. Names are compared
  ignoring case, and a taken name that is a numbered copy (its base without
  ` (n)` exists, or was shortened to fit the suffix) is numbered from its base
  (`Name (3)`, never `Name (2) (2)`). A number that belongs to the name is
  kept: `Report (2024)` clones to `Report (2024) (2)`.
- A starter's own name and description are not copied into the widget's
  translations.
- `clone(org, actor, widget_id, name \\ nil)` works on any widget available to
  the organization. It copies the organization's draft of its own widget, else
  the published version, into a new unpublished widget. The source's
  widget-level name translations are dropped (the clone has its own name);
  description and option translations are kept.
  - Assets are shared by storage key: content-hash keys are immutable, and the
    clone's draft `asset_keys` keep them alive. The source is read inside the
    clone's transaction (the widget row re-read) holding the source slug's
    asset lock and those of the slugs owning its keys
    (`Packages.lock_snapshot/2`), so a concurrent publish is seen whole and the
    keys can't be released before the clone commits. `release_assets/3` uses
    the same helper, so it also locks the owners of deferred keys it retries.
    Locks are only taken in slug order: an owner discovered that sorts before
    a held lock makes the helper roll back to its savepoint (releasing the
    locks it took) and start over with every owner known (bounded attempts).
  - `apply_ops/5` also reads the draft and applies the ops through
    `lock_snapshot/2`: the stored-asset directories the ops newly reference
    by URL or key (`Packages.asset_dirs/1`, any widget's) have their owners
    locked until commit, and an op referencing one already released
    (`Packages.missing_asset_dirs/1`) fails with `invalid_document`.
    `release_assets/3` uses the same unit: it keeps (deferred) every key whose
    content-hash directory is still present, so a key with the same content
    as one still used, or one referenced from any draft or widget field
    (translations and settings included), is never deleted on its own.
    `create_widget/3` from sections locks and checks the directories its
    document references the same way. Writes that stop referencing a
    directory (`apply_ops/5`, `discard_draft/3`, `publish/4` dropping it from
    the widget row, `Packages.delete_organization_widget/2` for the deleted
    widget's row, drafts and playlist items) retry its owner's deferred keys
    after commit (`Packages.release_unreferenced/1`, with
    `Packages.referenced_dirs/1` for a row), so a key kept only by that
    reference is released. Any other removed reference (e.g. a saved playlist
    item's options) is caught by the daily `Packages.release_deferred_assets/0`
    (run by `Castmill.Workers.FeedMediaCleanup`). `missing_asset_dirs/1`
    is one indexed lookup in `widget_asset_dir_refs`: triggers on the source
    tables (`Packages.dir_sources/0`) record the directories each row
    references in the writing transaction, so a check never scans other
    widgets' or tenants' rows. Because that index row is invisible to other
    transactions until the write commits, the trigger also takes a shared
    advisory lock on the owning slug's asset lock (`Packages.lock_slug/1`,
    which `release_assets/3` holds exclusively) for each directory the row
    newly references, in slug order, until commit. A release therefore waits
    for an uncommitted write that adds a reference (e.g. a playlist item
    options save) and then sees it, instead of deleting the file. Lock order
    is always slug, then widget row: playlist item saves lock their widget
    row with `Widgets.share_lock_widget/2` (`available?(.., lock: true)`,
    config updates), which first share-locks the widget's slug and the owners
    of the directories the options/data reference, so the trigger only
    re-acquires locks already held (as do writers holding the slug's lock
    exclusively). Package installs likewise take their own slug exclusively
    and the owners of the directories the package references shared, all in
    slug order before any row (`Packages.lock_assets/2`), after the network's
    organization-set lock (shared; network deletion takes it exclusively,
    `Networks.lock_organization_set/2`), its organizations and the network
    (`NetworkAccess.lock_network/1`): like
    network deletion and authoring writes, they lock organizations before
    asset locks, so an install, a clone and a network deletion never wait on
    each other in a cycle. Authoring writes
    follow one lock order: organization,
    then the asset locks of every owner the current and the new content
    reference (sorted by slug, plus the widget's own slug), then the widget
    row, then the storage quota lock (uploads; taken once the snapshot has
    settled the owner set), then the draft row.
    `with_own_widget` (first draft access, description sync, publish,
    discard, uploads), `apply_ops/5` (and the fixture writes built on it)
    and `clone/4` discover those owners with `Packages.lock_snapshot/3`:
    the snapshot reads (and locks) the rows, and when it reveals an owner
    not locked yet, every lock it took (asset and row) is rolled back to a
    savepoint and it starts over with all the owners known so far, so no
    asset lock is ever awaited while holding a widget or draft row.
    A write that adds a reference after a release committed points at a
    deleted file, like any stale URL.
  - Assets of organization widgets uploaded as ZIPs (`/widget_assets/<slug>/`,
    deleted with the widget) are copied to the clone's directory and its URLs
    rewritten. The copy counts in the organization's storage quota: its bytes
    are reserved with `Quotas.reserve_storage/2` (after the source's row lock,
    before the name lock; `:quota_exceeded` / `:network_storage_exceeded`)
    and recorded as a `WidgetStoredAsset` under `AssetStorage.stored_key/1`
    in the same transaction. `Packages.delete_local_assets/1` deletes the
    directory and that row with the widget (and the `"widget_assets"`
    storage cleanup).
  - The clone does not take over the source's `meta` (its integration). Only
    static, option and feed data carry over.

## Starters

`priv/widget_starters/*.json`, read at compile time. There are eight: Blank,
Headline + image, Announcement, Clock and date, Ticker (scroller), Image
carousel, QR call to action, Big number.

Each starter is a `fontScale`/em template with no lint findings (errors or
warnings). Each one also has:

- options;
- fixtures (inline SVG sample images, so previews need no third-party hosts);
- `previewTime` when it has entrance animations;
- translations of its name, description and option labels in the nine
  dashboard locales.

`Starters.list/0` returns `{id, name, description, aspect_ratio, translations}`.
`get/1` and `document/1` return the draft sections.

To add a starter:

1. Add a JSON file with a unique `id` and `order`.
2. Run `test/castmill/widgets/authoring/starters_test.exs`. It checks the lint,
   validation with every fixture, translations in every locale and
   `previewTime`.

## API summary

| Function                                                                                         | Returns                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create_widget(org, actor, attrs)`                                                               | `{:ok, %{widget, draft, report}}`, `{:error, :unknown_starter \| {:invalid_document, msg} \| changeset}`                                                      |
| `get_draft(org, widget_id)`                                                                      | `{:ok, draft}`, `{:error, :not_found}`                                                                                                                        |
| `apply_ops(org, actor, widget_id, base_revision, ops)`                                           | `{:ok, %{draft, report, assigned_ids}}`, `{:error, :conflict, draft}`, `{:error, :not_found \| {:invalid_op, i, msg} \| {:invalid_document, msg}}`            |
| `discard_draft(org, actor, widget_id)`                                                           | `{:ok, %{draft, report}}`, `{:error, :not_found \| :not_published}`                                                                                           |
| `publish(org, actor, widget_id, base_revision)`                                                  | `{:ok, %{widget, version, report}}`, `{:error, :conflict, draft}`, `{:error, :not_found \| {:invalid, report} \| {:incompatible, items} \| changeset \| msg}` |
| `clone(org, actor, widget_id, name \\ nil)`                                                      | `{:ok, %{widget, draft, report}}`, `{:error, :not_found \| changeset}`                                                                                        |
| `put_fixture(org, actor, widget_id, name, attrs)`, `delete_fixture(org, actor, widget_id, name)` | as `apply_ops/5`, or `{:error, {:invalid_fixture, msg} \| :not_found}`                                                                                        |
| `put_asset(org, actor, widget_id, category, name, filename, body)`                               | `{:ok, %{draft, report, reference}}`, `{:error, :not_found \| {:invalid_asset, msg} \| :quota_exceeded \| :network_storage_exceeded \| reason}`               |
| `delete_asset(org, actor, widget_id, category, name)`                                            | `{:ok, %{draft, report}}`, `{:error, :not_found \| :asset_in_use}`                                                                                            |
| `outline(template)`                                                                              | compact node tree                                                                                                                                             |
| `storage_used(org)`, `network_storage_used(network)`                                             | bytes of designer assets                                                                                                                                      |
| `report(draft)`                                                                                  | `Validation.report/2` map, with `node_id` on findings                                                                                                         |

## Fixtures

`put_fixture(org, actor, widget_id, name, attrs)` creates or updates a fixture
(`options` and `data` are kept when not given; `active: true` makes it the
active fixture) and `delete_fixture/4` removes one (the first remaining fixture
becomes active). Both validate against the draft's schemas
(`Schema.validate_data/3` with `embedded_images: true`, so `url` sample
values may also be safe embedded images, `Schema.embedded_image?/1`;
`{:invalid_fixture, message}`) and write through
`apply_ops/5` on the current revision, guarded by a `test` of the fixture's
name (and `put_fixture/5` by `test`s of both schemas it validated against, so
a concurrent schema change is a conflict), so they log, rebase and broadcast
like any write. `put_fixture/5` stores the options schema defaults (nested
ones too) of the options a fixture does not set, keeping its own values
(`Starters.with_defaults/2`, as starters do),
since previews read options from the fixture. Defaults that are asset
placeholders stay placeholders (they follow a replaced asset); fixture values
are validated, by `put_fixture/5` and the report, with their placeholders
resolved through the manifest as publishing resolves them.

## Assets

`put_asset(org, actor, widget_id, category, name, filename, body)` uploads a
file the template references as `{{asset:category.name}}`:

1. `PackageProcessor.validate_asset/3` applies the package asset rules: the
   category's extensions and size cap (images 1 MB, icons 100 KB, fonts 512 KB,
   styles 50 KB), content that matches the extension (magic bytes; UTF-8 text
   for CSS and SVG), and SVGs without active content or external references
   (they are refused, not rewritten). `Castmill.Widgets.SafeSvg` parses the
   SVG namespace-aware (no DOCTYPE/entities) and allowlists static SVG
   elements; attributes may not be event handlers, and `href`/`url(...)` may
   only point to local `#fragments` or embedded PNG/JPEG/GIF/WebP data.
   Processing instructions and any content after the root element are refused.
2. Under `Packages.lock_assets([slug], quota: org)` (the slug's asset lock,
   then the storage quota lock of the organization's network, held until the
   manifest commits), `Quotas.check_storage/2` charges the file unless its key
   is already stored. Designer assets count toward the organization's `storage`
   quota and the network's storage limit: `widget_stored_assets` keeps one row
   per stored key with its size, organization and network until the file is
   deleted, so keys kept by versions or saved items still count
   (`Authoring.storage_used/1` sums it by organization, `network_storage_used/1`
   by the organization's current network). Deleting the organization clears
   its `organization_id` but keeps the row, so a file a widget still uses keeps
   counting toward the organization's network (`network_id`, updated when the
   organization moves to another network) until it is released; deleting that
   network deletes the row. Every authoring transaction (`with_own_widget`,
   `apply_ops`, `create_widget`, `clone`) share-locks the organization before
   its asset locks, widgets and drafts, so they serialize with its deletion
   and with a network move.
3. `Packages.store_asset/5` stores it in public storage under a content-hash
   key (`widget-assets/<slug>/<hash>/<category>/<file>`); the slug in the key
   owns it (`Packages.key_owner/1`) and its lock guards it.
4. The manifest entry `{path, url, key, size}` is written with an
   `add`/`replace` op on `/assets/...`, logged and broadcast like any write
   (ops can't write `/assets`; only the server does). The key joins the
   draft's `asset_keys`; a replaced file's key leaves it. Replacing a file
   with different content is refused (`:asset_in_use`) while the draft still
   contains the old entry's URL or key (the placeholder follows the new file).

`delete_asset/5` refuses while the draft (any section but `assets`) still
contains the placeholder (found with the resolver's own syntax,
`PackageProcessor.asset_references/1`, so `{{ asset:... }}` with any
whitespace counts), the entry's URL or its key (`:asset_in_use`). Files
are deleted by `Packages.release_assets/3`, holding the locks of the slugs
owning the keys (sorted), once no draft, kept version or saved playlist item of
any widget uses them (clones share keys). Deleting an organization widget
(`Packages.delete_organization_widget/2`) takes its asset lock, locks the
widget row and checks its owner again (a concurrent scope change may have
moved it), collects the keys of its draft and versions
(`Packages.asset_keys/1`) and deletes it in that transaction, then releases
them. Deleting an organization records its `widget_stored_assets` keys and its
own widgets' version/draft keys (`Packages.asset_keys/1`) before they cascade
(a `"widget_asset_keys"` storage cleanup per owning slug) and releases them
with `release_assets/3` after commit, so files no widget uses any more are
deleted from public storage and those still used are kept. Deleting a network
(`Networks.delete_network/1`) records the same cleanups for its
`widget_stored_assets` rows and the widgets of its organizations and network
scope, together with its organizations' media files, feed media and staged
uploads (`Organizations.stored_objects/3`, shared with organization deletion),
before the cascade. It locks in
the global order (its organizations' feeds, the organizations in id order, then
the network) and starts again when an organization or feed appeared before the
network was locked, so no widget or upload is added meanwhile and none
deadlocks with it. Writers referencing the network follow the same order:
network widget access changes (`Widgets.NetworkAccess`) take `FOR KEY SHARE` on
the network's organizations (id order) and the network before the widget lock. The
overlap lookups on `widget_drafts.asset_keys` / `widget_packages.asset_keys`
use GIN indexes, and a release with no keys skips them.

Organization widget names are unique, ignoring case. Every writer that sets
one (authoring create and clone, ZIP uploads, renames) checks it in the
`Widget` changesets under one advisory lock (`"widget-names"`, held until
commit). New widgets (`create_widget/3`, `clone/4`) number a taken name with
one query over its copies (`widgets_lower_name_index`) and a taken slug with
one query over its numbered forms; other writers get a
"has already been taken" error. System widgets (the loader) and network
installs don't check, so an organization's widget can't block them. Lock
order: the organization's row (`Organizations.lock_organization/1`, which the
changesets take before the name check, so ZIP uploads and renames follow it
too), shared asset locks of the owners a row newly references (the same ones
the `widget_asset_dir_refs` trigger takes, taken early), then
`"widget-names"`, then row locks. Slug clashes with writers that don't take
the lock are retried in a savepoint with a fresh slug.
`release_assets/3` returns `{:error, {:not_deleted, keys}}` when a delete
fails, so the cleanup row stays and the daily `StorageCleanups.run/1` retries
it.

Writes that store keys (`put_asset/7`, `Packages.install/3`) first track them
as deferred (`Packages.with_tracked_assets/4`, committed before their
transaction), so a write that stores a file and then fails or dies before
committing leaves it to the next release of the slug. A release running
between tracking and the writer's slug lock finds the keys unused and forgets
them, so once the writer holds the slug's asset lock it checks its trackers
are still there (`Packages.assert_tracked/2`, rolling back and tracking again
when not) before storing: the lock order is unchanged. An upload's category
and extension are allow-listed (`PackageProcessor.validate_asset_type/2`)
before a key is built or tracked, and package installs skip zip entries whose
path is not a valid storage key (including unnormalized `a//b` or `a/./b`).
`Packages.asset_key/3` raises for a path that would leave the slug's
directory. `Castmill.PublicStorage` refuses to store a key with empty, `.` or
`..` segments (`valid_key?/1`) and never deletes one that could leave the
storage (`..`, leading `/`, backslash, NUL); unnormalized keys stored by older
versions are still deleted. Local asset directories
(`/widget_assets/<slug>/`, ZIP uploads and clones' copies) are written
after inserting the widget, holding the name lock (`Widget.lock_names/1`)
until it commits; `Packages.delete_local_assets/1` takes the name lock and
deletes nothing while a widget has the slug. (Not the slug's asset lock: the
writers would take it after the name lock, against the lock order.) A clone
removes leftovers under its new slug before copying, and a failed copy after;
the daily `Packages.release_orphaned_local_assets/0` deletes directories no
widget has that were not modified for a day.

## Dashboard API

`CastmillWeb.WidgetAuthoringController`, under
`/dashboard/organizations/:organization_id/widgets`. Authorization follows the
permission matrix (`AuthorizeDash` plus `check_access/3`): `:create` for
starters, create and clone; `:update` for everything else. System and network
widgets are `404` for draft routes.

| Route                                                   | Body / query                                                                                                                                                                                           | Response `data`                                                                                   |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `GET /starters`                                         | `preview=true` adds each starter's `preview` (`template`, schemas, `fonts`, `fixture`)                                                                                                                 | `[{id, name, description, aspect_ratio, translations}]`                                           |
| `POST /` (no `widget` file; a file is a package upload) | `name`, `description?`, `aspect_ratio?`, `starter` or draft sections                                                                                                                                   | `201 {widget, draft, report}`                                                                     |
| `GET /:id/draft`                                        | `sections` (comma list or array: `outline`, `template`, `options_schema`, `data_schema`, `schemas`, `translations`, `fonts`, `assets`, `fixtures`, `settings`, `report`; default `outline`), `node_id` | `{widget_id, revision, active_fixture, updated_by_id, updated_at, <sections>, node?, node_path?}` |
| `PATCH /:id/draft`                                      | `base_revision`, `ops`                                                                                                                                                                                 | `{revision, assigned_ids, report}`                                                                |
| `POST /:id/publish`                                     | `base_revision`                                                                                                                                                                                        | `{widget, version, report}`                                                                       |
| `POST /:id/discard`                                     |                                                                                                                                                                                                        | `{revision, report}`                                                                              |
| `POST /:id/clone`                                       | `name?`                                                                                                                                                                                                | `201 {widget, draft, report}`                                                                     |
| `PUT /:id/fixtures/:name`                               | `options?`, `data?`, `active?`                                                                                                                                                                         | `{revision, assigned_ids, report}`                                                                |
| `DELETE /:id/fixtures/:name`                            |                                                                                                                                                                                                        | `{revision, assigned_ids, report}`                                                                |
| `POST /:id/assets`                                      | `category`, `name?` (default: file name), and `filename` + `content_base64` or `url` + `filename?` (JSON, works through the MCP Dispatcher), or a multipart `file`                                     | `{revision, reference, report}`                                                                   |
| `DELETE /:id/assets/:category/:name`                    |                                                                                                                                                                                                        | `{revision, report}`                                                                              |
| `GET /:id/designer`                                     |                                                                                                                                                                                                        | `{revision, sessions: [{user_id, name, view}]}`                                                   |

`widget` in responses is a summary (`id, name, slug, description,
aspect_ratio, published, scope, can_manage`). The outline is a tree of
`{id, type, name, style, bindings, children}` (`Authoring.outline/1`): `style`
is a summary of at most 48 characters, `bindings` the `options.*`, `data.*` and
`@` keys the node reads.

Errors are `{code, error}`:

| Status | `code`                                                                                                                                                                                                                                                                  |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | `bad_request` (unknown `sections`)                                                                                                                                                                                                                                      |
| 404    | `not_found`, `node_not_found`                                                                                                                                                                                                                                           |
| 409    | `conflict` (with the current `revision`), `incompatible` (`total` and the first 20 `items`), `asset_in_use`                                                                                                                                                             |
| 422    | `invalid_op` (with `index`), `invalid_document`, `invalid_fixture`, `invalid_asset`, `invalid` (publish with validation errors; with `report`), `invalid_widget` (changeset `errors`), `unknown_starter`, `not_published`, `quota_exceeded`, `network_storage_exceeded` |

`PATCH /organizations/:id/widgets/:id` still changes only `name` and
`description` (`Authoring.update_details/4`, through
`Widget.organization_update_changeset/2`); a new description is also written to
the draft's `settings.description` (a broadcast draft write), so the next
publish keeps it. An update that leaves the description unchanged (such as a
rename) doesn't touch the draft, so an unpublished description edit survives. Templates are only written by publish, through
`Widget.changeset/2` and its validation.

## Designer channel

`CastmillWeb.WidgetDesignerChannel` on the user socket, topic
`widget_designer:<widget_id>` (the PubSub topic writes are broadcast on,
`Authoring.topic/1`).

- **Join:** the reply is `%{user_id}`. The widget must be an organization widget, and the user must have
  widgets `:update` in that organization (`Organizations.has_access/4`, which
  also refuses expired memberships). Access is checked again for every pushed
  write, so a user who loses it stops receiving them.
- **`draft` push** after every write: `{widget_id, revision, ops, actor_id,
actor_name}`. `ops` is nil for discard, publish and writes that assigned new
  `$id`s (refetch the draft);
  publish adds `published_version`. Clients apply `ops` in place when
  `revision` is theirs + 1, and refetch otherwise.
- **Presence** (`CastmillWeb.Presence`, Phoenix.Presence, so it works across
  nodes): each open designer is tracked under its user id with
  `%{name, view, organization_id}` (the organization the session was opened
  for); clients get `presence_state` and `presence_diff`. Both show only
  sessions opened for the current owning organization by users who may still
  author its widgets (the topic outlives a transfer, and an author may belong
  to both organizations); a diff's leaves are limited to the sessions
  (`phx_ref`s) that client was shown. `designer_state/1` applies the same
  filter.
- **View state:** clients push `view` with `selected` (node `$id`), `fixture`,
  `shape`, `size` and `time`. Other keys are dropped, and values must be short
  scalars. Throttle `time` on the client.
  `WidgetDesignerChannel.designer_state/1` (and `GET /:id/designer`) returns
  the sessions, so an agent can act on "this".

An asset `url` is downloaded with `Castmill.SafeHttp` (no private or
reserved hosts, every redirect re-checked), streamed and stopped at the
category's size cap (`PackageProcessor.max_asset_size/1`); `filename`
defaults to the URL's last path segment. The download runs after
`check_access/3`, then goes through the same `put_asset/7` checks as a file.

## MCP tools

Agents author through MCP tools that map one to one onto the routes above
(`list_widget_starters`, `create_widget`, `get_widget_draft`,
`patch_widget_draft`, `set_widget_fixture`, `upload_widget_asset`,
`delete_widget_asset`, `publish_widget`, `clone_widget`,
`discard_widget_draft`, `get_designer_state`, and `validate_widget` with
`draft: true`), plus the `design_widget` and `make_responsive` prompts and the
resource template `castmill://widgets/{id}/draft`. Writes return `{revision,
report summary, designer_url}`; `designer_url` opens the widget in the
designer, which shows the draft live. See
[AI-AGENTS-MCP.md](./AI-AGENTS-MCP.md#widget-authoring-tools).

## Designer building blocks

Shared pieces the designer UI is built from:

- ui-common `TreeView` (layers), `UnitInput` (em, %, s) and `ColorField`
  (rgba output for Chrome 38), see `agents/packages/ui-common/README.md`.
- `SchemaForm` (`addons/common/components/schema-form`): the options form
  rendered from an `options_schema`, also used by the playlist item's
  `WidgetConfig`; its pure helpers are in `schema-utils.ts`.
- `WidgetView` (playlists addon) mounts by element refs, so several previews
  can share a page (`[data-preview-player]`, `[data-preview-controls]`). Its
  `designer` prop sets the player's `designer` global (rendered components get
  `data-cm-id` from node `$id`s), and `onRendered(element)` reports the root
  element of each shown render.

## Designer UI (simple mode)

The widgets addon (`addons/widgets/components/designer/`, one folder per
area) is the dashboard client of this API.

| Path                                        | What                                                         |
| ------------------------------------------- | ------------------------------------------------------------ |
| `/org/:orgId/content/widgets/new`           | List plus the "New widget" dialog (`new-widget/`)            |
| `/org/:orgId/content/widgets/:id/design`    | The designer (`shell/designer-page.tsx`)                     |

`routes.ts` parses and builds these paths; the addon's default export renders
the designer for `/design` and the list otherwise. The list's toolbar has
"New widget" (green) next to "Upload widget", and rows get "Design" (own
widgets, `widgets:update`) and "Clone to edit" (`widgets:create`).

- **New widget:** `GET /starters?preview=true` adds each starter's
  `preview` (`template`, schemas, `fonts`, active `fixture`), so the dialog
  shows live, paused `WidgetView` thumbnails. Then name and aspect ratio,
  `POST /` with `starter`, and the designer opens.
- **Document store** (`store/draft-store.ts`): the draft plus pending edits.
  Every edit is ops, applied locally with `applyOps` and sent debounced
  (300 ms), one `PATCH` at a time against the confirmed revision. Ops address
  nodes as `node:<$id>` and set existing values with `replace`; new nodes get
  their `$id`s on the client (`withFreshIds`), so both documents agree (a
  response with `assigned_ids` refetches). A `409` refetches and re-applies
  the unsent edits behind `test` guards of the values they replaced, so a
  concurrent change of the same value drops ours (with a notice). Undo/redo
  keep inverse ops (`model/inverse.ts`, node-addressed); typing in one field
  coalesces into one step. Other `4xx` drop the edit; network errors retry.
- **Live sync** (`store/designer-channel.ts`): `draft` pushes apply in place
  when they follow the confirmed revision (buffered while a `PATCH` is in
  flight, refetch on a gap or `ops: nil`); changed nodes flash in the canvas
  and layers, and the top bar shows "<name> is editing…". The join reply is
  `%{user_id}`, which tells this tab's presence apart; other sessions are
  listed. The view state (`selected`, `fixture`, `shape`) is pushed,
  throttled.
- **Canvas** (`canvas/`): `WidgetView` with the `designer` global, the
  active fixture (`previewOptions`/`previewData`: schema defaults under the
  fixture, `{{asset:}}` resolved) and the chosen shape (16:9, 9:16, 1:1,
  21:9). Click selects the deepest `[data-cm-id]`; repeated list items all
  outline. Style-only edits of literal values on nodes without `$styles`
  patch the rendered elements (`style-patch.ts`) instead of rebuilding; other
  edits rebuild after 150 ms. Fine pointers move (CSS transform while
  dragging) and resize the selection, committing one edit on pointerup:
  position in % of the containing block, size in em (`geometry.ts`), other
  anchors cleared. Coarse pointers use the inspector fields instead.
- **Layers:** ui-common `TreeView` (drag, Alt+arrows, steppers on touch) and
  an "Add" `MenuButton` (`model/node-factory.ts`: text, image, box, QR code,
  carousel, ticker, list). New nodes go into the selection if it takes
  children, else after it.
- **Inspector** (`inspector/`, curated, Chrome 38-safe): Content (text,
  image, QR) with a source switch — fixed, option ("Make it an option" adds an
  `options_schema` field with the current value as default and binds
  `{key: "options.x", default}`), or data (a data schema or fixture key, with
  an fmt formatter); Layout (nine anchors built from left/right/top/bottom and
  `margin: auto` centring, fill, % offsets, em/% sizes); Style (colours via
  `ColorField`, font size/weight, alignment, radius, padding); Visibility
  (always, present `{key}`, equals: a `switch` with `default: false`); Motion
  (entrances, float, rotate on groups — other nodes are wrapped in a group
  first — and image Ken Burns; entrances set the root `previewTime`).
- **Widget panels** (`panels/`, ui-common `Tabs`): Options (field list and
  the `SchemaForm` playlist editors see, editing the active fixture's
  options), Sample data (fixtures as ops: add, rename, remove, activate, JSON
  data), Files (asset upload/delete, copy `{{asset:…}}`), Settings
  (description, aspect ratio, update interval, `display_duration` default).
- **Problems** (`problems/`): the report in a `Drawer`, messages from
  `message_key` (`templateLint.*`, `widgetValidation.*` in the dashboard
  locales) with the server's English text as fallback, "Show" for findings
  with a `node_id` and "Fix" where mechanical (`model/fixes.ts`: wrap in a
  group for `$styles`/animations, switch default, px to em, optional font,
  generic font fallback, drop `autofit.minSize`).
- **Publish** flushes, then `POST /publish` at the confirmed revision; a
  conflict refetches, `incompatible` reports the item count and `invalid`
  opens Problems.
- **Layout:** wide screens (`useWideLayout`, 60em) show Layers | Canvas |
  Inspector/Widget; narrower ones use Canvas/Layers/Inspector/Widget tabs and
  keep the canvas mounted; phones edit the selection in a `Modal` bottom
  sheet. The shell follows the page direction (RTL in Arabic); the canvas
  stage is always `dir="ltr"`, so the widget renders as on a player and arrow
  nudges are not mirrored.
- **Keyboard** (`shell/shortcuts.ts`, a pure `shortcutFor(event)` map; the
  listener is on `document` and acts while the focus is in the designer or on
  `body`, e.g. after a canvas click, never in portalled dialogs or menus):
  Ctrl/Cmd+Z undo, Shift+Ctrl/Cmd+Z or Ctrl/Cmd+Y redo (not in text fields,
  which keep their own undo), Ctrl/Cmd+D duplicate, Delete/Backspace delete,
  Escape deselect, arrows nudge (Shift: ten steps). Editing keys are ignored
  inside widgets with their own key handling (tree, tabs, menus, radio
  groups, sliders, toolbars), except Delete and Ctrl/Cmd+D in the layers
  tree. Nudges (`nudgeStyle` in `canvas/geometry.ts`) move `left`/`top`, or
  `right`/`bottom` inverted, in the unit they use (0.5 %, 0.1 em, 1 px) and
  coalesce into one undo step per node; nodes without offsets don't move.
  The root is never moved, duplicated or deleted.
- **States:** loading shows ui-common `LoadingOverlay` (with its new `label`,
  announced as a status); a failed load shows an error `Notice` with "Try
  again"; widgets without a draft (system, network) offer "Clone to edit".
  Empty panels (no selection, options, fixtures, files or problems) explain
  what to do.
- **Getting-started checklist** (`shell/checklist.ts`, ui-common
  `ChecklistCard` above the canvas): edit content (a local edit of a node's
  `opts`), add an option (a local write under `/options_schema`), check
  portrait (the 9:16 shape), publish (the widget is published). Steps are
  remembered per viewer and widget in `localStorage`
  (`castmill.widgetDesigner.checklist.<id>`, guarded by try/catch) with the
  dismissal; option, portrait and content steps are buttons that go there.
- **Performance:** `store/performance.test.ts` loads the weather template
  (about 570 nodes) and checks that a style edit, the node re-index and the
  in-place canvas patch take under one frame (median under 16 ms; about 5 ms
  locally), and that the patch applies without a rebuild.

Not in simple mode yet: `$styles` breakpoint targeting (geometry writes the
base style), the side-by-side multi-shape view, copy/paste of nodes, the
expert code editor (a textarea with `JsonHighlight`), the schema builder, and
translations.

The designer changes no player code. Player changes for it are the
`designer` global (tags rendered nodes with `data-cm-id`) and `PlayerUI`
taking an element; without the global, device bundles only gain that
inactive tagging branch (`PlayerUI` is not in the device bundle). The op
mirror stays in `@castmill/player/lint`, out of the main entry.

User documentation: `packages/website/docs/dashboard/widget-designer.md`.

## Not yet built

- Designer expert mode.

## Tests

- `test/castmill/widgets/authoring_test.exs`: create, drafts, ops, rebase and
  conflicts, publish (compile, validation, compatibility, notifications),
  discard, clone, unpublished visibility, and draft asset keys.
- `test/castmill/widgets/authoring/ops_test.exs`: shared op cases, `$id` rules
  and key overlap.
- `test/castmill/widgets/authoring/starters_test.exs`
- `test/castmill_web/controllers/organization_widgets_controller_test.exs`:
  managers update widgets, and `drafts=true` listing.
- `test/castmill_web/controllers/widget_authoring_controller_test.exs`: role
  permissions, read-only system widgets, outline and sections, 409 conflict,
  publish incompatibility, clone names and slugs, fixtures, assets (asset
  rules, in-use refusal, quota, deletion with the widget).
- `test/castmill_web/controllers/mcp_widget_authoring_test.exs`: the MCP
  tools, including asset upload from a URL (`SafeHttp.FakeClient`).
- `test/castmill_web/channels/widget_designer_channel_test.exs`: join
  authorization, `draft` pushes, presence and view state.

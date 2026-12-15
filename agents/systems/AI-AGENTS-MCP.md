# AI Agents & MCP Server

AI agents (Claude, Copilot, Cursor, ...) control Castmill through a
[Model Context Protocol](https://modelcontextprotocol.io) server at `POST /mcp`.
Human documentation: `packages/website/docs/dashboard/ai-agents.md`.
Agent-facing guide (served as the MCP resource `castmill://docs/agent-guide`):
`packages/castmill/priv/mcp/agent-guide.md`. Widget authoring guide (resource
`castmill://docs/widget-authoring`): `priv/mcp/widget-authoring.md` plus the
rule catalogue generated from the template lint table (see
`WIDGET-TEMPLATE-LINT.md`), so it cannot drift from the checks.

## Design principles

1. **An agent is a user.** Every agent is backed by a `users` row with
   `is_agent: true` and an `organizations_users` membership with a regular role.
   No agent-specific permission system exists.
2. **One authorization path (DRY).** MCP tools do not call contexts directly.
   Each tool call is converted to an HTTP request to the existing
   `/dashboard/...` routes and dispatched in-process through
   `CastmillWeb.Endpoint` as the agent user. Every plug, `check_access/3`,
   `AuthorizeDash`, quota, team and validation rule therefore applies unchanged.
3. **Agent-only credentials.** Agents authenticate with a `cmagt_` secret that
   only `/mcp` accepts. Agent users have no password or passkey and cannot use
   dashboard sessions. Dashboard tokens are rejected on `/mcp`.

## Data model

Migration: `priv/repo/migrations/20261015080000_create_agents.exs`

| Table           | Purpose                                                                                                                   |
| --------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `users.is_agent` | Marks agent users. Excluded from members lists/counts, admin counts and `Accounts.delete_user` sole-admin checks.        |
| `agents`        | `name`, `description`, `user_id` (cascade), `organization_id` (cascade), `created_by_id`, `secret_hash` (SHA-256), `secret_prefix`, `last_used_at`, `last_ip` |
| `agent_actions` | Activity log: `tool`, `arguments` (size-capped JSON), `method`, `path`, `status`, `http_status`, `error`, `duration_ms`, `ip` |

The role lives in `organizations_users` like for any user. Deleting an agent
deletes its user (and thus its membership and log). Deleting an organization's
last human member deletes the organization and its agent users.

Agents have their own quota (`agents`, see `QUOTAS.md`), checked by
`Agents.create_agent/3`. They are excluded from the `users` quota usage.

## Modules

| Module                                         | Responsibility                                                                         |
| ---------------------------------------------- | -------------------------------------------------------------------------------------- |
| `Castmill.Agents`                              | Create/update/delete agents, rotate/revoke/authenticate secrets, log and list actions |
| `CastmillWeb.MCPController`                    | Auth via `Authorization` header (401 + `www-authenticate`), 403 for blocked user/org  |
| `CastmillWeb.MCP.Server`                       | JSON-RPC 2.0: `initialize`, `ping`, `tools/*`, `resources/*` (agent guide, widget authoring, draft template), `prompts/*`, batches, notifications |
| `CastmillWeb.MCP.Prompts`                      | `design_widget` and `make_responsive` prompts, listed to agents that may use their tool |
| `CastmillWeb.MCP.Tools`                        | Tool schemas, argument validation → `{method, path, opts}`, result shaping            |
| `CastmillWeb.MCP.Dispatcher`                   | Builds the in-process conn with a signed dashboard token, calls the Endpoint          |
| `CastmillWeb.AgentController`                  | Management API for the dashboard (admins manage; managers read)                       |

The transport is stateless Streamable HTTP. JSON responses only, no SSE.
`GET`/`DELETE /mcp` return 405. Protocol versions: 2025-06-18, 2025-03-26 and 2024-11-05.

## Routes

```
POST   /mcp                                                   # MCP endpoint
GET    /dashboard/organizations/:org/agents                   # admin, manager
POST   /dashboard/organizations/:org/agents                   # admin → {data, secret}
GET    /dashboard/organizations/:org/agents/:id               # admin, manager
PATCH  /dashboard/organizations/:org/agents/:id               # admin (name, description, role)
DELETE /dashboard/organizations/:org/agents/:id               # admin
POST   /dashboard/organizations/:org/agents/:id/credentials   # admin: rotate → {data, secret}
DELETE /dashboard/organizations/:org/agents/:id/credentials   # admin: revoke
GET    /dashboard/organizations/:org/agent-actions            # admin, manager (agent_id, status, page, page_size)
```

Creating an agent and rotating its credentials are refused to time-limited
admins (a membership with an expiry), as the secret outlives their access
(see `agents/systems/SUPPORT-ACCESS.md`).

Agent users are always denied on the agent management API. The `api_request`
tool only resolves paths inside the agent's own organization (plus
`/devices/...` and `/widget-configs/...`, which have their own access checks).
It rejects `agents` / `agent-actions` segments, `..`, and query strings embedded
in the path.

## Security invariants

- Store only the SHA-256 hash of a secret; show the secret once on create or rotate.
- Never log secrets, `Authorization` headers or response bodies in
  `agent_actions`. Values of argument keys that look like secrets (`credentials`,
  `password`, `token`, `api_key`, ...) are stored as `[REDACTED]`. Every
  URL-like token in a logged copy (arguments, request path and error) is
  replaced whole by `[URL]`, host included, so no part of its userinfo, query
  or fragment can survive (logs lose the host; that is the accepted
  trade-off). Detection is conservative, in one linear scan (`url_spans/2` in
  `mcp/server.ex`), with control characters and their JSON escapes ignored: a
  token starts at a special scheme (`http`, `https`, `ws`, `wss`, `ftp`,
  `file`) with any number of slashes or backslashes, even none, or at `//`
  (`\\`, with or without a scheme), and runs to the next space, or, if an `@`
  comes before the next `//`, through the last such `@` and then to the next
  space. Overlapping tokens are joined, and so is a token followed by a URL
  start before the first `@` after its end (a password may hold a space and
  then `//`). In clipped error texts a token before a clip mark runs to the end. A
  string argument that is a whole URL is replaced whole. Literal secret values
  (raw and JSON-escaped, including a clipped start) are redacted from errors
  in the same pass; over-redaction is preferred to a leak. Logged arguments
  are capped at 8 KB.
- Tool results are capped at 100 KB and are always valid JSON: an oversized
  structured result is fitted before it is encoded (`encode_text/1`: the
  largest values first, lists keep the items that fit plus a note, strings a
  prefix). Only non-JSON text is truncated, on a UTF-8 boundary.
- Results are text content only (no `structuredContent`; tools declare no
  `outputSchema`). Result shaping keeps context small: lists drop unloaded
  associations (`items`, `entries`, org/network names), playlists get an
  `item_count` (one grouped query over the ids the API returned), `list_widgets`
  returns a summary and playlist items embed a compact `{id, slug, name}` widget.
- `tools/list` and the generic resource tools are filtered by the agent's
  current role via `Castmill.Authorization.Permissions` (read per request).
  Tools in `@tool_permissions` (the widget authoring tools) need one matrix
  action, are left out of `tools/list` without it and are refused before
  dispatch. Prompts and the draft resource template follow their tool.
  This only improves discoverability and error messages; the dashboard API
  remains the authority.
- A 403 hint must not claim a role problem: missing and foreign ids also
  return 403 so their existence is not disclosed.
- An agent's org membership defines all access. Do not add bypasses in tools.
- Resources an agent creates record the agent's own user as their creator
  (`created_by`), not the person who prompted it; resource lists return each
  item's creator `{id, name}`.

## Widget tools

`list_widgets` and `get_widget` map to `GET .../widgets[/:id]`.
`validate_widget` maps to `POST /dashboard/organizations/:org/widgets/validate`
(any role that may show widgets; saves nothing) with either `widget_id` (an
available widget) or an inline `widget` (`template`, `options_schema`,
`data_schema`, `fonts`) and optional sample `data`. It returns
`Castmill.Widgets.Validation.report/2`: `{valid, errors, warnings, findings,
truncated}`, at most 200 findings in the `TemplateLint` shape plus `message`,
which keeps results far below the 100 KB cap. See
[WIDGET-TEMPLATE-LINT.md](./WIDGET-TEMPLATE-LINT.md).

## Widget authoring tools

Map to the `WidgetAuthoringController` routes (see
[WIDGET-AUTHORING.md](./WIDGET-AUTHORING.md#dashboard-api)), gated like the
controller: widgets `:create` for `list_widget_starters`, `create_widget` and
`clone_widget`; `:update` for the rest (admin, manager, editor, publisher).

| Tool                   | Route                                    |
| ---------------------- | ---------------------------------------- |
| `list_widget_starters` | `GET /widgets/starters` (no translations) |
| `create_widget`        | `POST /widgets` (JSON, no package file)  |
| `clone_widget`         | `POST /widgets/:id/clone`                |
| `get_widget_draft`     | `GET /widgets/:id/draft`                 |
| `patch_widget_draft`   | `PATCH /widgets/:id/draft`               |
| `set_widget_fixture`   | `PUT /widgets/:id/fixtures/:name`        |
| `upload_widget_asset`  | `POST /widgets/:id/assets` (`content_base64` or `url`) |
| `delete_widget_asset`  | `DELETE /widgets/:id/assets/:category/:name` |
| `publish_widget`       | `POST /widgets/:id/publish`              |
| `discard_widget_draft` | `POST /widgets/:id/discard`              |
| `get_designer_state`   | `GET /widgets/:id/designer`              |
| `validate_widget` with `draft: true` | `GET /widgets/:id/draft?sections=report` |

Result shaping (`Tools.transform/4`):

- Writes return `{revision, report, designer_url}` plus `assigned_ids`,
  `reference`, `widget`, `version` or `outline` when the route returns them.
  `report` is a summary: counts and the first 20 findings as `{severity,
  rule, node_id, path, message}`, plus `more_findings`; `validate_widget`
  with `draft: true` returns the full report. Publishing does not change the
  draft, so its `revision` is the `base_revision`.
- `designer_url` is the dashboard designer route
  `/org/<org>/content/widgets/<id>/design` on the network's public domain
  (the one emails link to), or the bare path without a network. Agent
  writes broadcast on `widget_designer:<id>` like dashboard writes, but the
  dashboard designer UI has not shipped: the link opens the widget in the
  dashboard (its details drawer), and live draft viewing arrives with the
  designer UI. Tool descriptions, prompts and the `castmill://docs/*`
  resources must not promise live viewing
  (`mcp_widget_authoring_test.exs` checks them).
- `get_widget_draft`, `create_widget` and `clone_widget` fit the draft under
  90 KB (`fit_draft/3`): other sections over their share return a page
  (`entries` that fit, `large_entries` by JSON pointer, `next_child_offset`);
  any value is read with `pointer` (e.g. `/options_schema/properties`) and
  paged with `child_offset` (strings by UTF-8 bytes, cut at codepoint boundaries), the outline (and an oversized `node`) a depth-limited outline whose cut
  nodes keep `id`, `type`, `name` and `child_count` (fetch them with
  `node_id`). When not even a node's direct children fit, it lists the ones
  that do, with `omitted_children` and `next_child_offset` (pass it as
  `child_offset` with that `node_id` for the next page), and reports (also `validate_widget` with `draft: true`) keep
  their counts and the findings that fit (long strings clipped), with
  `omitted_findings`. The outline of a weather-size (240 KB) template stays
  below the cap.
- An asset `url` is fetched by the controller with `Castmill.SafeHttp`
  (no private hosts, redirects re-checked) capped at the category's size
  (`PackageProcessor.max_asset_size/1`), after `check_access/3`.

Prompts `design_widget` (brief) and `make_responsive` (widget_id) render the
workflow as one user message. The resource template
`castmill://widgets/{id}/draft` is read through `get_widget_draft`, so it is
authorized and logged as that tool.

## Automation tools

`list_automations`, `get_automation`, `create_automation`, `update_automation`,
`assign_automation` and `delete_automation` map to the automation routes in
`agents/systems/AUTOMATIONS.md`. Creating, assigning and deleting require a
role with automation create/update/delete permissions (admin, manager or
device manager).

## Adding a tool

1. Add the definition and a `build_request/3` clause in `CastmillWeb.MCP.Tools`.
   The clause must map to an existing dashboard route.
2. Document it in `priv/mcp/agent-guide.md`.
3. Add a test in `test/castmill_web/controllers/mcp_controller_test.exs`
   (or `mcp_widget_authoring_test.exs` for authoring tools, not async because
   of the storage fakes). JSON-RPC helpers are in `test/support/mcp_helpers.ex`.

## Dashboard

`packages/dashboard/src/pages/agents-page/` has Agents, Activity and Setup tabs.
The service is `src/services/agents.service.ts`. The sidebar entry is shown to
admins and managers. All strings are under `agents.*` in all nine locales.

## Tests

- `packages/castmill/test/castmill/agents_test.exs`
- `packages/castmill/test/castmill_web/controllers/agent_controller_test.exs`
- `packages/castmill/test/castmill_web/controllers/mcp_controller_test.exs`
- `packages/castmill/test/castmill_web/controllers/mcp_widget_authoring_test.exs`:
  one test per authoring tool, an end-to-end scenario (starter, bound text
  node, base64 image, validate, publish, playlist item), the weather-size
  cap, role filtering, prompts and the draft resource template
- `packages/dashboard/src/pages/agents-page/*.test.tsx`
- `packages/dashboard/src/services/agents.service.test.ts`

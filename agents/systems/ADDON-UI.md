# Add-on UI: Mount Points

## Overview

An add-on (core, or external such as castmill-saas) adds UI to the dashboard
by returning a `Castmill.Addons.ComponentInfo` from `component_info/0`. The
dashboard receives the list of visible add-ons when a user signs in
(`store.addons`) and places each one by its `mount_point`, a dot-separated
path. `AddonBehaviour.visible?/1` (given `%{user, network_id}`) hides an
add-on per user or network; this only hides UI, so the add-on's endpoints
must still check access themselves.

## Mount points

| `mount_point` | Where it shows | Route |
| --- | --- | --- |
| `sidepanel.<id>` | Main navigation | `mount_path` under `/org/:orgId` |
| `sidepanel.bottom.<id>` | Bottom of the navigation (for example billing) | `mount_path` under `/org/:orgId` |
| `network.<id>` | Network admin pages | `mount_path` under `/network` |
| `settings.<id>` | A section of the user's Settings page (`/settings`) | none |

`organization_roles` limits `/org/:orgId` add-ons to members with those
roles. It does not apply to `network.*` or `settings.*`.

### `settings.*`: sections of the Settings page

Use it for per-user settings that belong to an add-on, such as email
subscriptions. `SettingsPage` (`packages/dashboard/src/pages/settings-page/`)
renders each add-on whose `mount_point` starts with `settings.` as a section
between the core sections and Account Management, which stays last:

- The section is a ui-common `SectionCard` styled like the page's other
  sections, labelled by an `<h2>` with the add-on's name: `t(name_key)` when
  the key has a translation (load it with `translations_path`), else `name`.
  The add-on renders only the section's content, not a title.
- The component is loaded with `wrapLazyComponent` inside its own `Suspense`,
  so the page stays visible while it loads and a failing add-on shows an
  error in its section only.
- `mount_path` is not needed. The section shows on every network where the
  add-on is visible; use `visible?/1` to limit it.
- Like any add-on UI, it must be localized in the 9 dashboard languages,
  work in light and dark mode (`--cm-*` tokens) and fit phones (320px).

```elixir
def component_info do
  [
    %Castmill.Addons.ComponentInfo{
      id: "newsletter",
      name: "Email subscriptions",
      name_key: "newsletter.settingsTitle",
      path: "/newsletter/index.js",
      mount_point: "settings.newsletter",
      translations_path: "/newsletter/translations"
    }
  ]
end
```

## The add-on component

`wrapLazyComponent` (`packages/dashboard/src/components/addon-component/`)
loads `${baseUrl}/assets/addons${path}` and renders its default export with:

- `store`: the shared store, with `store.i18n` (`t`, `tp`, `formatDate`,
  `formatNumber`, `formatCurrency`, `locale`, `setLocale`), `store.router`,
  `store.theme`, `store.permissions` and more;
- `selectedOrgId`, `params` (`[searchParams, setSearchParams]`) and
  `routeParams`.

The component remounts when the organization or the language changes. An
import or render error shows an error message instead of breaking the page.
Add-on API calls go to `/api/addons/:addon_id/*path` (see
`AddonBehaviour.api_routes/0`).

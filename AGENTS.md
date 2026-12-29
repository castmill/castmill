# Castmill Digital Signage Platform

You are working with the Castmill Digital Signage Platform, a comprehensive monorepo containing multiple TypeScript/JavaScript packages, an Elixir/Phoenix backend, and various platform-specific implementations.

## 🤖 Agent Documentation System

**IMPORTANT**: This project includes a specialized `agents/` directory containing AI-optimized documentation. Always consult these files when working on the codebase:

```
agents/
├── README.md                    # Complete project overview and navigation
├── packages/                    # Package-specific deep documentation
├── systems/                     # Cross-cutting system architecture
└── infrastructure/              # Deployment and DevOps guides
```

### When to Use Agent Documentation

1. **Before making changes** - Read relevant `agents/packages/[package-name]/` docs
2. **For architecture questions** - Check `agents/systems/` for cross-package understanding
3. **For deployment/infrastructure** - Consult `agents/infrastructure/`
4. **For comprehensive context** - Start with `agents/README.md`

### Key System Documentation

| Topic                                | Location                                |
| ------------------------------------ | --------------------------------------- |
| Quotas & Plans                       | `agents/systems/QUOTAS.md`              |
| Widget Integrations                  | `agents/systems/WIDGET-INTEGRATIONS.md` |
| Layout Widgets & Circular References | `agents/systems/LAYOUT-WIDGETS.md`      |
| Widget Assets                        | `agents/systems/WIDGET-ASSETS.md`       |
| Widget Scopes (tenant isolation)     | `agents/systems/WIDGET-SCOPES.md`       |
| Widget template lint (old players)   | `agents/systems/WIDGET-TEMPLATE-LINT.md` |
| Widget authoring (drafts, publish)   | `agents/systems/WIDGET-AUTHORING.md`    |
| Notifications                        | `agents/systems/notifications.md`       |
| AI Agents & MCP Server               | `agents/systems/AI-AGENTS-MCP.md`       |
| Automations (event-driven actions)   | `agents/systems/AUTOMATIONS.md`         |
| Weather widget (Thermochrome)        | `agents/systems/WEATHER-WIDGET.md`      |
| RSS News widget                      | `agents/systems/RSS-NEWS-WIDGET.md`     |
| White-label email branding           | `agents/systems/EMAIL-BRANDING.md`      |
| Add-on UI mount points               | `agents/systems/ADDON-UI.md`            |
| Castmill OS platform (Linux OS)      | `agents/systems/CASTMILL-OS.md`         |
| Andromote (Android remote control)   | `agents/systems/ANDROMOTE.md`           |
| Andromote Android 4.4/5.1/11 support | `agents/packages/andromote/ANDROID-COMPATIBILITY.md` |
| Post-quantum cryptography            | `agents/systems/POST-QUANTUM.md`        |
| Device keys and login (proposal)    | `agents/systems/DEVICE-KEYS.md`         |
| Support access (time-limited staff)  | `agents/systems/SUPPORT-ACCESS.md`      |
| Multi-player video walls (proposal)  | `agents/systems/VIDEO-WALLS.md`         |

## 🏗️ Project Structure

This is a Yarn workspace monorepo with the following key packages:

### Frontend Packages

- `packages/website/` - Documentation site (Docusaurus)
- `packages/dashboard/` - Management interface (SolidJS/TypeScript)
- `packages/device/` - Device management interface
- `packages/player/` - Core media player logic
- `packages/ui-common/` - Shared UI components
- `packages/widged/` - Widget system

### Backend & Infrastructure

- `packages/castmill/` - Main Elixir/Phoenix backend
- `packages/cache/` - Caching layer
- `packages/platforms/` - Platform implementations (Android, WebOS, Electron)

## 🌍 Internationalization (i18n)

**⚠️ CRITICAL**: Localize user-facing text except in the English-only legacy
adapter player.

### Quick Reference

- **Dashboard: 10 Languages**: English, Spanish, Swedish, German, French, Chinese, Arabic (RTL), Hebrew (RTL), Korean, Japanese
- **Dashboard: 100% Coverage Required**: CI validates all languages are complete

### Dashboard Rules

```tsx
// ❌ NEVER hardcode strings
<button>Save</button>;

// ✅ ALWAYS use i18n
const { t } = useI18n();
<button>{t('common.save')}</button>;
```

### Before Every Commit

```bash
cd packages/dashboard && yarn check-translations
```

### Detailed Documentation

- **Full i18n guide**: `packages/dashboard/AGENTS.md`
- **Implementation**: `packages/dashboard/src/i18n/README.md`
- **Scripts**: `packages/dashboard/scripts/README.md`
- **Legacy adapter player**: keep UI strings in `packages/platforms/legacy-adapter-player/` in English. Do not add locale JSON files, translation keys, or an i18n hook there; this does not change dashboard localization.

## 💡 Development Guidelines

### Code Quality Standards

- Use TypeScript for all new frontend code
- Follow existing ESLint/Prettier configurations
- Maintain >90% test coverage on new code
- Document complex logic and architectural decisions
- Update `agents/` documentation when making architectural changes

### Legacy Player Widget Compatibility

**Core player widgets must remain compatible with the legacy Android player.** This
applies to image, video, text, and layout widgets, as well as shared template
components and utilities they use.

- Treat the Android 5.1/Crosswalk player as a Chrome 38 target; do not validate only
  in a current desktop browser.
- Do not introduce unsupported CSS such as CSS Grid or `aspect-ratio`. Use
  conservative flexbox sizing, explicit `flex-shrink` behavior, and SVG `viewBox`
  sizing where appropriate.
- Feature-detect browser APIs. Use native APIs when available and provide lightweight
  fallbacks for legacy players; do not assume TypeScript transpilation polyfills Web
  Platform APIs.
- Test dynamic states, including empty content, long auto-fit text, media loading,
  and size changes.
- After changing `@castmill/player`, rebuild `@castmill/device` before building the
  legacy adapter because the device package embeds the player bundle.

Read `agents/packages/player/LEGACY-PLAYER-COMPATIBILITY.md` before changing these
widgets or shared player-rendering code.

### WebOS Player Compatibility

- Native and legacy WebOS players share runtime code in
  `packages/platforms/webos-player/src/shared`, exported as
  `@castmill/webos-player/shared`. Do not create a separate webos-common package.
- Keep that entry point free of SCAP/native APIs, app startup, CSS, and legacy
  bridge imports. The legacy adapter imports the source subpath; no native
  player build is required. Native-to-legacy runtime dependencies are forbidden.
- Preserve the two-loaded-video decoder budget, WebOS playback recovery,
  one-argument WebSocket transport, and `MemoryCache` (no IndexedDB on WebOS).
  Only eligible public media uses native downloads; protected/code/data
  resources are fetched with authenticated XHR into session blobs. The native
  player also saves fetched data/code (≤5 MiB) with SCAP `writeFile` so it can
  cold-start offline; the legacy adapter still needs a reachable server.
- Native-only rules: import SCAP-backed modules (`src/native`, `src/classes`)
  only after `window.castmillScapReady` resolves; the boot gate loads them in a
  dynamic app chunk. The hardware ID must stay `sha256(wired || wifi MAC)` to
  match the legacy wrapper. SCAP storage sizes are KB. The player disables
  automatic standby at boot and does not schedule reboots (timers come from the
  dashboard).
- Run the legacy suite before moving shared functionality. After changes, run
  `yarn workspace @castmill/legacy-adapter-player test:webos-coverage` and
  `yarn workspace @castmill/webos-player test:webos-coverage`, plus both
  workspaces' typecheck and builds. Keep import-boundary and no-SCAP smoke tests.
- Validate actual visible playback on old signage hardware before release;
  modern-browser tests and media events alone are insufficient.
- The Samsung Tizen (SSSP) player in `packages/platforms/tizen-player` also
  imports `@castmill/webos-player/shared` (WebSocket, decoder budget, video
  recovery). After changing shared code, also run its `test:coverage`,
  `typecheck`, lint and build. It uses `b2bapis`/`webapis`/`tizen.*` instead
  of SCAP and must stay Chrome 47 compatible (Tizen 3.0). See its README.

See `packages/platforms/webos-player/README.md` and
`agents/packages/player/LEGACY-PLAYER-COMPATIBILITY.md` for storage, startup,
decoder-blocking behavior, and test details.

### Andromote Android Compatibility

- One Andromote APK must keep working on Android 4.4.4 (API 19), 5.1.1
  (API 22) and 11 (API 30): keep minSdk 19 / targetSdk 30, OkHttp 3.12.x,
  no API 24+ Java library calls, SDK-gated new APIs (lint `NewApi` stays an
  error), reflected hidden APIs for every signature, toolbox-only device
  shell scripts, and the Intel encoder and Android 11 mount-namespace
  workarounds. Validate on a 5.1 and an Android 11 device. See
  `agents/packages/andromote/ANDROID-COMPATIBILITY.md`.

### Device Orientation

- Device Details supports numeric clockwise `0 | 90 | 180 | 270`, persisted
  server-side and reconciled on startup/reconnect. Offline saves are allowed.
- Keep native rotation in the Machine hook and CSS rotation in the shared Device
  playback wrapper; never apply both. Native WebOS uses Custom.Configuration's
  get/setNativePortraitMode (0 -> "off", others -> degree strings). Legacy WebOS
  sends numeric angles to the embedding player's existing setRotation operation.
  Native mode uses the native viewport and also rotates shell UI. Native/bridge
  errors and 10-second timeouts must reject, not silently fall back to CSS.
- Do not confuse LG OSD portrait mode with content rotation, guess native API
  constants, or automatically reboot a display to apply orientation.
- Preserve renderer viewport clipping and use logical layout measurements for
  rotated text fitting, pagination, and scrolling. Do not remount video layers.
- Localize Details labels/status in all ten dashboard languages. Keep save
  success separate from player application; old capability flags remain unsupported.

### Device Maintenance Actions

- Every device maintenance action (refresh, clear cache, restart, reboot,
  shutdown, app/firmware update, and any new one) must show an on-device
  toast such as "Rebooting" before it runs, on all device types. Add the
  messages to `MAINTENANCE_TOASTS` in `packages/device/src/classes/device.ts`
  and run the action through `Device.runMaintenanceAction` so menu and
  dashboard triggers share it. Toast text is English only (no i18n).

### Light and Dark Mode (Dashboard Theming)

The dashboard, ui-common components, and dashboard addons support light and
dark mode. **Every new view, dialog, component, and addon must be implemented
in both themes.**

- Take every surface, text, border, hover, overlay, and shadow colour from the
  `--cm-*` CSS tokens in `packages/dashboard/src/theme/theme.scss` (for
  example `var(--cm-bg-secondary)`, `var(--cm-text-primary)`,
  `var(--cm-border-color)`, `rgba(var(--cm-primary-rgb), 0.15)`). Do not
  hardcode dark-only colours such as `#151925`, `white` text, or
  `rgba(255, 255, 255, 0.1)` hovers.
- `colors.$...` SCSS variables resolve to tokens; never pass them to Sass
  colour functions (`rgba($x, …)`, `color.adjust`) — use the `-rgb` tokens.
- Do not redefine `--cm-*` tokens locally or use `prefers-color-scheme`; the
  theme is set explicitly as `data-theme="light" | "dark"` on `<html>`.
- When no token fits, add a light override:
  `:root[data-theme='light'] .x {}` (CSS modules:
  `:global(:root[data-theme='light']) .x {}`). Code that needs the theme in JS
  (canvas, charts) reads `useTheme()` / `store.theme` or the computed token.
- Brand fills with white text, status colours, and media/preview content may
  stay literal if they read well on both backgrounds.
- Check new UI in both themes with the topbar toggle before submitting.

See `packages/dashboard/AGENTS.md` ("Light and Dark Mode") for details.

### Responsive UI and ui-common Reuse

**Every new view, dialog, component, and addon UI must be responsive and work
on desktop, tablet, and mobile** (phones down to 320px wide, touch and coarse
pointers). Nothing may widen the page horizontally: mobile browsers then zoom
the layout out and push dialogs off screen.

- **Reuse `@castmill/ui-common` components whenever possible**: `TableView` /
  `Table` (card layout on narrow containers), `ToolBar`, `Pagination`,
  `Drawer` + `DrawerFooter`, `SaveBar`, `Modal` (bottom sheet on phones; mark
  button rows with `data-modal-actions`), `SectionCard`, `DetailsSummary`,
  `Tabs` (or `tabKeyTarget`/`revealTab` for custom tablists), `ComboBox`,
  `SelectionActionBar` + `SelectionActionBarSpacer`, and `useModalFromUrl`.
- If a shared component almost fits, extend it (or add a new one) in
  ui-common instead of duplicating markup, styles, or logic in the dashboard
  or an addon. Addons bundle their own ui-common copy, so shared code reaches
  them automatically.
- Use the shared breakpoints and hooks from `hooks/useMediaQuery.ts`
  (`BREAKPOINTS_EM`: phone 36em, tablet 48em, wide 64em;
  `PHONE_`/`TABLET_`/`WIDE_LAYOUT_QUERY`, `COARSE_POINTER_QUERY`,
  `usePhoneLayout`, `useCoarsePointer`, `useWideLayout`) instead of literal
  queries in TS. Prefer container-based layouts (`ResizeObserver`,
  `@container`) for embeddable components, use `em` units and logical
  properties (RTL), and give touch targets at least 2.75em.
- Test phone/tablet/desktop layouts with `mockMatchMedia` from
  `@castmill/ui-common/testing` (dashboard: `mockViewport`).

See `agents/packages/ui-common/README.md` ("Responsive List Pages") and
`packages/dashboard/AGENTS.md` for details.

### Key Technologies

- **Frontend**: SolidJS (Dashboard), React, TypeScript, Vite
- **Backend**: Elixir/Phoenix, PostgreSQL, Oban
- **Testing**: Vitest, React Testing Library, ExUnit
- **Infrastructure**: Docker, GitHub Actions

## 🔧 Common Tasks

### Working with Packages

```bash
# Install dependencies
yarn install

# Build specific package
yarn workspace [package-name] build

# Run tests
yarn workspace [package-name] test

# Start development
yarn workspace dashboard dev
yarn workspace website start
```

### Scripts Convention

Utility scripts should be placed in `packages/[package-name]/scripts/`:

- Use `.cjs` extension for Node.js CommonJS scripts
- Document in `scripts/README.md` within the same directory
- Add yarn aliases to `package.json`

## 🔀 URL-Based Routing

The Dashboard uses URL-based routing with organization context:

```
/org/:orgId/path
```

### Key Rules

```tsx
// ✅ Always include org ID
navigate(`/org/${store.organizations.selectedId}/teams`);

// ❌ Never navigate without org context
navigate('/teams');
```

See `packages/dashboard/AGENTS.md` for detailed routing patterns.

## 🎯 Focus Areas

When providing assistance, prioritize:

1. **Code correctness** - TypeScript compliance and proper error handling
2. **Test coverage** - Comprehensive tests with >90% coverage target
3. **Internationalization** - Always localize user-facing text
4. **Architecture consistency** - Maintain existing patterns
5. **Performance** - Consider build times and runtime efficiency
6. **Documentation** - Keep `agents/` docs updated

## ⚠️ Common Pitfalls to Avoid

- Don't modify `yarn.lock` manually
- Don't remove the root `**/cliui/*` resolutions: Yarn 1 merges `@isaacs/cliui`'s `*-cjs` aliases with the real CommonJS packages, so `cliui` can otherwise receive ESM `strip-ansi`/`string-width`/`wrap-ansi` and break `yarn install` (electron-builder postinstall)
- Don't ignore TypeScript errors
- Don't skip writing tests
- Don't hardcode user-facing strings
- Don't add views, dialogs, or addon UI that only work in dark mode; use the `--cm-*` theme tokens so they support light mode too
- Don't build desktop-only UI or reimplement components that already exist in `@castmill/ui-common`; make new UI responsive and extend ui-common instead
- Don't add translation keys without updating all 10 language files
- Don't forget to update `agents/` docs when changing architecture
- Don't create unnecessary files in the root directory

## 📚 Additional Resources

- **Main docs**: `agents/README.md`
- **Package guides**: `agents/packages/[package-name]/`
- **System architecture**: `agents/systems/`
- **Deployment**: `agents/infrastructure/`

**Remember**: Always leverage the `agents/` directory for detailed, contextual documentation.

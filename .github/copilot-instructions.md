# Castmill Digital Signage Platform - Copilot Instructions

You are working with the Castmill Digital Signage Platform, a comprehensive monorepo containing multiple TypeScript/JavaScript packages, an Elixir/Phoenix backend, and various platform-specific implementations serving enterprise customers.

## 🏗️ Project Architecture

This is a **Yarn workspace monorepo** with the following structure:

### Frontend Packages
- `packages/website/` - Documentation site (Docusaurus)
- `packages/dashboard/` - Management interface (SolidJS/TypeScript)
- `packages/device/` - Device management interface
- `packages/player/` - Core media player logic
- `packages/ui-common/` - Shared UI components and utilities
- `packages/widged/` - Widget system and components

### Backend (Elixir/Phoenix)
- `packages/castmill/` - Main Elixir/Phoenix backend application

### Digital Signage Players & Infrastructure
- `packages/platforms/` - Player apps for different platforms (Android, WebOS, Electron, Legacy)
- `packages/cache/` - TypeScript caching package used by players

## 📖 AI Documentation System

**IMPORTANT**: This project includes a specialized `agents/` directory containing AI-optimized documentation. **Always consult these files first** when working on the codebase:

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

## 💻 Development Standards

### Code Quality Requirements
- **TypeScript**: Use for ALL new frontend code
- **Test Coverage**: Maintain >90% coverage on new code
- **Linting**: Follow existing ESLint/Prettier configurations
- **Architecture**: Maintain consistency with existing patterns
- **Commit Messages**: Follow conventional commits standard
- **CSS Units**: Use `em` units instead of `px` for spacing

### Key Technologies
- **Frontend**: SolidJS, TypeScript, Vite
- **Backend**: Elixir/Phoenix, PostgreSQL, Oban
- **Testing**: Vitest, React Testing Library, ExUnit
- **Build**: Vite for frontend, Mix for backend

### WebOS Native and Legacy Players

Reusable WebOS runtime code belongs in
`packages/platforms/webos-player/src/shared` and is exported through
`@castmill/webos-player/shared`. The legacy adapter depends on that source
subpath, never on the native app bundle. Do not introduce a webos-common package
or a native-to-legacy runtime dependency. Keep shared imports independent of
SCAP/native globals, app bootstrap, CSS, and legacy iframe bridge APIs; retain
the import-boundary and no-SCAP import tests.

Both players target Chrome 38 and must keep the two-loaded-video decoder budget,
WebOS seek/readiness/stall recovery, one-argument WebSocket constructor, and
MemoryCache instead of IndexedDB. Only eligible public media goes through SCAP
`copyFile`; protected resources, widget code, and channel data are downloaded
with authenticated XHR into session blobs. The native player also writes
downloaded data/code (≤5 MiB) to internal storage via SCAP `writeFile` so it can
cold-start offline; the legacy adapter still needs an online server at cold
startup. Never log auth headers,
response bodies, or full credential-bearing media URLs.

In the native player, only import SCAP-backed modules (`src/native`,
`src/classes`) from code loaded after `window.castmillScapReady` resolves (the
boot gate's dynamic app chunk). Keep the hardware ID as
`sha256(wired || wifi MAC)` so it matches the legacy wrapper's registration.
SCAP storage sizes are KB. Do not add player-scheduled reboots; on/off timers
are managed from the dashboard.

Before moving functionality, run the legacy regression suite. After changing
shared code, run both players' `test:webos-coverage`, `typecheck`, lint, and
build scripts. Coverage enforces 90% on shared/new integration code. Validate
visible frames, decoder contention, loops, and channel changes on old physical
WebOS hardware before release. Consult
`agents/packages/player/LEGACY-PLAYER-COMPATIBILITY.md` and
`packages/platforms/webos-player/README.md`.

## 🌍 Internationalization (i18n)

**CRITICAL**: Localize user-facing text except in the English-only legacy
adapter player.

- **Dashboard: 10 Languages**: English, Spanish, Swedish, German, French, Chinese, Arabic (RTL), Hebrew (RTL), Korean, Japanese
- **Dashboard: 100% Coverage Required**: CI validates all languages are complete
- **Before Commit**: Run `cd packages/dashboard && yarn check-translations`

See `packages/dashboard/AGENTS.md` for complete i18n guide.

**Legacy adapter exception**: UI strings in
`packages/platforms/legacy-adapter-player/` must be English only. Do not add
locale files, translation keys, or an i18n hook to that package. This exception
does not change dashboard localization requirements.

## Device Orientation

- Device Details saves numeric clockwise `0 | 90 | 180 | 270` orientations,
  including offline changes; reconcile the server preference on player reconnect.
- Add native rotation through Machine's hook; otherwise use the shared Device
  CSS playback wrapper. Never double-rotate or remount video elements.
- Native WebOS uses Custom.Configuration.get/setNativePortraitMode, with 0 as
  "off" and other angles as degree strings. Legacy WebOS sends numeric angles
  through the embedding player's existing setRotation bridge. Native mode also
  rotates shell UI; use its viewport without CSS rotation/dimension swapping.
  Native/bridge errors and 10-second deadlines reject; do not silently fall back
  after a native change or auto-reboot. OSD portrait mode is a different API.
- Keep viewport clipping separate from orientation and use logical dimensions
  for text fitting, pagination, and scrollers. Preserve Chrome 38 fallbacks.
- All new dashboard orientation labels/status/errors must exist in all ten
  locales. Saving desired orientation is not an application acknowledgement.

## Device Maintenance Actions

- Every device maintenance action (refresh, clear cache, restart, reboot,
  shutdown, app/firmware update, and any new one) must show an on-device
  toast such as "Rebooting" before it runs, on all device types. Add the
  messages to `MAINTENANCE_TOASTS` in `packages/device/src/classes/device.ts`
  and run the action through `Device.runMaintenanceAction` so menu and
  dashboard triggers share it. Toast text is English only (no i18n).

## Andromote on Devices

- When `su` is unusable by apps, Andromote and the legacy player get root
  through loopback adb. That fails while another adb connection is up, for
  example your `adb connect <ip>:5555` session: the app reports `no_root` and
  the host session keeps dropping. After installing or inspecting, run
  `adb disconnect` and wait (up to the 5-minute root retry) for the agent to
  launch. Once the
  agent runs, the app stops its adb server and host adb can reconnect. See
  `agents/systems/ANDROMOTE.md`.
- One Andromote APK must keep working on Android 4.4.4 (API 19), 5.1.1
  (API 22) and 11 (API 30): keep minSdk 19 / targetSdk 30, OkHttp 3.12.x,
  no API 24+ Java library calls, SDK-gated new APIs (lint `NewApi` stays an
  error), reflected hidden APIs for every signature, toolbox-only device
  shell scripts, and the Intel encoder and Android 11 mount-namespace
  workarounds. Validate on a 5.1 and an Android 11 device. See
  `agents/packages/andromote/ANDROID-COMPATIBILITY.md`.

## Light and Dark Mode

- The dashboard, ui-common, and addons support light and dark mode. Every new
  view, dialog, component, and addon must be implemented for both themes.
- Use the `--cm-*` tokens from `packages/dashboard/src/theme/theme.scss` for
  surfaces, text, borders, hovers, overlays, and shadows; never hardcode
  dark-only colours. `colors.$...` SCSS variables resolve to tokens, so do not
  pass them to Sass colour functions (use the `-rgb` tokens).
- The theme is `data-theme="light" | "dark"` on `<html>`; do not use
  `prefers-color-scheme` or redefine tokens locally. Light-only overrides use
  `:root[data-theme='light'] .x` (`:global(...)` in CSS modules).
- See `AGENTS.md` and `packages/dashboard/AGENTS.md` for details.

## Responsive UI and ui-common Reuse

- Build every new view, dialog, component, and addon UI responsively so it
  works on desktop, tablet, and mobile (phones down to 320px wide, touch and
  coarse pointers). Nothing may widen the page horizontally.
- Use reusable components from `@castmill/ui-common` whenever possible
  (`TableView`/`Table` card layouts, `ToolBar`, `Drawer`/`DrawerFooter`,
  `SaveBar`, `Modal` with `data-modal-actions`, `SectionCard`,
  `DetailsSummary`, `Tabs`, `ComboBox`, `SelectionActionBar`). Extend a shared
  component or add a new one to ui-common instead of duplicating UI or logic
  in the dashboard or an addon.
- Use the shared breakpoints and hooks from `useMediaQuery.ts`
  (`BREAKPOINTS_EM`, `PHONE_`/`TABLET_`/`WIDE_LAYOUT_QUERY`,
  `usePhoneLayout`, `useCoarsePointer`, `useWideLayout`) instead of literal
  media queries in TS. Prefer container-based layouts and `em` units.
- Test layouts with `mockMatchMedia` from `@castmill/ui-common/testing`.
- See `agents/packages/ui-common/README.md` ("Responsive List Pages") and
  `packages/dashboard/AGENTS.md`.

## 🔀 URL-Based Routing

The Dashboard uses URL-based routing with organization context:

```typescript
// ✅ Always include organization ID
navigate(`/org/${store.organizations.selectedId}/teams`);

// ❌ Never navigate without org context
navigate('/teams'); // WRONG!
```

See `AGENTS.md` for complete routing patterns.

## 🔧 Common Commands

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

## ⚠️ Important Guidelines

### DO:
- Read `agents/` documentation before making changes
- Use TypeScript for all new frontend code
- Write comprehensive tests (>90% coverage target)
- Follow existing ESLint/Prettier configurations
- Update `agents/` docs when making architectural changes
- Localize user-facing strings in localized packages using their i18n systems
- Add dashboard translation keys to all 10 language files

### DON'T:
- Modify `yarn.lock` manually
- Remove the root `**/cliui/*` resolutions: Yarn 1 merges `@isaacs/cliui`'s `*-cjs` aliases with the real CommonJS packages, so `cliui` can otherwise receive ESM dependencies and break `yarn install`
- Install packages without checking workspace compatibility
- Ignore TypeScript errors
- Make changes without understanding cross-package impacts
- Skip writing tests
- Create unnecessary files in the root directory
- Commit hardcoded user-facing strings in localized packages
- Add views, dialogs, or addon UI that only work in dark mode
- Add UI that only works on desktop, or reimplement components that exist in ui-common

## 🎯 Focus Areas

When providing assistance, prioritize:

1. **Code correctness** - TypeScript compliance and proper error handling
2. **Test coverage** - Comprehensive tests with >90% coverage target
3. **Internationalization** - Localize dashboard UI; keep the legacy adapter in English
4. **URL-based routing** - Maintain organization context in URLs
5. **Architecture consistency** - Maintain existing patterns
6. **Performance** - Consider build times and runtime efficiency
7. **User experience** - Prioritize accessibility and professional UI/UX
8. **Maintainability** - Write clear, documented, testable code
9. **Documentation currency** - Keep `agents/` docs updated

## 📋 Quality Standards

This is a **professional digital signage platform serving enterprise customers**. Code quality, reliability, and professional presentation are critical. Always leverage the comprehensive `agents/` directory documentation to provide contextually appropriate suggestions that maintain the high standards expected in enterprise software.

## 🔗 Additional Resources

- Main documentation: `AGENTS.md` in project root
- Comprehensive AI docs: `agents/` directory
- Package-specific guidance: `agents/packages/[package-name]/`
- System architecture: `agents/systems/`
- Deployment guides: `agents/infrastructure/`

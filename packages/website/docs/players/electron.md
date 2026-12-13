---
sidebar_position: 5
title: Electron player
description: Build and run the Castmill desktop player on Linux and Windows computers that drive a screen.
---

# Electron player

The Electron player runs Castmill as a desktop application on a computer connected to a screen, such as a small form factor PC. It can run in kiosk mode, be updated from the dashboard, and restart, reboot, or shut down the computer.

| Property | Value |
| --- | --- |
| Supported systems | Linux (x64 and arm64) and Windows (x64) |
| Package formats | AppImage (Linux); NSIS installer (Windows) |
| Device ID | SHA-256 hash of the computer's MAC address |

## Features

- **Offline cold start.** The application and its cache are stored on the computer, so it can start without a network connection and play its last content.
- **Kiosk mode.** Production builds open full screen in kiosk mode.
- **Maintenance.** Restart app, quit, reboot, shut down, and application update. Reboot runs the system `reboot` command and shutdown runs `poweroff`, so the user that runs the player must be allowed to run them. In development builds, reboot, shutdown, and update are blocked.
- **Telemetry** for the dashboard's **Telemetry** tab.
- **CSS rotation** of the playback area when you set an orientation in the dashboard.

The player does not add itself to the system's startup items. Configure your operating system to start the player automatically when the screen's user logs in.

## Configure the build

### Server address

Choose the server on the device in **Settings** > **Server** in the [on-screen menu](on-screen-menu-and-debugging.md): **Production**, **Development** (the servers the player was built with), or **Custom…** to type any other address. The choices, and the build-time variables that set them, are the same as for the [Android player](android.md#configure-the-server-address).

### Application settings

The Electron app reads `.env.development` for `yarn dev` and `.env.production` for packaged builds, both in `packages/platforms/electron-player`:

| Variable | Description | Required |
| --- | --- | --- |
| `VITE_APP_TYPE` | Application type reported to the dashboard, for example `Electron` | Yes |
| `VITE_KIOSK` | `true` to open in kiosk mode | Yes |
| `VITE_FULLSCREEN` | `true` to open full screen | Yes |
| `VITE_GOOGLE_API_KEY` | Google API key with the Geolocation API enabled, used to report the device's location | No |
| `VITE_DEBUG_OVERLAY` | `true` to show the [playback debug overlay](on-screen-menu-and-debugging.md#playback-debug-overlay) at startup | No |

The production file sets `VITE_KIOSK=true` and `VITE_FULLSCREEN=true`. Without `VITE_GOOGLE_API_KEY` the player works normally but cannot report its location.

## Build from source

Run these commands from `packages/platforms/electron-player` after installing dependencies at the repository root with `yarn install`.

Run the player in development mode:

```bash
yarn dev
```

Build a package for testing:

```bash
yarn build:linux   # AppImage
yarn build:win     # NSIS installer
```

Release builds are built from a Castmill release with your servers' build-time variables (see [Server address](#server-address)), one per platform, after setting `version` in `package.json` to the release version:

```bash
yarn package:release --linux AppImage --x64     # linux-x64
yarn package:release --linux AppImage --arm64   # linux-arm64
yarn package:release --win nsis --x64           # windows-x64
```

`package:release` fails when the servers are not configured. electron-builder writes the installer and its update metadata (`latest-linux.yml`, `latest-linux-arm64.yml`, or `latest.yml`) to `dist/`. Builds are not code signed, so Windows SmartScreen warns when you install one by hand.

## Install

On Windows, run the installer. It installs the player for the current user without prompts. On Linux, copy the AppImage to a folder the player's user can write under a name without a version, such as `~/Applications/castmill-player.AppImage`, make it executable, and run it. Updates replace that file. If its name contains a version, the update is saved under the new version's name and the old file is deleted, which breaks autostart entries and shortcuts that point to it. AppImages need FUSE (`libfuse2`). The player must be able to replace the AppImage to update itself. Start the player. It opens the **Register Your Device** screen with a pincode. Register it as described in [Players overview](overview.md#how-registration-works).

## Update the player

When the server the player is connected to has an update host, the device's **Maintenance** tab in the dashboard shows when a newer player is available. **Update App** installs the newest player published on the update host for the computer's platform (`{update host}/electron/app/{platform}/{version}/`, where `platform` is `linux-x64`, `linux-arm64`, or `windows-x64`). The player downloads and verifies the new version, then quits, installs it, and starts again. Playback stops while the update is installed. **Update App** in the [on-screen menu](on-screen-menu-and-debugging.md) does the same. If the newest version on the update host is older than the installed one, for example after a release was withdrawn, **Update App** installs it.

Only the Windows installer and AppImages can update this way. Players connected to a server without an update host, or to a custom server, cannot be updated from the dashboard. Install a new version by hand instead.

## Platform notes

- To leave kiosk mode on a test machine, open the [on-screen menu](on-screen-menu-and-debugging.md) and select **Quit App**.
- If the screen must be rotated as a whole, including the desktop, use the operating system's display settings and keep the dashboard orientation at 0 degrees to avoid rotating twice.
- Disable screen blanking, sleep, and update prompts on the computer so they do not cover the player.

---
sidebar_position: 4.5
title: Samsung Tizen (SSSP) player
description: Build, install, and update the Castmill player for Samsung Smart Signage displays running Tizen, such as the OM55N-S.
---

# Samsung Tizen (SSSP) player

The Samsung player is a Tizen web application (WGT) for Samsung Smart Signage Platform (SSSP) displays running Tizen, such as the OM55N-S. It uses Samsung's B2B control API for power and updates, the product and network APIs for identification and telemetry, and the Tizen download and filesystem APIs to keep media on the display.

| Property | Value |
| --- | --- |
| Supported displays | Samsung SSSP 4 (Tizen 3.0) and newer, for example the OM55N-S |
| Application ID | `CstmlPlay0.CastmillPlayer` |
| Launcher title | **CastmillPlayer** |
| Package format | WGT, with an `sssp_config.xml` for the URL Launcher |

:::caution
Samsung support is new and has not yet been validated on every model. Test playback, video transitions, reboots, and updates on the displays you plan to use before you deploy at scale.
:::

## Features

- **Offline cold start.** Public media is downloaded by the display's download manager into the app's private storage, so large videos are not held in memory and survive reboots. Channel and playlist data and widget code up to 5 MiB per file are also saved to private storage, so the display can start without a network connection and play its last content.
- **Maintenance.** Restart app, reboot, shut down, and application update. Credentials and settings are kept.
- **Telemetry.** Model, Tizen version, firmware, panel temperature, uptime, storage, memory, CPU, and network information (including the Wi-Fi network name and signal) where the display supports it.
- **Self-recovery.**
  - Every start turns the screen saver off.
  - The app reloads if startup takes longer than 3 minutes or the page stops responding for 60 seconds. After repeated startup failures it waits one more minute after each failure, up to nine minutes, before retrying.
- **Rotation.** The orientation set in the dashboard is applied with CSS.
- **Remote control.** The **Return** key closes the on-screen menu and dialogs.
- **Video decoder limit.** Like webOS displays, the player loads at most two videos at a time. See [Video playback limitations](webos.md#video-playback-limitations); the same rules apply.

The hardware ID is a SHA-256 hash of the display's wired MAC address (or the active network's MAC address when the wired one is unavailable).

## Prerequisites

- The Castmill repository with dependencies installed (`yarn install` at the repository root).
- [Tizen Studio](https://developer.samsung.com/smarttv/develop/getting-started/setting-up-sdk/installing-tv-sdk.html) with the TV extension and its `tizen` CLI.
- A Samsung certificate profile created in the Tizen Studio Certificate Manager. Signage displays need a Samsung distributor certificate for a partner or public privilege level, because the player uses Samsung's B2B control API.
- A display with a network connection to your Castmill server.

## Build and package

```bash
# from the repository root
yarn build:cache && yarn build:player && yarn build:device
cd packages/platforms/tizen-player
yarn build
TIZEN_SECURITY_PROFILE=<your profile> yarn package
```

`yarn package` signs `dist/` with the profile and writes:

- `build/CastmillPlayer.wgt`, the signed application.
- `build/sssp_config.xml`, which tells the display's URL Launcher the version and size of the widget.

The version in `public/config.xml` must match `package.json`; packaging stops if they differ. Use `yarn package:release` for a minified build without source maps.

## Install

### From a web server (URL Launcher)

1. Copy `CastmillPlayer.wgt` and `sssp_config.xml` to a folder on an HTTPS server, for example `https://update.example.com/tizen/app/1.0.0/`.
2. On the display, open **Menu** > **System** > **Play via** and select **URL Launcher**.
3. Open **URL Launcher Settings** > **Install Web App** and enter the folder address.

The display downloads and installs the widget and starts it after every reboot.

### From a USB drive

Copy `CastmillPlayer.wgt` and `sssp_config.xml` into a `wgt` folder on a USB drive and connect it to the display. The display asks to install the application.

## Updates

With an update host configured (see [Configuration](../administration/configuration.md)), upload each release as:

```text
tizen/app/{version}/CastmillPlayer.wgt
tizen/app/{version}/sssp_config.xml   # upload last
```

**Update App** points the display's URL Launcher at the version folder and reboots the display, which then installs the new widget. A version counts as released once its `sssp_config.xml` and `CastmillPlayer.wgt` are both uploaded. Versions must be `x.y.z`. Displays only install a version that is higher than the installed one, so roll back by releasing a new version.

## Known limitations

- Rotation uses CSS. The display's own portrait setting is a different option; leave it off.
- Firmware updates and power schedules are not managed from Castmill yet. Use Samsung MagicINFO or the display menu.
- Behavior has been designed from Samsung's published APIs. Physical validation is required for: the two-video decoder budget, media playback from the app's private storage, the URL Launcher update flow, and the reported network and Wi-Fi signal values.

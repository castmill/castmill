# electron-player

The Castmill Player for Linux and Windows, an Electron application with Solid and TypeScript.

## Recommended IDE Setup

- [VSCode](https://code.visualstudio.com/) + [ESLint](https://marketplace.visualstudio.com/items?itemName=dbaeumer.vscode-eslint) + [Prettier](https://marketplace.visualstudio.com/items?itemName=esbenp.prettier-vscode)

## Project Setup

### Install

```bash
$ yarn
```

### Environment Variables

Copy the relevant `.env.*` file and configure the variables. The following environment variables are available:

| Variable              | Description                                                   | Required |
| --------------------- | ------------------------------------------------------------- | -------- |
| `VITE_APP_TYPE`       | Application type identifier (e.g. `Electron`, `Electron-dev`) | Yes      |
| `VITE_KIOSK`          | Enable kiosk mode (`true`/`false`)                            | Yes      |
| `VITE_FULLSCREEN`     | Enable fullscreen mode (`true`/`false`)                       | Yes      |
| `VITE_GOOGLE_API_KEY` | Google API key for geolocation services                       | No\*     |
| `VITE_DEBUG_OVERLAY`  | Show the playback debug overlay at startup (`true`/`false`)   | No       |

The Castmill servers and their update hosts are not set here: they are
inlined into `@castmill/device` (see "Servers" in its README) and checked by
`yarn package:release`.

#### Geolocation & Google API Key

Electron does not bundle a Google API key like Chrome does. Without one, Chromium's built-in network location provider cannot authenticate with Google's Geolocation service, and `navigator.geolocation` calls will always time out.

To enable geolocation:

1. Create a project in [Google Cloud Console](https://console.cloud.google.com/)
2. Enable the **Geolocation API**
3. Create an API key (restrict it to the Geolocation API for security)
4. Set `VITE_GOOGLE_API_KEY` in your `.env.development` or `.env.production` file:
   ```dotenv
   VITE_GOOGLE_API_KEY=your-api-key-here
   ```

The key is injected at build time and passed to Chromium via `process.env.GOOGLE_API_KEY` in the main process. Google's free tier allows 40,000 geolocation calls per month, which is more than sufficient for signage devices that only resolve location at startup.

> **Note**: If `VITE_GOOGLE_API_KEY` is not set, the player will still function normally — geolocation will simply return `undefined` and a warning will be logged at startup.

### Development

```bash
$ yarn dev
```

### Build

```bash
# Local builds, for development (no update metadata is needed)
$ yarn build:linux
$ yarn build:win
$ yarn build:mac
```

### Release builds

Installations build the player from a Castmill release tag with their own
servers (the `VITE_*` variables of `@castmill/device`, which
`package:release` checks), after setting `version` in `package.json` to the
release version. One build per platform:

```bash
$ yarn package:release --linux AppImage --x64    # linux-x64
$ yarn package:release --linux AppImage --arm64  # linux-arm64
$ yarn package:release --win nsis --x64          # windows-x64
```

Each writes the installer (`castmill-player-<version>-linux-x86_64.AppImage`,
`castmill-player-<version>-linux-arm64.AppImage` or
`castmill-player-<version>-windows-x64.exe`) and its electron-updater metadata
(`latest-linux.yml`, `latest-linux-arm64.yml` or `latest.yml`) to `dist/`.
Only AppImages and the NSIS installer can update themselves; there are no
deb, snap or macOS release builds. Builds are not code signed yet, so Windows
SmartScreen warns when a build is installed by hand.

### Updates

The player never updates by itself. It reports its version (`appVersion`) and
platform (`appPlatform`, e.g. `linux-x64`), and the Castmill server offers the
newest build for that platform on its update host
(`electron/app/<platform>/<version>/`, see `agents/systems/PLAYER-UPDATES.md`).
When **Update App** is used in the dashboard or the on-screen menu, the player
reads that version's `manifest.json` from the update host of the server it
uses, checks that it is for this platform, points electron-updater at that
version folder, downloads and verifies the installer and restarts into it.
Older versions are installed too, so a release is rolled back by removing it
from the update host.

Update App is offered only by packaged builds that can replace themselves: the
NSIS install on Windows, and an AppImage on Linux. An AppImage must be run
from a file the player's user can write, and needs FUSE (`libfuse2`). Install
it under a name without a version, e.g.
`~/Applications/castmill-player.AppImage`: electron-updater replaces that file,
but if the name contains a version it saves the update under the new version's
name and deletes the old file, breaking autostart entries that point to it.

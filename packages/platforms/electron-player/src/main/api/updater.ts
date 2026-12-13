// App updates chosen by the Castmill server (Castmill.PlayerUpdates). Each
// version of each platform is a folder on the update host:
//
//   electron/app/<platform>/<version>/
//     castmill-player-<version>-<os>-<arch>.{AppImage,exe}   the installer
//     latest*.yml      electron-updater metadata (file name, sha512, size)
//     manifest.json    { version, platform, ... }, uploaded last
//
// The renderer passes the version's manifest.json, after checking that it is
// on the update host of the server the player uses (`requireUpdateTarget`).
// electron-updater is pointed at that folder, so it installs exactly that
// version, also a lower one (rollback), and checks its sha512.
import { app } from 'electron';
import { is } from '@electron-toolkit/utils';
import { autoUpdater } from 'electron-updater';

export interface AppInfo {
  /** The installed version, from package.json. */
  version: string;
  /** The build's platform on the update host, e.g. linux-x64. */
  platform?: string;
  /** Whether the app can install updates (packaged AppImage or NSIS). */
  updatable: boolean;
}

interface Manifest {
  version: string;
  platform: string;
}

const PLATFORMS: Record<string, string> = {
  linux: 'linux',
  win32: 'windows',
  darwin: 'mac',
};
const ARCHS = ['x64', 'arm64'];
const VERSION = /^\d{1,9}(\.\d{1,9}){2}$/;

/** The platform of this build on the update host, e.g. linux-x64. */
export const getAppPlatform = (): string | undefined => {
  const platform = PLATFORMS[process.platform];
  return platform && ARCHS.includes(process.arch)
    ? `${platform}-${process.arch}`
    : undefined;
};

/**
 * Only packaged AppImages (Linux) and NSIS installs (Windows) can replace
 * themselves. electron-updater finds the AppImage through $APPIMAGE.
 */
const canUpdate = (): boolean =>
  !is.dev &&
  app.isPackaged &&
  ((process.platform === 'linux' && !!process.env.APPIMAGE) ||
    process.platform === 'win32');

export const getAppInfo = (): AppInfo => ({
  version: app.getVersion(),
  platform: getAppPlatform(),
  updatable: canUpdate() && !!getAppPlatform(),
});

let running: Promise<void> | undefined;
let configured = false;

const configure = () => {
  if (configured) return;
  configured = true;
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.allowDowngrade = true;
  // The previous version's blockmap is in another folder.
  autoUpdater.disableDifferentialDownload = true;
  // Errors are also thrown to the caller; without a listener the emitter
  // would throw them again.
  autoUpdater.on('error', (error) => {
    console.error('Update failed:', error);
  });
};

const readManifest = async (manifestUrl: string): Promise<Manifest> => {
  const response = await fetch(manifestUrl, { cache: 'no-store' });
  if (!response.ok) {
    throw new Error(`Unable to read ${manifestUrl}: ${response.status}`);
  }
  const manifest = (await response.json()) as Partial<Manifest>;
  if (typeof manifest.version !== 'string' || !VERSION.test(manifest.version)) {
    throw new Error(`Invalid version in ${manifestUrl}`);
  }
  const platform = getAppPlatform();
  if (manifest.platform !== platform) {
    throw new Error(
      `The update is for ${manifest.platform}, this player is ${platform}`
    );
  }
  return manifest as Manifest;
};

const install = async (manifestUrl: string): Promise<void> => {
  if (!canUpdate()) {
    throw new Error('This installation of the player cannot update itself');
  }
  if (!/^https:\/\/[^?#]+\/manifest\.json$/.test(manifestUrl)) {
    throw new Error(`Invalid update manifest: ${manifestUrl}`);
  }
  const manifest = await readManifest(manifestUrl);
  if (manifest.version === app.getVersion()) {
    console.log(`Version ${manifest.version} is already installed`);
    return;
  }

  configure();
  autoUpdater.setFeedURL({
    provider: 'generic',
    url: manifestUrl.slice(0, -'manifest.json'.length),
  });

  const result = await autoUpdater.checkForUpdates();
  const version = result?.updateInfo.version;
  if (version !== manifest.version) {
    throw new Error(
      `The update metadata is for ${version}, expected ${manifest.version}`
    );
  }
  console.log(`Installing version ${version}...`);
  await autoUpdater.downloadUpdate();
  // Silent install, then start the new version.
  autoUpdater.quitAndInstall(true, true);
};

/**
 * Installs the version whose manifest.json is at `manifestUrl` and restarts
 * the app. Resolves without restarting when it is already installed.
 */
export const update = (manifestUrl: string): Promise<void> => {
  if (!running) {
    running = install(manifestUrl).finally(() => {
      running = undefined;
    });
  }
  return running;
};

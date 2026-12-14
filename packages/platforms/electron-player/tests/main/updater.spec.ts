import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { is } from '@electron-toolkit/utils';
import { app } from 'electron';

const mockAutoUpdater = {
  autoDownload: true,
  autoInstallOnAppQuit: true,
  allowDowngrade: false,
  disableDifferentialDownload: false,
  on: vi.fn(),
  setFeedURL: vi.fn(),
  checkForUpdates: vi.fn(),
  downloadUpdate: vi.fn(),
  quitAndInstall: vi.fn(),
};

vi.mock('electron-updater', () => ({ autoUpdater: mockAutoUpdater }));
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }));
const fetchMock = vi.fn();
vi.mock('electron', () => ({
  app: { getVersion: vi.fn(), isPackaged: true },
  net: { fetch: (...args: unknown[]) => fetchMock(...args) },
}));

const base = 'https://update.example.com/electron/app/linux-x64/1.3.0/';
const manifestUrl = `${base}manifest.json`;

const originalPlatform = process.platform;
const originalArch = process.arch;
const setProcess = (platform: string, arch: string) => {
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
  });
  Object.defineProperty(process, 'arch', { value: arch, configurable: true });
};

const respond = (manifest: unknown, ok = true) =>
  fetchMock.mockResolvedValue({
    ok,
    status: ok ? 200 : 404,
    json: async () => manifest,
  });

const loadUpdater = () => import('../../src/main/api/updater');

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubGlobal('__CASTMILL_UPDATE_URLS__', [
    'https://update.example.com',
    'https://update.example.dev',
  ]);
  vi.stubEnv('APPIMAGE', '/opt/castmill-player.AppImage');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  setProcess('linux', 'x64');
  is.dev = false;
  vi.mocked(app.getVersion).mockReturnValue('1.2.0');
  mockAutoUpdater.checkForUpdates.mockResolvedValue({
    updateInfo: { version: '1.3.0' },
  });
  mockAutoUpdater.downloadUpdate.mockResolvedValue([]);
  respond({ version: '1.3.0', platform: 'linux-x64' });
});

afterEach(() => {
  setProcess(originalPlatform, originalArch);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('getAppInfo', () => {
  it('reports the version, platform and whether the app can update', async () => {
    const { getAppInfo } = await loadUpdater();
    expect(getAppInfo()).toEqual({
      version: '1.2.0',
      platform: 'linux-x64',
      updatable: true,
    });

    setProcess('win32', 'x64');
    expect(getAppInfo()).toMatchObject({
      platform: 'windows-x64',
      updatable: true,
    });
  });

  it('cannot update outside an AppImage, in development or on other platforms', async () => {
    const { getAppInfo } = await loadUpdater();

    vi.stubEnv('APPIMAGE', '');
    expect(getAppInfo().updatable).toBe(false);

    vi.stubEnv('APPIMAGE', '/opt/castmill-player.AppImage');
    is.dev = true;
    expect(getAppInfo().updatable).toBe(false);

    is.dev = false;
    setProcess('linux', 'ia32');
    expect(getAppInfo()).toMatchObject({
      platform: undefined,
      updatable: false,
    });
  });
});

describe('update', () => {
  it('installs the version of the manifest from its folder', async () => {
    const { update } = await loadUpdater();

    await update(manifestUrl);

    expect(fetchMock).toHaveBeenCalledWith(manifestUrl, { cache: 'no-store' });
    expect(mockAutoUpdater.allowDowngrade).toBe(true);
    expect(mockAutoUpdater.autoDownload).toBe(false);
    expect(mockAutoUpdater.setFeedURL).toHaveBeenCalledWith({
      provider: 'generic',
      url: base,
    });
    expect(mockAutoUpdater.downloadUpdate).toHaveBeenCalledOnce();
    expect(mockAutoUpdater.quitAndInstall).toHaveBeenCalledWith(true, true);
  });

  it('does nothing when the version is installed', async () => {
    vi.mocked(app.getVersion).mockReturnValue('1.3.0');
    const { update } = await loadUpdater();

    await update(manifestUrl);

    expect(mockAutoUpdater.checkForUpdates).not.toHaveBeenCalled();
    expect(mockAutoUpdater.quitAndInstall).not.toHaveBeenCalled();
  });

  it('only reads manifests of version folders on the update hosts', async () => {
    const { update } = await loadUpdater();

    for (const url of [
      'https://evil.example.com/electron/app/linux-x64/1.3.0/manifest.json',
      'https://update.example.com.evil.com/electron/app/linux-x64/1.3.0/manifest.json',
      'https://update.example.com/electron/app/linux-x64/../1.3.0/manifest.json',
      'https://update.example.com/electron/app/linux-x64/1.3.0/manifest.json?x',
      'https://update.example.com/android/app/1.3.0/manifest.json',
    ]) {
      await expect(update(url)).rejects.toThrow('Invalid update manifest');
    }
    expect(fetchMock).not.toHaveBeenCalled();

    await update(
      'https://update.example.dev/electron/app/linux-x64/1.3.0/manifest.json'
    );
    expect(mockAutoUpdater.quitAndInstall).toHaveBeenCalledOnce();
  });

  it('refuses a folder for another platform before reading it', async () => {
    const { update } = await loadUpdater();

    await expect(
      update(
        'https://update.example.com/electron/app/windows-x64/1.3.0/manifest.json'
      )
    ).rejects.toThrow(
      'The update is for windows-x64, this player is linux-x64'
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a manifest for another version than its folder', async () => {
    respond({ version: '1.2.0', platform: 'linux-x64' });
    const { update } = await loadUpdater();

    await expect(update(manifestUrl)).rejects.toThrow(
      'The manifest is for 1.2.0, expected 1.3.0'
    );
    expect(mockAutoUpdater.setFeedURL).not.toHaveBeenCalled();
  });

  it('refuses a build for another platform', async () => {
    respond({ version: '1.3.0', platform: 'windows-x64' });
    const { update } = await loadUpdater();

    await expect(update(manifestUrl)).rejects.toThrow(
      'The update is for windows-x64, this player is linux-x64'
    );
    expect(mockAutoUpdater.setFeedURL).not.toHaveBeenCalled();
  });

  it('refuses metadata for another version', async () => {
    mockAutoUpdater.checkForUpdates.mockResolvedValue({
      updateInfo: { version: '1.4.0' },
    });
    const { update } = await loadUpdater();

    await expect(update(manifestUrl)).rejects.toThrow(
      'The update metadata is for 1.4.0, expected 1.3.0'
    );
    expect(mockAutoUpdater.downloadUpdate).not.toHaveBeenCalled();
  });

  it('refuses invalid manifests and URLs', async () => {
    const { update } = await loadUpdater();

    await expect(
      update('http://update.example.com/manifest.json')
    ).rejects.toThrow('Invalid update manifest');
    respond({ version: '../1.3.0', platform: 'linux-x64' });
    await expect(update(manifestUrl)).rejects.toThrow('Invalid version');
    respond({}, false);
    await expect(update(manifestUrl)).rejects.toThrow('404');
    expect(mockAutoUpdater.quitAndInstall).not.toHaveBeenCalled();
  });

  it('fails when the app cannot update itself', async () => {
    vi.stubEnv('APPIMAGE', '');
    const { update } = await loadUpdater();

    await expect(update(manifestUrl)).rejects.toThrow('cannot update itself');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('runs one update at a time', async () => {
    const { update } = await loadUpdater();

    await Promise.all([update(manifestUrl), update(manifestUrl)]);

    expect(mockAutoUpdater.downloadUpdate).toHaveBeenCalledOnce();
  });
});

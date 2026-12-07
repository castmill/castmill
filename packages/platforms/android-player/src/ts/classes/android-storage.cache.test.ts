import 'fake-indexeddb/auto';
import { vi, describe, it, expect } from 'vitest';
import { Cache, ItemType } from '@castmill/cache';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { Preferences } from '@capacitor/preferences';
import { AndroidStorage } from './android-storage';

vi.mock('@capacitor/filesystem', () => ({
  Filesystem: {
    stat: vi.fn(),
    mkdir: vi.fn(),
    readdir: vi.fn(),
    deleteFile: vi.fn(),
    getUri: vi.fn(),
    rmdir: vi.fn(),
    copy: vi.fn(),
    rename: vi.fn(),
    checkPermissions: vi.fn(),
  },
  Directory: { Data: 'DATA', Documents: 'DOCUMENTS' },
}));

vi.mock('@capacitor/preferences', () => ({
  Preferences: { get: vi.fn(), set: vi.fn() },
}));

vi.mock('@capacitor/device', () => ({ Device: { getInfo: vi.fn() } }));

vi.mock('@capacitor/core', () => ({
  Capacitor: { convertFileSrc: (uri: string) => uri },
}));

describe('AndroidStorage with the content cache', () => {
  it('keeps cached items whose files are still in the old public cache', async () => {
    const dir = 'cache-dir';
    const legacyUrl = `file:///${Directory.Documents}/${dir}/a.png`;
    vi.mocked(Preferences.get).mockResolvedValue({ value: null });
    vi.mocked(Filesystem.checkPermissions).mockResolvedValue({
      publicStorage: 'granted',
    });
    vi.mocked(Filesystem.readdir).mockImplementation(async ({ directory }) => ({
      files:
        directory === Directory.Documents
          ? ([{ name: 'a.png', size: 5, type: 'file' }] as any)
          : [],
    }));
    vi.mocked(Filesystem.stat).mockImplementation(async ({ directory }) => {
      if (directory === Directory.Data) throw new Error('File does not exist');
      return {} as any;
    });
    // E.g. a full disk.
    vi.mocked(Filesystem.copy).mockRejectedValue(new Error('disk full'));
    vi.mocked(Filesystem.getUri).mockImplementation(
      async ({ path, directory }) => ({ uri: `file:///${directory}/${path}` })
    );
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const storage = new AndroidStorage(dir);
    vi.spyOn(storage as any, 'getFileName').mockReturnValue('a.png');
    const cache = new Cache(storage, 'android-legacy-migration', 10);
    await cache.items.put({
      url: 'http://host/a.png',
      cachedUrl: legacyUrl,
      timestamp: 1,
      size: 5,
      accessed: 0,
      type: ItemType.Media,
      mimeType: 'image/png',
    });

    await cache.init();

    expect((await cache.items.get('http://host/a.png'))?.cachedUrl).toBe(
      legacyUrl
    );
    expect(Filesystem.rmdir).not.toHaveBeenCalled();
    cache.close();
  });
});

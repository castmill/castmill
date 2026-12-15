import { vi, describe, it, beforeEach, afterEach, expect } from 'vitest';
import { AndroidStorage } from './android-storage';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { Device } from '@capacitor/device';
import { Capacitor } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';

vi.mock('@capacitor/filesystem', () => ({
  Filesystem: {
    stat: vi.fn(),
    mkdir: vi.fn(),
    readdir: vi.fn(),
    deleteFile: vi.fn(),
    writeFile: vi.fn(),
    downloadFile: vi.fn(),
    rename: vi.fn(),
    getUri: vi.fn(),
    rmdir: vi.fn(),
    copy: vi.fn(),
    checkPermissions: vi.fn(),
  },
  Directory: {
    Data: 'DATA',
    Documents: 'DOCUMENTS',
  },
}));

vi.mock('@capacitor/preferences', () => ({
  Preferences: {
    get: vi.fn(),
    set: vi.fn(),
  },
}));

vi.mock('@capacitor/device', () => ({
  Device: {
    getInfo: vi.fn(),
  },
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    convertFileSrc: vi.fn(),
  },
}));

describe('AndroidStorage', () => {
  const testDir = 'test-storage';
  let storage: AndroidStorage;

  beforeEach(async () => {
    vi.mocked(Preferences.get).mockResolvedValue({ value: 'true' });
    vi.mocked(Filesystem.checkPermissions).mockResolvedValue({
      publicStorage: 'granted',
    });
    storage = new AndroidStorage(testDir);
    await storage.init();
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  it('should return storage info with used and total space', async () => {
    vi.mocked(Filesystem.readdir).mockResolvedValueOnce({
      files: [
        {
          name: 'file1.txt',
          size: 100,
          type: 'file',
          mtime: Date.now(),
          uri: 'file://test/file1.txt',
        },
        {
          name: 'file2.txt',
          size: 200,
          type: 'file',
          mtime: Date.now(),
          uri: 'file://test/file2.txt',
        },
      ],
    });
    vi.mocked(Device.getInfo).mockResolvedValueOnce({
      diskFree: 500000,
      model: 'Test Model',
      platform: 'android',
      operatingSystem: 'android',
      osVersion: '10.0',
      manufacturer: 'Test Manufacturer',
      isVirtual: false,
      webViewVersion: '1.0', // why need this?
    });

    const info = await storage.info();
    expect(info.used).toBe(300);
    expect(info.total).toBe(250150);
  });

  it('should store a file and return its details', async () => {
    const data = 'test data';
    const url = 'http://example.com/image.png';
    const fileName = 'hashed-filename.png';

    vi.mocked(Filesystem.stat).mockResolvedValueOnce({
      type: 'file',
      size: data.length,
      mtime: Date.now(),
      uri: 'file://test/filepath',
    });
    vi.mocked(Filesystem.writeFile).mockResolvedValueOnce({
      uri: 'file://test/filepath',
    });
    vi.mocked(Filesystem.getUri).mockResolvedValueOnce({
      uri: 'file://test/filepath',
    });
    vi.mocked(Capacitor.convertFileSrc).mockReturnValue('converted-file-url');
    vi.spyOn(storage, 'getFileName').mockResolvedValue(fileName);

    const result = await storage.storeFile(url, data);
    expect(result.result.code).toBe('SUCCESS');
    expect(result.item.url).toBe('converted-file-url');
    expect(result.item.size).toBe(data.length);
  });

  it('should retrieve a file path if the file exists', async () => {
    const url = 'http://example.com/image.png';
    const fileName = 'hashed-filename.png';

    vi.spyOn(storage, 'getFileName').mockReturnValue(fileName);
    vi.mocked(Filesystem.stat).mockResolvedValueOnce({
      type: 'file',
      size: 100,
      mtime: Date.now(),
      uri: 'file://test/file1.txt',
    });

    vi.mocked(Filesystem.getUri).mockResolvedValueOnce({
      uri: `file:///data/files/${testDir}/${fileName}`,
    });
    vi.mocked(Capacitor.convertFileSrc).mockReturnValue('local-url');

    const localUrl = await storage.retrieveFile(url);
    expect(localUrl).toBe('local-url');
    expect(Filesystem.getUri).toHaveBeenCalledWith({
      path: `${testDir}/${fileName}`,
      directory: Directory.Data,
    });
  });

  it('should return undefined if file does not exist', async () => {
    const url = 'http://example.com/image.png';
    const fileName = 'hashed-filename.png';

    vi.spyOn(storage, 'getFileName').mockReturnValue(fileName);
    vi.mocked(Filesystem.stat).mockRejectedValue(new Error('File not found'));

    const filePath = await storage.retrieveFile(url);
    expect(filePath).toBeUndefined();
  });

  it('should delete a file if it exists', async () => {
    const url = 'http://example.com/image.png';
    const fileName = 'hashed-filename.png';

    vi.spyOn(storage, 'getFileName').mockReturnValue(fileName);
    vi.mocked(Filesystem.deleteFile).mockResolvedValueOnce();

    await storage.deleteFile(url);
    expect(Filesystem.deleteFile).toHaveBeenCalledWith({
      path: `${testDir}/${fileName}`,
      directory: Directory.Data,
    });
  });

  it('should throw an error when deleteFile fails', async () => {
    const url = 'http://example.com/image.png';
    const fileName = 'hashed-filename.png';

    vi.spyOn(storage, 'getFileName').mockReturnValue(fileName);
    vi.mocked(Filesystem.deleteFile).mockRejectedValueOnce(
      new Error('Delete failed')
    );

    await expect(storage.deleteFile(url)).rejects.toThrow('Delete failed');
    expect(Filesystem.deleteFile).toHaveBeenCalled();
  });

  it('should delete all files in the directory', async () => {
    vi.mocked(Filesystem.readdir).mockResolvedValueOnce({
      files: [
        {
          name: 'file1.txt',
          size: 100,
          type: 'file',
          mtime: Date.now(),
          uri: 'file://test/file1.txt',
        },
        {
          name: 'file2.txt',
          size: 200,
          type: 'file',
          mtime: Date.now(),
          uri: 'file://test/file2.txt',
        },
      ],
    });

    await storage.deleteAllFiles();
    expect(Filesystem.deleteFile).toHaveBeenCalledTimes(2);
    expect(Filesystem.deleteFile).toHaveBeenCalledWith({
      path: `${testDir}/file1.txt`,
      directory: Directory.Data,
    });
    expect(Filesystem.deleteFile).toHaveBeenCalledWith({
      path: `${testDir}/file2.txt`,
      directory: Directory.Data,
    });
  });

  it('should handle renaming a file', async () => {
    const oldPath = `${testDir}/old-file.txt`;
    const newPath = `${testDir}/new-file.txt`;

    vi.mocked(Filesystem.rename).mockResolvedValueOnce();
    vi.mocked(Filesystem.deleteFile).mockResolvedValueOnce();

    await storage.rename(oldPath, newPath);
    expect(Filesystem.deleteFile).toHaveBeenCalledWith({
      path: newPath,
      directory: Directory.Data,
    });
    expect(Filesystem.rename).toHaveBeenCalledWith({
      from: oldPath,
      to: newPath,
      directory: Directory.Data,
    });
  });

  it('should handle file download and store it', async () => {
    const url = 'http://example.com/file.png';
    const tempPath = `${testDir}/hashed-file-${Date.now()}.tmp`;

    vi.spyOn(storage, 'getFileName').mockReturnValue('hashed-file.png');
    vi.spyOn(storage, 'getTempPath').mockReturnValue(tempPath);
    vi.mocked(Filesystem.downloadFile).mockResolvedValueOnce({
      path: tempPath,
    });
    vi.mocked(Filesystem.rename).mockResolvedValueOnce();
    vi.mocked(Filesystem.stat).mockResolvedValueOnce({
      size: 100,
      type: 'file',
      mtime: Date.now(),
      uri: 'file://test/hashed-file.png',
    });
    vi.mocked(Filesystem.getUri).mockResolvedValueOnce({
      uri: 'file://test/hashed-file.png',
    });
    vi.mocked(Capacitor.convertFileSrc).mockReturnValue('converted-file-url');

    const result = await storage.storeFile(url);
    expect(result.result.code).toBe('SUCCESS');
    expect(result.item.url).toBe('converted-file-url');
    expect(result.item.size).toBe(100);
    expect(Filesystem.downloadFile).toHaveBeenCalledWith({
      path: tempPath,
      url,
      directory: Directory.Data,
      recursive: true,
    });
    expect(Filesystem.rename).toHaveBeenCalledWith({
      from: tempPath,
      to: `${testDir}/hashed-file.png`,
      directory: Directory.Data,
    });
  });

  it('should handle file download failure and return FAILURE', async () => {
    const url = 'http://example.com/a/b/c/file.png';
    const tempPath = `${testDir}/hashed-file-${Date.now()}.tmp`;

    vi.spyOn(storage, 'getFileName').mockReturnValue('hashed-file.png');
    vi.spyOn(storage, 'getTempPath').mockReturnValue(tempPath);
    vi.mocked(Filesystem.downloadFile).mockRejectedValueOnce(
      new Error('Download error')
    );

    vi.mocked(Filesystem.deleteFile).mockRejectedValueOnce(
      new Error('File does not exist')
    );

    const result = await storage.storeFile(url);
    expect(result.result.code).toBe('FAILURE');
    expect(result.result.errMsg).toBe('Download error');
    expect(Filesystem.deleteFile).toHaveBeenCalledWith({
      path: tempPath,
      directory: Directory.Data,
    });
  });

  describe('getFileName', () => {
    it('should return a hashed filename', async () => {
      const url =
        'http://10.0.2.2:4000/devices/10022585-f83a-414c-9fd8-8dca87559cdd/channels';
      const fileName = await storage.getFileName(url);
      expect(fileName).toMatch(/^[a-f0-9]+$/);
    });

    it('should return a hashed filename with extention if present', async () => {
      const url = 'http://10.0.2.2:4000/files/image.png';
      const fileName = await storage.getFileName(url);
      expect(fileName).toMatch(/^[a-f0-9]+\.png$/);
    });

    it('keeps the extension of the last path segment only', async () => {
      // oxlint-disable-next-line @typescript-eslint/no-explicit-any
      const s = storage as any;
      expect(s.getFileName('http://host/v1.2/file')).toMatch(/^[a-f0-9]+$/);
      expect(s.getFileName('http://host/a/movie.final.mp4')).toMatch(
        /^[a-f0-9]+\.mp4$/
      );
      expect(s.getFileName('http://host/a/.hidden')).toMatch(/^[a-f0-9]+$/);
      expect(s.getFileName('http://host/a/file.not-an-ext')).toMatch(
        /^[a-f0-9]+$/
      );
    });
  });

  describe('init', () => {
    it('creates the cache directory in private storage', async () => {
      vi.mocked(Filesystem.stat).mockRejectedValueOnce(new Error('missing'));

      await storage.init();

      expect(Filesystem.mkdir).toHaveBeenCalledWith({
        path: testDir,
        directory: Directory.Data,
        recursive: true,
      });
    });

    it('moves the public cache of older players into private storage', async () => {
      vi.mocked(Preferences.get).mockResolvedValueOnce({ value: null });
      vi.mocked(Filesystem.readdir).mockResolvedValueOnce({
        files: [
          { name: 'a.png', type: 'file' },
          { name: 'b.mp4', type: 'file' },
          { name: 'c.png-1.tmp', type: 'file' },
        ] as any,
      });
      // The cache directory exists; a.png was moved on an earlier start.
      vi.mocked(Filesystem.stat)
        .mockResolvedValueOnce({} as any)
        .mockResolvedValueOnce({} as any)
        .mockRejectedValueOnce(new Error('File does not exist'));

      vi.spyOn(storage, 'getTempPath').mockReturnValue(`${testDir}/b.tmp`);

      await storage.init();

      expect(Filesystem.readdir).toHaveBeenCalledWith({
        path: testDir,
        directory: Directory.Documents,
      });
      expect(Filesystem.copy).toHaveBeenCalledOnce();
      expect(Filesystem.copy).toHaveBeenCalledWith({
        from: `${testDir}/b.mp4`,
        to: `${testDir}/b.tmp`,
        directory: Directory.Documents,
        toDirectory: Directory.Data,
      });
      expect(Filesystem.rename).toHaveBeenCalledWith({
        from: `${testDir}/b.tmp`,
        to: `${testDir}/b.mp4`,
        directory: Directory.Data,
      });
      expect(Filesystem.rmdir).toHaveBeenCalledWith({
        path: testDir,
        directory: Directory.Documents,
        recursive: true,
      });
      expect(Preferences.set).toHaveBeenCalledWith({
        key: 'castmill-legacy-cache-removed',
        value: 'true',
      });
      expect(
        vi.mocked(Filesystem.rmdir).mock.invocationCallOrder[0]
      ).toBeLessThan(vi.mocked(Preferences.set).mock.invocationCallOrder[0]);
    });

    it('keeps and serves the public cache when a file cannot be moved', async () => {
      vi.mocked(Preferences.get).mockResolvedValueOnce({ value: null });
      vi.mocked(Filesystem.readdir).mockResolvedValueOnce({
        files: [{ name: 'a.png', type: 'file' }] as any,
      });
      vi.mocked(Filesystem.stat)
        .mockResolvedValueOnce({} as any)
        .mockRejectedValueOnce(new Error('File does not exist'));
      vi.mocked(Filesystem.copy).mockRejectedValueOnce(new Error('disk full'));
      vi.spyOn(storage, 'getTempPath').mockReturnValue(`${testDir}/a.tmp`);
      vi.spyOn(console, 'error').mockImplementation(() => undefined);

      await storage.init();

      expect(Filesystem.deleteFile).toHaveBeenCalledWith({
        path: `${testDir}/a.tmp`,
        directory: Directory.Data,
      });
      expect(Filesystem.rmdir).not.toHaveBeenCalled();
      expect(Preferences.set).not.toHaveBeenCalled();

      // The file is not in private storage but still in the old cache.
      vi.spyOn(storage, 'getFileName').mockReturnValue('a.png');
      vi.mocked(Filesystem.stat).mockImplementation(async ({ directory }) => {
        if (directory === Directory.Data)
          throw new Error('File does not exist');
        return {} as any;
      });
      vi.mocked(Filesystem.getUri).mockResolvedValueOnce({ uri: 'file:///d' });
      vi.mocked(Capacitor.convertFileSrc).mockReturnValue('legacy-url');

      expect(await storage.retrieveFile('http://host/a.png')).toBe(
        'legacy-url'
      );
      expect(Filesystem.getUri).toHaveBeenCalledWith({
        path: `${testDir}/a.png`,
        directory: Directory.Documents,
      });
    });

    it('never prompts for the storage permission', async () => {
      vi.mocked(Preferences.get).mockResolvedValueOnce({ value: null });
      vi.mocked(Filesystem.checkPermissions).mockResolvedValueOnce({
        publicStorage: 'prompt',
      });

      await storage.init();

      expect(Filesystem.readdir).not.toHaveBeenCalledWith(
        expect.objectContaining({ directory: Directory.Documents })
      );
      expect(Preferences.set).not.toHaveBeenCalled();
    });

    it('keeps entries of the public cache while it cannot be read', async () => {
      const privateFile =
        'https://localhost/_capacitor_file_/data/files/c/a.png';
      const publicFile =
        'https://localhost/_capacitor_file_/storage/emulated/0/Documents/c/a.png';
      expect(storage.canVerifyFile(publicFile)).toBe(true);

      vi.mocked(Preferences.get).mockResolvedValueOnce({ value: null });
      vi.mocked(Filesystem.checkPermissions).mockResolvedValueOnce({
        publicStorage: 'denied',
      });
      vi.mocked(Filesystem.getUri).mockResolvedValueOnce({
        uri: 'file:///data/files/c',
      });
      vi.mocked(Capacitor.convertFileSrc).mockReturnValueOnce(
        'https://localhost/_capacitor_file_/data/files/c'
      );
      await storage.init();

      expect(storage.canVerifyFile(publicFile)).toBe(false);
      expect(storage.canVerifyFile(privateFile)).toBe(true);
      expect(storage.canVerifyFile('https://server.test/a.png')).toBe(true);

      // Readable again, e.g. once the permission is granted.
      vi.mocked(Preferences.get).mockResolvedValueOnce({ value: null });
      vi.mocked(Filesystem.readdir).mockRejectedValueOnce(
        new Error('Directory does not exist')
      );
      await storage.init();
      expect(storage.canVerifyFile(publicFile)).toBe(true);
    });

    it('removes temporary files left by an interrupted download', async () => {
      vi.mocked(Filesystem.readdir).mockResolvedValueOnce({
        files: [
          { name: 'a.mp4', type: 'file', size: 10 },
          { name: 'a.mp4-123.tmp', type: 'file', size: 5 },
          { name: 'b.png-456.tmp', type: 'file', size: 5 },
        ] as any,
      });
      vi.mocked(Filesystem.deleteFile)
        .mockRejectedValueOnce(new Error('busy'))
        .mockResolvedValueOnce();
      vi.spyOn(console, 'error').mockImplementation(() => undefined);

      await expect(storage.init()).resolves.toBeUndefined();

      expect(Filesystem.readdir).toHaveBeenCalledWith({
        path: testDir,
        directory: Directory.Data,
      });
      // One failure does not stop the others from being removed.
      expect(Filesystem.deleteFile).toHaveBeenCalledTimes(2);
      expect(Filesystem.deleteFile).toHaveBeenCalledWith({
        path: `${testDir}/a.mp4-123.tmp`,
        directory: Directory.Data,
      });
      expect(Filesystem.deleteFile).toHaveBeenCalledWith({
        path: `${testDir}/b.png-456.tmp`,
        directory: Directory.Data,
      });
      expect(Filesystem.deleteFile).not.toHaveBeenCalledWith({
        path: `${testDir}/a.mp4`,
        directory: Directory.Data,
      });
    });

    it('does not migrate the public cache again', async () => {
      await storage.init();

      expect(Filesystem.readdir).not.toHaveBeenCalledWith(
        expect.objectContaining({ directory: Directory.Documents })
      );
      expect(Filesystem.rmdir).not.toHaveBeenCalled();
    });

    it('marks a missing public cache as done', async () => {
      vi.mocked(Preferences.get).mockResolvedValueOnce({ value: null });
      vi.mocked(Filesystem.readdir).mockRejectedValueOnce(
        new Error('Directory does not exist')
      );

      await expect(storage.init()).resolves.toBeUndefined();
      expect(Filesystem.rmdir).not.toHaveBeenCalled();
      expect(Preferences.set).toHaveBeenCalledWith({
        key: 'castmill-legacy-cache-removed',
        value: 'true',
      });
    });

    it('retries later when the public cache cannot be read', async () => {
      vi.mocked(Preferences.get).mockResolvedValueOnce({ value: null });
      vi.mocked(Filesystem.readdir).mockRejectedValueOnce(
        new Error('Permission denied')
      );
      vi.spyOn(console, 'error').mockImplementation(() => undefined);

      await expect(storage.init()).resolves.toBeUndefined();
      expect(Preferences.set).not.toHaveBeenCalled();
    });

    it('retries later when the public cache cannot be removed', async () => {
      vi.mocked(Preferences.get).mockResolvedValueOnce({ value: null });
      vi.mocked(Filesystem.readdir).mockResolvedValueOnce({ files: [] });
      vi.mocked(Filesystem.rmdir).mockRejectedValueOnce(
        new Error('Permission denied')
      );
      vi.spyOn(console, 'error').mockImplementation(() => undefined);

      await expect(storage.init()).resolves.toBeUndefined();
      expect(Preferences.set).not.toHaveBeenCalled();
    });
  });

  describe('deleteFile with local URLs', () => {
    it('deletes the file of a local URL from the cache', async () => {
      await storage.deleteFile(
        `https://localhost/_capacitor_file_/data/user/0/app/files/${testDir}/abc123.png`
      );

      expect(Filesystem.deleteFile).toHaveBeenCalledWith({
        path: `${testDir}/abc123.png`,
        directory: Directory.Data,
      });
    });

    it('decodes escaped local URLs', async () => {
      await storage.deleteFile(
        `https://localhost/_capacitor_file_/data/files/${testDir}/a%20b.png`
      );

      expect(Filesystem.deleteFile).toHaveBeenCalledWith({
        path: `${testDir}/a b.png`,
        directory: Directory.Data,
      });
    });

    it('ignores local URLs outside the cache directory', async () => {
      await storage.deleteFile(
        'https://localhost/_capacitor_file_/storage/emulated/0/Documents/other/x.png'
      );
      await storage.deleteFile(
        `https://localhost/_capacitor_file_/data/files/${testDir}/nested/x.png`
      );

      expect(Filesystem.deleteFile).not.toHaveBeenCalled();
    });

    it('ignores files that are already gone', async () => {
      vi.mocked(Filesystem.deleteFile).mockRejectedValueOnce(
        new Error('File does not exist')
      );

      await expect(
        storage.deleteFile(
          `https://localhost/_capacitor_file_/data/files/${testDir}/x.png`
        )
      ).resolves.toBeUndefined();
    });
  });

  it('finds files cached with the naming rule of older players', async () => {
    // Older players kept everything after the first dot: "<hash>.final".
    const url = 'http://host/movie.final.mp4';
    vi.mocked(Filesystem.stat).mockClear();
    vi.mocked(Filesystem.stat)
      .mockRejectedValueOnce(new Error('File does not exist'))
      .mockResolvedValueOnce({} as any);
    vi.mocked(Filesystem.getUri).mockResolvedValueOnce({ uri: 'file:///x' });
    vi.mocked(Capacitor.convertFileSrc).mockReturnValue('old-name-url');

    expect(await storage.retrieveFile(url)).toBe('old-name-url');
    const [, [{ path }]] = vi.mocked(Filesystem.stat).mock.calls;
    expect(path).toMatch(new RegExp(`^${testDir}/[a-f0-9]+\\.final$`));
    // Files of the old public cache are only read while a move is pending.
    expect(Filesystem.stat).toHaveBeenCalledTimes(2);
  });

  it('lists the cached files by local URL, without partial downloads', async () => {
    vi.mocked(Filesystem.readdir).mockResolvedValueOnce({
      files: [
        { name: 'a.png', size: 5, type: 'file', mtime: 0, uri: '' },
        { name: 'b.png-1.tmp', size: 1, type: 'file', mtime: 0, uri: '' },
      ],
    });
    vi.mocked(Filesystem.getUri).mockResolvedValueOnce({ uri: 'file:///a' });
    vi.mocked(Capacitor.convertFileSrc).mockReturnValue('local-a');

    expect(await storage.listFiles()).toEqual([{ url: 'local-a', size: 5 }]);
  });

  it('rethrows storage errors when listing, measuring or clearing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(Filesystem.readdir).mockRejectedValue(new Error('io'));

    await expect(storage.listFiles()).rejects.toThrow('io');
    await expect(storage.info()).rejects.toThrow('io');
    await expect(storage.deleteAllFiles()).rejects.toThrow('io');
  });

  it('uses a fixed size without free disk space information', async () => {
    vi.mocked(Filesystem.readdir).mockResolvedValueOnce({ files: [] });
    vi.mocked(Device.getInfo).mockResolvedValueOnce({} as never);

    expect(await storage.info()).toEqual({ used: 0, total: 10e9 });
  });
});

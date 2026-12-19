import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deleteDirectory,
  deleteFile,
  ensureDirectory,
  listFiles,
  moveFile,
  PRIVATE_ROOT,
  readText,
  resolveLocation,
  writeText,
} from './filesystem';
import { FakeTizen } from '../test-utils/fake-tizen';

describe('Tizen filesystem helpers', () => {
  let fake: FakeTizen;

  beforeEach(() => {
    fake = new FakeTizen();
    vi.stubGlobal('tizen', fake.api());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rejects without the filesystem API', async () => {
    vi.stubGlobal('tizen', undefined);
    await expect(resolveLocation(PRIVATE_ROOT)).rejects.toThrow(
      'Tizen filesystem API is unavailable'
    );
  });

  it('resolves locations and reports failures', async () => {
    const root = await resolveLocation(PRIVATE_ROOT);
    expect(root.fullPath).toBe('wgt-private');
    await expect(resolveLocation('missing', 'r')).rejects.toThrow(
      'filesystem.resolve failed: NotFoundError'
    );
  });

  it('creates missing directories and reuses existing ones', () => {
    const root = fake.file('wgt-private');
    const created = ensureDirectory(root, 'cache');
    expect(created.isDirectory).toBe(true);
    expect(ensureDirectory(root, 'cache').fullPath).toBe(created.fullPath);
  });

  it('replaces a file that blocks a directory name', () => {
    const root = {
      resolve: () => ({ isDirectory: false }),
      createDirectory: vi.fn(() => ({ isDirectory: true })),
    } as unknown as Parameters<typeof ensureDirectory>[0];
    ensureDirectory(root, 'cache');
    expect(root.createDirectory).toHaveBeenCalledWith('cache');
  });

  it('lists, moves, and deletes files', async () => {
    const root = fake.file('wgt-private');
    const dir = ensureDirectory(root, 'cache');
    fake.write('wgt-private/cache/a', 'A');
    expect((await listFiles(dir)).map((file) => file.name)).toEqual(['a']);
    await moveFile(dir, 'wgt-private/cache/a', 'wgt-private/cache/b');
    expect(fake.entries.has('wgt-private/cache/b')).toBe(true);
    await deleteFile(dir, 'wgt-private/cache/b');
    expect(fake.entries.has('wgt-private/cache/b')).toBe(false);
    fake.write('wgt-private/cache/c', 'C');
    await deleteDirectory(root, 'wgt-private/cache');
    expect(fake.entries.has('wgt-private/cache')).toBe(false);
    expect(fake.entries.has('wgt-private/cache/c')).toBe(false);
  });

  it('writes and reads UTF-8 text, replacing existing files', async () => {
    const dir = ensureDirectory(fake.file('wgt-private'), 'cache');
    await writeText(dir, 'data.json', '{"a":"å"}');
    const file = await writeText(dir, 'data.json', '{"b":"ü"}');
    expect(await readText(file)).toBe('{"b":"ü"}');
    await writeText(dir, 'empty.json', '');
    expect(await readText(dir.resolve('empty.json'))).toBe('');
  });

  it('closes streams when writing fails', async () => {
    const close = vi.fn();
    const file = {
      openStream: (_mode: string, ok: (stream: unknown) => void) =>
        ok({
          write: () => {
            throw new Error('disk full');
          },
          close,
        }),
    };
    const dir = {
      createFile: () => file,
    } as unknown as Parameters<typeof writeText>[0];
    await expect(writeText(dir, 'a', 'x')).rejects.toThrow('disk full');
    expect(close).toHaveBeenCalled();
  });

  it('reports stream failures', async () => {
    const dir = ensureDirectory(fake.file('wgt-private'), 'cache');
    fake.failures.openStream = { name: 'IOError' };
    await expect(writeText(dir, 'a', 'x')).rejects.toThrow(
      'filesystem.openStream failed: IOError'
    );
  });
});

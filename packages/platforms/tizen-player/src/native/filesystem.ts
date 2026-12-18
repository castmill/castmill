import {
  callNative,
  tizen,
  type TizenFile,
  type TizenFileStream,
} from './samsung';

/** The app's private, persistent storage on the display. */
export const PRIVATE_ROOT = 'wgt-private';

export function resolveLocation(
  location: string,
  mode: 'r' | 'rw' = 'rw'
): Promise<TizenFile> {
  const filesystem = tizen()?.filesystem;
  if (!filesystem) {
    return Promise.reject(new Error('Tizen filesystem API is unavailable'));
  }
  return callNative<TizenFile>('filesystem.resolve', (ok, fail) =>
    filesystem.resolve(location, ok, fail, mode)
  );
}

/** Returns the child directory `name`, creating it when it is missing. */
export function ensureDirectory(parent: TizenFile, name: string): TizenFile {
  try {
    const existing = parent.resolve(name);
    if (existing.isDirectory) return existing;
  } catch {
    // Missing: created below.
  }
  return parent.createDirectory(name);
}

export function listFiles(directory: TizenFile): Promise<TizenFile[]> {
  return callNative<TizenFile[]>('filesystem.listFiles', (ok, fail) =>
    directory.listFiles(ok, fail)
  );
}

export function deleteFile(directory: TizenFile, path: string): Promise<void> {
  return callNative<void>('filesystem.deleteFile', (ok, fail) =>
    directory.deleteFile(path, () => ok(undefined), fail)
  );
}

export function deleteDirectory(
  parent: TizenFile,
  path: string
): Promise<void> {
  return callNative<void>('filesystem.deleteDirectory', (ok, fail) =>
    parent.deleteDirectory(path, true, () => ok(undefined), fail)
  );
}

export function moveFile(
  directory: TizenFile,
  source: string,
  destination: string
): Promise<void> {
  return callNative<void>('filesystem.moveTo', (ok, fail) =>
    directory.moveTo(source, destination, true, () => ok(undefined), fail)
  );
}

function openStream(
  file: TizenFile,
  mode: 'r' | 'w'
): Promise<TizenFileStream> {
  return callNative<TizenFileStream>('filesystem.openStream', (ok, fail) =>
    file.openStream(mode, ok, fail, 'UTF-8')
  );
}

/** Creates or replaces `name` in `directory` with `text`. */
export async function writeText(
  directory: TizenFile,
  name: string,
  text: string
): Promise<TizenFile> {
  let file: TizenFile;
  try {
    file = directory.createFile(name);
  } catch {
    file = directory.resolve(name);
  }
  const stream = await openStream(file, 'w');
  try {
    stream.write(text);
  } finally {
    stream.close();
  }
  return file;
}

export async function readText(file: TizenFile): Promise<string> {
  const stream = await openStream(file, 'r');
  try {
    // A UTF-8 file has at least as many bytes as characters.
    return stream.read(Math.max(1, file.fileSize ?? 0));
  } finally {
    stream.close();
  }
}

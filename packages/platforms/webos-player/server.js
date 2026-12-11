/**
 * Simple development server that serves a built IPK so it can be installed on
 * an LG display through SCAP's application update. Usage:
 *
 *   node server.js [build|latest|tpd|test]
 *   node server.js <directory>
 *
 * With a directory, the IPK with the highest version in its filename (for
 * example castmill-player-1.44.2.ipk downloaded from the update server) is
 * served. The directory is rescanned on every request, so newly downloaded
 * IPKs are picked up without restarting.
 *
 * Set PORT to change the default port (3232).
 */
import {
  createReadStream,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { version } = JSON.parse(
  readFileSync(join(here, 'public/appinfo.json'), 'utf8')
);
const versionedIpk = `com.lg.app.signage_${version}_all.ipk`;

const SOURCES = {
  build: { file: versionedIpk, root: join(here, 'build') },
  latest: { file: 'player.ipk', root: join(here, 'releases/latest') },
  tpd: { file: versionedIpk, root: join(here, 'releases/tpd') },
  test: { file: versionedIpk, root: join(here, 'releases/test') },
};

const arg = process.argv[2] || 'build';
const source = SOURCES[arg.toLowerCase()];
const ipkDir = source ? undefined : resolve(arg);
if (!source && !isDirectory(ipkDir)) {
  console.error(
    `Unknown source "${arg}". Use one of: ${Object.keys(SOURCES).join(', ')}, or a directory containing IPKs`
  );
  process.exit(1);
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function versionOf(file) {
  const match = file.match(/(\d+(?:\.\d+)+)(?=[^\d]*\.ipk$)/i);
  return match ? match[1].split('.').map(Number) : [];
}

function compareVersions(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? -1) - (b[i] ?? -1);
    if (diff) return diff;
  }
  return 0;
}

// Picks the IPK with the highest filename version, newest mtime on ties.
function latestIpkIn(dir) {
  const candidates = readdirSync(dir)
    .filter((file) => file.toLowerCase().endsWith('.ipk'))
    .map((file) => {
      const path = join(dir, file);
      const stat = statSync(path);
      return stat.isFile()
        ? { path, version: versionOf(file), mtime: stat.mtimeMs }
        : undefined;
    })
    .filter(Boolean);
  candidates.sort(
    (a, b) => compareVersions(b.version, a.version) || b.mtime - a.mtime
  );
  return candidates[0]?.path;
}

function currentIpkPath() {
  return ipkDir ? latestIpkIn(ipkDir) : join(source.root, source.file);
}

const initialIpk = currentIpkPath();
if (!initialIpk || !existsSync(initialIpk)) {
  console.warn(
    ipkDir
      ? `Warning: no .ipk files in ${ipkDir} yet.`
      : `Warning: ${initialIpk} does not exist yet. Run "yarn build && yarn package".`
  );
}

const port = Number(process.env.PORT) || 3232;
const distRoot = resolve(here, 'dist');
const IPK_ROUTE = '/application/com.lg.app.signage.ipk';
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ipk': 'application/octet-stream',
};

function sendFile(req, res, path, contentType) {
  let size;
  try {
    const stat = statSync(path);
    if (!stat.isFile()) throw new Error('Not a file');
    size = stat.size;
  } catch {
    res.writeHead(404).end('Not found');
    return;
  }
  res.writeHead(200, {
    'Content-Type':
      contentType || MIME_TYPES[extname(path)] || 'application/octet-stream',
    'Content-Length': size,
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  createReadStream(path).pipe(res);
}

// Resolves a request path inside dist, rejecting traversal outside it.
function distPath(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return undefined;
  }
  const path = resolve(distRoot, `.${decoded}`);
  if (path !== distRoot && !path.startsWith(distRoot + sep)) return undefined;
  return path === distRoot || decoded.endsWith('/')
    ? join(path, 'index.html')
    : path;
}

const server = createServer((req, res) => {
  let pathname;
  try {
    ({ pathname } = new URL(req.url || '/', 'http://localhost'));
  } catch {
    res.writeHead(400).end('Bad request');
    return;
  }
  console.log('Request', pathname);
  res.on('finish', () => console.log('Finished', pathname));

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405).end();
    return;
  }
  if (pathname === IPK_ROUTE) {
    const ipkPath = currentIpkPath();
    if (!ipkPath) {
      res.writeHead(404).end('No IPK found');
      return;
    }
    console.log(`Sending ${ipkPath}`);
    sendFile(req, res, ipkPath, 'application/octet-stream');
    return;
  }
  const path = distPath(pathname);
  if (!path) {
    res.writeHead(404).end('Not found');
    return;
  }
  sendFile(req, res, path);
});

server.listen(port, () => {
  console.log(
    ipkDir
      ? `Serving the latest IPK in ${ipkDir} (currently ${initialIpk ?? 'none'})`
      : `Serving ${initialIpk}`
  );
  console.log(`IPK URL: http://<this-machine-ip>:${port}${IPK_ROUTE}`);
});

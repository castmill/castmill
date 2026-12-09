#!/usr/bin/env node
// Fails a release build of @castmill/device when the installation's servers
// are not configured. Castmill has no built-in servers: they are inlined from
// these variables (environment or packages/device/.env*), see "Servers" in the
// README. The servers are read with the player's own code (servers.ts), so a
// build passes only if the player ends up with the configured servers.
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, loadEnv } from 'vite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const env = loadEnv('production', root, 'VITE_');

const vite = await createServer({
  root,
  mode: 'production',
  configFile: false,
  logLevel: 'error',
  server: { middlewareMode: true, hmr: false },
  appType: 'custom',
});
let servers;
try {
  servers = await vite.ssrLoadModule('/src/classes/servers.ts');
} finally {
  await vite.close();
}
const { normalizeServerUrl, serversFromEnv, getDefaultServer } = servers;

const errors = [];
const httpsUrl = (name, { optional = false } = {}) => {
  const value = env[name];
  if (!value) {
    if (!optional) errors.push(`${name} is required`);
    return undefined;
  }
  const url = normalizeServerUrl(value);
  if (!url || !url.startsWith('https://')) {
    errors.push(`${name} must be an https:// URL, got ${value}`);
    return undefined;
  }
  return url;
};

const expected = [];
for (const [prefix, name] of [
  ['VITE_PRODUCTION', 'Production'],
  ['VITE_DEV', 'Development'],
]) {
  if (prefix === 'VITE_DEV' && !env.VITE_DEV_BASE_URL) continue;
  const url = httpsUrl(`${prefix}_BASE_URL`);
  // Optional: a server whose networks have their own dashboards has no single
  // dashboard; the player then shows only the pincode.
  const dashboardUrl = httpsUrl(`${prefix}_DASHBOARD_URL`, { optional: true });
  const updateUrl = httpsUrl(`${prefix}_UPDATE_URL`);
  if (url) expected.push({ name, url, dashboardUrl, updateUrl });
}
// The default server's dashboard when it has none of its own.
httpsUrl('VITE_DASHBOARD_URL', { optional: true });
const defaultUrl = httpsUrl('VITE_DEFAULT_BASE_URL');

if (expected.length === 2 && expected[0].url === expected[1].url) {
  errors.push(
    'The Production and Development servers must have different base URLs'
  );
}

if (!errors.length) {
  const actual = serversFromEnv(env);
  for (const server of expected) {
    const found = actual.find(({ url }) => url === server.url);
    if (
      found?.name !== server.name ||
      found.updateUrl !== server.updateUrl ||
      found.dashboardUrl !== server.dashboardUrl
    ) {
      errors.push(`The ${server.name} server is not used as configured`);
    }
  }
  const used = getDefaultServer(actual);
  if (
    !expected.some(({ url }) => url === used.url) ||
    used.url !== defaultUrl
  ) {
    errors.push(
      `VITE_DEFAULT_BASE_URL (${env.VITE_DEFAULT_BASE_URL}) must be the base URL of the Production or Development server, written the same way`
    );
  }
}

if (errors.length) {
  console.error('Release builds need the servers of the installation:');
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}
console.log(
  `Release servers: ${expected.map(({ url }) => url).join(', ')} (default ${defaultUrl})`
);

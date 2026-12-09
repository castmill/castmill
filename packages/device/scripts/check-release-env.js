#!/usr/bin/env node
// Fails a release build of @castmill/device when the installation's servers
// are not configured. Castmill has no built-in servers: they are inlined from
// these variables (environment or packages/device/.env*), see "Servers" in the
// README.
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnv } from 'vite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const env = loadEnv('production', root, 'VITE_');

const errors = [];
const httpsUrl = (name, { optional = false } = {}) => {
  const value = env[name];
  if (!value) {
    if (!optional) errors.push(`${name} is required`);
    return undefined;
  }
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') throw new Error();
    return url.origin + url.pathname.replace(/\/+$/, '');
  } catch {
    errors.push(`${name} must be an https:// URL, got ${value}`);
    return undefined;
  }
};

const servers = [];
for (const prefix of ['VITE_PRODUCTION', 'VITE_DEV']) {
  if (prefix === 'VITE_DEV' && !env.VITE_DEV_BASE_URL) continue;
  servers.push(httpsUrl(`${prefix}_BASE_URL`));
  // Optional: a server whose networks have their own dashboards has no single
  // dashboard; the player then shows only the pincode.
  httpsUrl(`${prefix}_DASHBOARD_URL`, { optional: true });
  httpsUrl(`${prefix}_UPDATE_URL`);
}

const defaultUrl = httpsUrl('VITE_DEFAULT_BASE_URL');
if (defaultUrl && !servers.includes(defaultUrl)) {
  errors.push(
    `VITE_DEFAULT_BASE_URL (${defaultUrl}) must be the Production or Development server`
  );
}

if (errors.length) {
  console.error('Release builds need the servers of the installation:');
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}
console.log(`Release servers: ${servers.join(', ')} (default ${defaultUrl})`);

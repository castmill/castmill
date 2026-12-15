import { resolve } from 'path';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import { loadEnv } from 'vite';
import solid from 'vite-plugin-solid';
import { execSync } from 'node:child_process';

// The short git commit shown after the player version. Builds without a git
// checkout can pass it in CASTMILL_GIT_COMMIT.
const gitCommit = (): string => {
  const commit = process.env.CASTMILL_GIT_COMMIT || process.env.GITHUB_SHA;
  if (commit) return commit.slice(0, 8);
  try {
    return execSync('git rev-parse --short=8 HEAD', {
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString()
      .trim();
  } catch {
    return '';
  }
};

// The update hosts of the build's servers, read like `@castmill/device`
// reads them (its .env files, overridden by the environment). The main
// process only installs updates from these hosts.
const updateUrls = (mode: string): string[] => {
  const env = loadEnv(mode, resolve(__dirname, '../../device'), 'VITE_');
  return [env.VITE_PRODUCTION_UPDATE_URL, env.VITE_DEV_UPDATE_URL]
    .map((url) => url?.trim().replace(/\/+$/, '') ?? '')
    .map((url) =>
      /^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`
    )
    .filter((url) => /^https:\/\/[^/?#\s]+/i.test(url));
};

export default defineConfig(({ mode }) => ({
  main: {
    define: { __CASTMILL_UPDATE_URLS__: JSON.stringify(updateUrls(mode)) },
    plugins: [externalizeDepsPlugin()],
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
  },
  renderer: {
    define: { __CASTMILL_GIT_COMMIT__: JSON.stringify(gitCommit()) },
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src'),
      },
    },
    plugins: [solid()],
  },
}));

import { resolve } from 'path';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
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

export default defineConfig({
  main: {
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
});

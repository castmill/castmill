/// <reference types="vitest" />
import { defineConfig } from 'vite';
import solidPlugin from 'vite-plugin-solid';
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

export default defineConfig(({ mode }) => ({
  plugins: [
    /*
    Uncomment the following line to enable solid-devtools.
    For more info see https://github.com/thetarnav/solid-devtools/tree/main/packages/extension#readme
    */
    // devtools(),
    solidPlugin(),
  ],
  root: './src',
  define: { __CASTMILL_GIT_COMMIT__: JSON.stringify(gitCommit()) },
  build: {
    outDir: '../dist',
    minify: false,
    emptyOutDir: true,
  },
  test: {
    environment: 'jsdom',
    // Load Solid and its testing library once, in their browser builds.
    server: { deps: { inline: [/solid-js/, /@solidjs\/testing-library/] } },
    include: ['**/*.test.{ts,tsx}'],
    coverage: {
      include: ['ts/**/*.{ts,tsx}', 'plugins/**/*.ts'],
      exclude: ['**/*.test.{ts,tsx}', '**/index.ts', 'ts/index.tsx'],
      reporter: ['text', 'json-summary'],
      thresholds: { statements: 90, lines: 90, functions: 90, branches: 90 },
    },
  },
  resolve: {
    // Tests load Solid's development build; app builds use browser exports.
    conditions: mode === 'test' ? ['development', 'browser'] : ['browser'],
  },
}));

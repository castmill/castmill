/// <reference types="vitest" />
/// <reference types="vite/client" />

import { defineConfig } from 'vite';
import solidPlugin from 'vite-plugin-solid';
import legacy from '@vitejs/plugin-legacy';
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

// `vite build --mode release` makes the production build: minified with
// ES5-only output for Chrome 38 and without the `development` export
// condition (which bundles Solid's dev runtime). Other builds stay unminified
// so stack traces from displays remain readable.
const RELEASE_MODE = 'release';
const releaseTerserOptions = {
  ecma: 5,
  safari10: true,
  format: { comments: false },
} as const;

export default defineConfig(({ mode }) => {
  const release = mode === RELEASE_MODE;
  return {
    plugins: [
      legacy({
        targets: {
          chrome: '38',
        },
        renderModernChunks: false,
        polyfills: [
          'es/map',
          'es/set',
          'es/promise',
          'web.queue-microtask',
          'es.promise.finally',
          'es.typed-array.slice',
          'es.array.at',
          'es.array.concat',
          'es.array.copy-within',
          'es.array.every',
          'es.array.fill',
          'es.array.filter',
          'es.array.find-index',
          'es.array.find-last-index',
          'es.array.find-last',
          'es.array.find',
          'es.array.flat-map',
          'es.array.flat',
          'es.array.for-each',
          'es.array.from',
          'es.array.includes',
          'es.array.index-of',
          'es.array.is-array',
          'es.array.iterator',
          'es.array.join',
          'es.array.last-index-of',
          'es.array.map',
          'es.array.of',
          'es.array.push',
          'es.array.reduce-right',
          'es.array.reduce',
          'es.array.reverse',
          'es.array.slice',
          'es.array.some',
          'es.array.sort',
          'es.array.species',
          'es.array.splice',
          'es.array.to-reversed',
          'es.array.to-sorted',
          'es.array.to-spliced',
          'es.array.unscopables.flat',
          'es.array.unscopables.flat-map',
          'es.array.unshift',
          'es.array.with',
          'es.object.assign',
          'es.object.create',
          'es.object.define-getter',
          'es.object.define-properties',
          'es.object.define-property',
          'es.object.define-setter',
          'es.object.entries',
          'es.object.freeze',
          'es.object.from-entries',
          'es.object.get-own-property-descriptor',
          'es.object.get-own-property-descriptors',
          'es.object.get-own-property-names',
          'es.object.get-own-property-symbols',
          'es.object.get-prototype-of',
          'es.object.group-by',
          'es.object.has-own',
          'es.object.is-extensible',
          'es.object.is-frozen',
          'es.object.is-sealed',
          'es.object.is',
          'es.object.keys',
          'es.object.lookup-getter',
          'es.object.lookup-setter',
          'es.object.prevent-extensions',
          'es.object.proto',
          'es.object.seal',
          'es.object.set-prototype-of',
          'es.object.to-string',
          'es.object.values',
          'es.string.anchor',
          'es.string.at-alternative',
          'es.string.big',
          'es.string.blink',
          'es.string.bold',
          'es.string.code-point-at',
          'es.string.ends-with',
          'es.string.fixed',
          'es.string.fontcolor',
          'es.string.fontsize',
          'es.string.from-code-point',
          'es.string.includes',
          'es.string.is-well-formed',
          'es.string.italics',
          'es.string.iterator',
          'es.string.link',
          'es.string.match-all',
          'es.string.match',
          'es.string.pad-end',
          'es.string.pad-start',
          'es.string.raw',
          'es.string.repeat',
          'es.string.replace-all',
          'es.string.replace',
          'es.string.search',
          'es.string.small',
          'es.string.split',
          'es.string.starts-with',
          'es.string.strike',
          'es.string.sub',
          'es.string.substr',
          'es.string.sup',
          'es.string.to-well-formed',
          'es.string.trim-end',
          'es.string.trim-left',
          'es.string.trim-right',
          'es.string.trim-start',
          'es.string.trim',
        ],
      }),
      /*
    Uncomment the following line to enable solid-devtools.
    For more info see https://github.com/thetarnav/solid-devtools/tree/main/packages/extension#readme
    */
      // devtools(),
      solidPlugin(),
    ],
    define: { __CASTMILL_GIT_COMMIT__: JSON.stringify(gitCommit()) },
    base: '',
    publicDir: 'public',
    server: {
      port: 3001,
    },
    test: {
      environment: 'jsdom',
      globals: true,
      setupFiles: ['src/test-setup.ts'],
      // if you have few tests, try commenting this
      // out to improve performance:
      isolate: true,
      include: [
        'src/**/*.test.{ts,tsx}',
        '../legacy-adapter-player/src/components/webos-layout-playback.test.tsx',
      ],
      coverage: {
        include: [
          'src/shared/**/*.ts',
          'src/native/orientation.ts',
          'src/boot/**/*.ts',
          'src/classes/boot-logo.ts',
          'src/classes/display-maintenance.ts',
          'src/classes/file-storage.ts',
          'src/classes/webos-machine.ts',
          'src/components/player-frame.tsx',
          'src/polyfills/fetch.ts',
        ],
        reporter: ['text', 'json-summary'],
        thresholds: { statements: 90, lines: 90, functions: 90, branches: 90 },
      },
    },
    build: {
      minify: release ? 'terser' : false,
      terserOptions: releaseTerserOptions,
      // External maps: inline ones made the app chunk ~12 MB, which old
      // displays must read and parse before the first frame. DevTools
      // (ares-inspect) still loads the .map files shipped next to the chunks.
      // Release IPKs leave them out: they were most of the package size.
      sourcemap: !release,
      rollupOptions: {
        input: {
          main: 'index.html',
        },
        output: {
          manualChunks: undefined,
        },
      },
    },
    optimizeDeps: {
      exclude: [
        'lib/scap_1.7/cordova/2.7.0/cordova.webos.js',
        'lib/custom.js',
        'lib/scap-loader.js',
      ],
    },
    resolve: {
      conditions: release ? ['browser'] : ['development', 'browser'],
    },
  };
});

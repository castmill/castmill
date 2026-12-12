import { resolve } from 'path';

import { defineConfig } from 'vite';
import cssInjectedByJsPlugin from 'vite-plugin-css-injected-by-js';
import solidPlugin from 'vite-plugin-solid';

export default defineConfig({
  plugins: [
    solidPlugin(),
    // Only the main entry carries the component styles.
    cssInjectedByJsPlugin({
      jsAssetsFilterFunction: (chunk) => chunk.name === 'index',
    }),
  ],
  test: {
    environment: 'jsdom',
    setupFiles: ['./test-setup.ts'],
  },
  esbuild: {
    jsx: 'automatic',
    jsxImportSource: 'solid-js',
  },
  css: {
    preprocessorOptions: {
      scss: {
        api: 'modern-compiler', // Use modern Sass API
        silenceDeprecations: ['legacy-js-api'],
      },
    },
  },
  build: {
    lib: {
      entry: {
        index: resolve(__dirname, 'src/index.ts'),
        // Test helpers for dependants (no test-runner imports).
        testing: resolve(__dirname, 'src/testing/index.ts'),
      },
      name: 'castmill-common-ui',
      formats: ['es'],
      fileName: (_format, entryName) => `${entryName}.js`,
    },
    rollupOptions: {
      // make sure to externalize deps that shouldn't be bundled
      // into your library
      // Drag and drop resolves to the app's copy (one drag monitor per page).
      external: ['solid-js', /^@atlaskit\//],
      output: {
        // Provide global variables to use in the UMD build
        // for externalized deps
        /*
        globals: {
          vue: 'Vue',
        },
        */
      },
    },
  },
});

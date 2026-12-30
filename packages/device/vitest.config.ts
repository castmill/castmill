import { defineConfig } from 'vitest/config';
import solidPlugin from 'vite-plugin-solid';

// Set before Vitest creates workers so Date exercises both DST transitions.
process.env.TZ = 'Europe/Stockholm';

export default defineConfig({
  plugins: [solidPlugin()],
  server: {
    port: 3000,
  },
  build: {
    target: 'esnext',
  },
  test: {
    environment: 'jsdom',
    globals: true,
    testTransformMode: { web: ['/.[jt]sx?$/'] },
  },
});

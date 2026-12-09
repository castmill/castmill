/// <reference types="vite/client" />

declare const __APP_VERSION__: string;
/** Short git commit, defined by the app that bundles the device package. */
declare const __CASTMILL_GIT_COMMIT__: string | undefined;

interface ImportMetaEnv {
  /** Default Castmill server; added to the server list when not listed. */
  readonly VITE_DEFAULT_BASE_URL?: string;
  /** Legacy fallbacks for VITE_DEFAULT_BASE_URL. */
  readonly VITE_DEV_BASE_URL?: string;
  readonly VITE_PRODUCTION_BASE_URL?: string;
}

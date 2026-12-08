/// <reference types="vite/client" />

declare const __APP_VERSION__: string;

/** See `serversFromEnv` in src/classes/servers.ts and the README. */
interface ImportMetaEnv {
  /** Default Castmill server; added to the server list when not listed. */
  readonly VITE_DEFAULT_BASE_URL?: string;
  readonly VITE_PRODUCTION_BASE_URL?: string;
  readonly VITE_PRODUCTION_DASHBOARD_URL?: string;
  readonly VITE_PRODUCTION_UPDATE_URL?: string;
  readonly VITE_DEV_BASE_URL?: string;
  readonly VITE_DEV_DASHBOARD_URL?: string;
  readonly VITE_DEV_UPDATE_URL?: string;
  /** Dashboard of the default server when it has none configured. */
  readonly VITE_DASHBOARD_URL?: string;
}

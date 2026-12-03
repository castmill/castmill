/// <reference types="vite/client" />

declare const __APP_VERSION__: string;

interface ImportMetaEnv {
  /** Default Castmill server; added to the server list when not listed. */
  readonly VITE_DEFAULT_BASE_URL?: string;
}

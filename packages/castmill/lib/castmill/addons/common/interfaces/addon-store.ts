import { Socket } from 'phoenix';
import { Env } from './env';

// i18n function types
export type TranslateFn = (key: string, params?: Record<string, any>) => string;
export type TranslatePluralFn = (
  key: string,
  count: number,
  params?: Record<string, any>
) => string;
export type FormatDateFn = (date: Date, format?: string) => string;
export type FormatNumberFn = (
  value: number,
  options?: Intl.NumberFormatOptions
) => string;
export type FormatCurrencyFn = (
  value: number,
  currency?: string,
  options?: Intl.NumberFormatOptions
) => string;

// Permission types
export type Role = 'admin' | 'manager' | 'regular' | 'guest';
export type ResourceType =
  | 'playlists'
  | 'medias'
  | 'channels'
  | 'devices'
  | 'teams'
  | 'widgets';
export type Action =
  | 'list'
  | 'show'
  | 'create'
  | 'update'
  | 'delete'
  | 'remote_access'
  | 'recover';

// Keyboard shortcut types
export type ShortcutCategory = 'global' | 'navigation' | 'actions';

export interface KeyboardShortcut {
  key: string;
  /** Prefix key of a two-key sequence, e.g. 'G' for "G then C". */
  sequence?: string;
  ctrl?: boolean;
  shift?: boolean;
  alt?: boolean;
  meta?: boolean;
  description: string | (() => string);
  category: ShortcutCategory;
  action: () => void;
  condition?: () => boolean;
}

/**
 * URL search params types (matching @solidjs/router useSearchParams)
 */
export type SearchParams = Record<string, string | undefined>;

/**
 * Function to update URL search parameters.
 * Accepts string, number, boolean values (converted to strings) or undefined to remove a param.
 */
export type SetSearchParams = (
  params: Record<string, string | number | boolean | undefined>,
  options?: any
) => void;

export interface AddonStore {
  organizations: { selectedId: string };
  networkSettings?: { defaultLocale?: string };
  socket: Socket;
  env: Env;

  // Permissions for the current organization
  permissions?: {
    role: Role;
    matrix: Record<ResourceType, Action[]>;
  };

  // i18n functions passed from Dashboard
  i18n?: {
    t: TranslateFn;
    tp: TranslatePluralFn;
    formatDate: FormatDateFn;
    formatNumber: FormatNumberFn;
    formatCurrency: FormatCurrencyFn;
    locale: () => string;
    setLocale: (locale: string) => void;
  };

  // Active dashboard colour theme. Prefer the `--cm-*` CSS tokens for
  // styling; use this only when JS needs to know the theme (e.g. canvas).
  theme?: 'light' | 'dark';

  // Keyboard shortcuts registry passed from Dashboard
  keyboardShortcuts?: {
    registerShortcut: (id: string, shortcut: KeyboardShortcut) => void;
    unregisterShortcut: (id: string) => void;
    registerShortcutAction: (
      id: string,
      action: () => void,
      condition?: () => boolean
    ) => void;
    unregisterShortcutAction: (id: string) => void;
    getShortcuts: () => Map<string, KeyboardShortcut>;
    formatShortcut: (
      shortcut: KeyboardShortcut,
      options?: { thenLabel?: string }
    ) => string;
    isMac: () => boolean;
    isMobile: () => boolean;
  };

  // Router utilities passed from Dashboard
  router?: {
    navigate: (path: string, options?: any) => void;
    location: () => { pathname: string; search: string; hash: string };
  };

  // Onboarding utilities passed from Dashboard
  onboarding?: {
    /** Complete an onboarding step - automatically advances to next step */
    completeStep: (
      step:
        | 'upload_media'
        | 'create_playlist'
        | 'create_channel'
        | 'register_device'
        | 'assign_channel'
    ) => Promise<void>;
  };
}

// Route params from useParams() - includes dynamic route segments like :id and wildcards
export type RouteParams = Record<string, string | undefined>;

/**
 * Props passed to addon components from the Dashboard
 *
 * Addons receive these props when loaded dynamically:
 * - params: URL search/query parameters (e.g., ?team_id=5) - tuple from useSearchParams()
 * - routeParams: Route parameters from the URL path (e.g., :id, wildcards)
 */
export interface AddonComponentProps {
  store: AddonStore;
  selectedOrgId: string;
  /** URL search/query parameters for shareable filtered views - tuple from useSearchParams() */
  params: [SearchParams, SetSearchParams];
  /** Route params from URL path (e.g., wildcard segments) */
  routeParams?: RouteParams;
}

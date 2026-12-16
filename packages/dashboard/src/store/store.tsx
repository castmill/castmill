/**
 * Global store for the application
 *
 */
import { Socket } from 'phoenix';
import { createStore } from 'solid-js/store';

import { AddOn } from '../interfaces/addon.interface';
import type { AddonRole } from '../utils/addon-access';
import { Organization } from '../interfaces/organization';
import { baseUrl, origin, domain } from '../env';
import type {
  Role,
  ResourceType,
  Action,
} from '../services/permissions.service';
import type {
  FormatShortcutOptions,
  KeyboardShortcut,
} from '../hooks/useKeyboardShortcuts';
import type {
  OnboardingProgress,
  OnboardingStep,
} from '../interfaces/onboarding-progress.interface';
import type {
  NetworkRole,
  NetworkSettings,
  SocialLinks,
} from '../services/network.service';
import type { SupportAccessInfo } from '../services/support-access.service';

interface OrganizationLogoState {
  mediaId: number | null;
  url: string | null | undefined;
  loading?: boolean;
  error?: boolean;
}

interface CastmillStore {
  loadedAddons: boolean;
  loadingAddons: boolean;
  addons: AddOn[];

  organizations: {
    loaded: boolean;
    loading: boolean;
    data: Organization[];
    selectedId: string | null;
    selectedName: string;
    logos: Record<string, OrganizationLogoState>;
  };

  // Permissions for the current organization
  permissions: {
    loaded: boolean;
    loading: boolean;
    role?: Role;
    matrix?: Record<ResourceType, Action[]>;
    /** Roles that addons add, which members can be given. */
    addonRoles?: AddonRole[];
    /** Set while the user has time-limited support access to the org. */
    supportAccess?: SupportAccessInfo | null;
  };

  // Network staff state. `isAdmin` is derived from `role`.
  network: {
    loaded: boolean;
    loading: boolean;
    isAdmin: boolean;
    networkId: string | null;
    access?: string;
    role?: NetworkRole;
  };

  // Network settings (loaded for all users, used for footer/topbar branding)
  networkSettings: {
    loaded: boolean;
    loading: boolean;
    logo: string;
    logoLight: string;
    copyright: string;
    email: string;
    defaultLocale: string;
    socialLinks: SocialLinks;
    /** The network's privacy policy and terms of service pages ('' if none). */
    privacyPolicyUrl: string;
    termsUrl: string;
    data?: NetworkSettings;
  };

  socket?: Socket;

  env: {
    baseUrl: string;
    origin: string;
    domain: string;
  };

  // Auth-aware fetch wrapper — automatically adds Bearer token.
  // Addon components should use `props.store.authFetch` instead of raw `fetch`.
  authFetch: (
    input: RequestInfo | URL,
    init?: RequestInit
  ) => Promise<Response>;

  // i18n functions (set by wrapLazyComponent)
  i18n?: {
    t: (key: string, params?: Record<string, any>) => string;
    tp: (key: string, count: number, params?: Record<string, any>) => string;
    formatDate: (date: Date, format?: string) => string;
    formatNumber: (value: number, options?: Intl.NumberFormatOptions) => string;
    formatCurrency: (
      value: number,
      currency?: string,
      options?: Intl.NumberFormatOptions
    ) => string;
    locale: () => string;
    setLocale: (locale: any) => void; // Using any to match i18n context signature
  };

  // Active colour theme (set by ThemeProvider). Styles should use the
  // `--cm-*` CSS tokens; this is for code that needs the theme in JS.
  theme: 'light' | 'dark';

  // Keyboard shortcuts registry (set by index.tsx)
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
      options?: FormatShortcutOptions
    ) => string;
    isMac: () => boolean;
    isMobile: () => boolean;
  };

  // Router utilities (set by wrapLazyComponent)
  router?: {
    navigate: (path: string, options?: any) => void;
  };

  // Onboarding tour state
  onboarding: {
    showTour: boolean;
    progress: OnboardingProgress | null;
    /** Complete an onboarding step - automatically advances to next step */
    completeStep?: (step: OnboardingStep) => Promise<void>;
    /** Flag to highlight the guide button with animation */
    highlightGuideButton?: boolean;
    /** Last viewed step index — persists across tour open/close */
    lastStepIndex?: number;
  };
}

const [store, setStore] = createStore<CastmillStore>({
  loadedAddons: false,
  loadingAddons: false,
  addons: [],

  organizations: {
    loaded: false,
    loading: false,
    data: [],
    selectedId: null,
    selectedName: '',
    logos: {},
  },

  permissions: {
    loaded: false,
    loading: false,
  },

  network: {
    loaded: false,
    loading: false,
    isAdmin: false,
    networkId: null,
  },

  networkSettings: {
    loaded: false,
    loading: false,
    logo: '',
    logoLight: '',
    copyright: '© 2011-2025 Castmill™',
    email: 'support@castmill.com',
    defaultLocale: 'en',
    socialLinks: {},
    privacyPolicyUrl: '',
    termsUrl: '',
  },

  theme: 'dark',

  env: {
    baseUrl,
    origin,
    domain,
  },

  // Default to plain fetch; replaced with authFetch after auth.ts loads
  authFetch: (input: RequestInfo | URL, init?: RequestInit) =>
    fetch(input, init ?? {}),

  onboarding: {
    showTour: false,
    progress: null,
  },
});

export { store, setStore };

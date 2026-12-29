/**
 * I18n Context and Provider for the Dashboard
 *
 * Provides translation functions and locale management throughout the app.
 * Includes support for:
 * - Text translation with parameter interpolation
 * - Pluralization
 * - Date/time formatting
 * - Number formatting
 * - Currency formatting
 * - Persisting the chosen language to the user's server-side preferences, so
 *   it follows the user across devices and emails can use it
 */

import {
  createContext,
  useContext,
  createSignal,
  createEffect,
  on,
  JSX,
  Accessor,
} from 'solid-js';
import {
  Locale,
  DEFAULT_LOCALE,
  LOCALE_STORAGE_KEY,
  SUPPORTED_LOCALES,
  LOCALE_DATE_FNS_MAP,
} from './types';
import { format as formatDate, parseISO } from 'date-fns';
import { createPreferenceSession } from '../services/preference-session';

// Import all translation files
import en from './locales/en.json';

// Translation type based on English translations
export type Translations = typeof en;

// Translation key paths (for type-safety)
export type TranslationKey = string;

// Plural forms
export type PluralForm = 'zero' | 'one' | 'two' | 'few' | 'many' | 'other';

interface I18nContextValue {
  locale: Accessor<Locale>;
  setLocale: (locale: Locale) => void;
  t: (key: TranslationKey, params?: Record<string, string | number>) => string;
  tp: (
    key: TranslationKey,
    count: number,
    params?: Record<string, string | number>
  ) => string;
  formatDate: (date: Date | string, formatStr?: string) => string;
  formatNumber: (value: number, options?: Intl.NumberFormatOptions) => string;
  formatCurrency: (
    value: number,
    currency?: string,
    options?: Intl.NumberFormatOptions
  ) => string;
  translations: Accessor<Translations>;
  /**
   * Extend translations with addon-specific translations.
   * Merges the provided translations into the current translations object.
   */
  extendTranslations: (addonTranslations: Record<string, any>) => void;
}

const I18nContext = createContext<I18nContextValue>();

/** Loads and saves the language in the signed-in user's preferences. */
export interface LocalePreferencesApi {
  load: (userId: string) => Promise<{ locale?: string } | undefined>;
  save: (userId: string, locale: Locale) => Promise<unknown>;
}

export const isLocale = (value: unknown): value is Locale =>
  SUPPORTED_LOCALES.some((l) => l.code === value);

/**
 * Load translations for a given locale
 */
async function loadTranslations(locale: Locale): Promise<Translations> {
  try {
    // Dynamic import based on locale
    const translations = await import(`./locales/${locale}.json`);
    return translations.default || translations;
  } catch (error) {
    console.warn(
      `Failed to load translations for locale: ${locale}, falling back to English`
    );
    return en;
  }
}

/**
 * Get the initial locale from localStorage or browser settings
 */
function getInitialLocale(): Locale {
  // Check localStorage first
  const stored = localStorage.getItem(LOCALE_STORAGE_KEY);
  if (isLocale(stored)) {
    return stored;
  }

  // Try to detect from browser
  if (typeof navigator !== 'undefined') {
    const preferredLanguages =
      (navigator.languages && navigator.languages.length > 0
        ? navigator.languages
        : [navigator.language]) ?? [];

    const browserLang = preferredLanguages
      .map((lang) =>
        typeof lang === 'string' ? lang.split('-')[0] : undefined
      )
      .find((lang): lang is string => Boolean(lang));

    if (browserLang && SUPPORTED_LOCALES.some((l) => l.code === browserLang)) {
      return browserLang as Locale;
    }
  }

  return DEFAULT_LOCALE;
}

/**
 * Get a nested value from an object using a dot-notation path
 */
function getNestedValue(obj: any, path: string): string | undefined {
  return path.split('.').reduce((current, key) => current?.[key], obj);
}

/**
 * Determine plural form based on count and locale
 * Uses Intl.PluralRules for locale-specific plural rules
 */
function getPluralForm(count: number, locale: Locale): PluralForm {
  const rules = new Intl.PluralRules(locale);
  return rules.select(count) as PluralForm;
}

/**
 * I18n Provider Component
 */
export function I18nProvider(props: {
  children: JSX.Element;
  /** Id of the signed-in user, used to sync with server preferences. */
  userId?: Accessor<string | undefined>;
  preferences?: LocalePreferencesApi;
}) {
  const initialLocale = getInitialLocale();
  const [requestedLocale, setRequestedLocale] =
    createSignal<Locale>(initialLocale);
  const [locale, setLocaleSignal] = createSignal<Locale>(initialLocale);
  const [translations, setTranslations] = createSignal<Translations>(en);
  // Accumulated addon translations — kept separately so they can be re-merged
  // when the base locale changes (setTranslations replaces everything).
  // This is a single merged object; repeated extendTranslations calls for the
  // same addon keys simply overwrite previous values.
  let addonTranslationsCache: Record<string, any> = {};
  let loadId = 0;

  // Load translations when locale changes
  createEffect(() => {
    const targetLocale = requestedLocale();
    const currentLoadId = ++loadId;

    void loadTranslations(targetLocale).then((loadedTranslations) => {
      // Ignore stale loads
      if (currentLoadId !== loadId) {
        return;
      }

      // Re-apply cached addon translations on top of the fresh base so there
      // is no gap where addon keys are missing between the base replacement
      // and the async addon translation re-fetch.
      const merged = deepMerge(loadedTranslations, addonTranslationsCache);

      setTranslations(merged as Translations);
      setLocaleSignal(targetLocale);

      // Set HTML lang attribute
      document.documentElement.lang = targetLocale;

      // Set RTL direction for right-to-left locales (Arabic, Hebrew)
      const localeInfo = SUPPORTED_LOCALES.find((l) => l.code === targetLocale);
      if (localeInfo?.rtl) {
        document.documentElement.dir = 'rtl';
      } else {
        document.documentElement.dir = 'ltr';
      }
    });
  });

  let localeChangeRevision = 0;
  const preferenceSession = createPreferenceSession(() => props.userId?.());

  const savePreference = (newLocale: Locale) => {
    const preferences = props.preferences;
    if (!preferences) {
      return;
    }
    preferenceSession.enqueueSave(
      (userId) => preferences.save(userId, newLocale),
      (error) => {
        console.warn('Failed to save language preference', error);
      }
    );
  };

  const applyLocale = (newLocale: Locale) => {
    if (newLocale === requestedLocale()) {
      return;
    }
    localStorage.setItem(LOCALE_STORAGE_KEY, newLocale);
    setRequestedLocale(newLocale);
  };

  /**
   * Set locale and persist it to localStorage and the user's preferences
   */
  const setLocale = (newLocale: Locale) => {
    // Every explicit choice is recorded, even the language already shown,
    // so a preference that is still loading does not replace it.
    localeChangeRevision += 1;
    applyLocale(newLocale);
    savePreference(newLocale);
  };

  // When a user signs in, adopt the language stored in their preferences.
  // Users without one get the language they are using saved.
  createEffect(
    on(preferenceSession.session, (session) => {
      if (!session.userId || !props.preferences) {
        return;
      }
      const preferencesApi = props.preferences;
      const revision = localeChangeRevision;
      // Queued behind the user's in-flight saves so it reads their result.
      preferenceSession.enqueueLoad(
        (userId) =>
          preferencesApi.load(userId).then((preferences) => {
            if (
              !preferenceSession.isCurrent(session) ||
              localeChangeRevision !== revision
            ) {
              return;
            }
            if (isLocale(preferences?.locale)) {
              applyLocale(preferences.locale);
            } else {
              savePreference(requestedLocale());
            }
          }),
        (error) => {
          console.warn('Failed to load language preference', error);
        }
      );
    })
  );

  /**
   * Translation function with parameter interpolation
   */
  const t = (
    key: TranslationKey,
    params?: Record<string, string | number>
  ): string => {
    const translation = getNestedValue(translations(), key);

    if (!translation) {
      console.warn(`Translation missing for key: ${key}`);
      return key;
    }

    // If no params, return translation as-is
    if (!params) {
      return translation;
    }

    // Replace parameters in the translation
    return Object.entries(params).reduce(
      (result, [key, value]) => result.replace(`{{${key}}}`, String(value)),
      translation
    );
  };

  /**
   * Translation function with pluralization support
   *
   * Usage: tp('items.count', 5) => "5 items"
   *
   * Translation file should have:
   * {
   *   "items": {
   *     "count": {
   *       "one": "{{count}} item",
   *       "other": "{{count}} items"
   *     }
   *   }
   * }
   */
  const tp = (
    key: TranslationKey,
    count: number,
    params?: Record<string, string | number>
  ): string => {
    const pluralForms = getNestedValue(translations(), key);

    if (!pluralForms || typeof pluralForms !== 'object') {
      console.warn(`Plural translation missing for key: ${key}`);
      return key;
    }

    // Get the appropriate plural form for this locale
    const pluralForm = getPluralForm(count, locale());

    // Try to get translation for this plural form, fallback to 'other'
    let translation =
      (pluralForms as any)[pluralForm] || (pluralForms as any)['other'];

    if (!translation) {
      console.warn(`Plural form '${pluralForm}' missing for key: ${key}`);
      return key;
    }

    // Merge count with any additional params
    const allParams = { count, ...params };

    // Replace parameters
    return Object.entries(allParams).reduce(
      (result, [key, value]) => result.replace(`{{${key}}}`, String(value)),
      translation
    );
  };

  /**
   * Format a date according to the current locale
   *
   * @param date - Date object or ISO string
   * @param formatStr - Format string (e.g., 'PPP' for long date, 'Pp' for date + time)
   *                    Defaults to 'PPP' (e.g., "April 29, 1453" in English)
   */
  const formatDateFn = (
    date: Date | string,
    formatStr: string = 'PPP'
  ): string => {
    try {
      const dateObj = typeof date === 'string' ? parseISO(date) : date;
      const dateFnsLocale = LOCALE_DATE_FNS_MAP[locale()];
      return formatDate(dateObj, formatStr, { locale: dateFnsLocale });
    } catch (error) {
      console.error('Error formatting date:', error);
      return String(date);
    }
  };

  /**
   * Format a number according to the current locale
   *
   * @param value - Number to format
   * @param options - Intl.NumberFormatOptions (e.g., { minimumFractionDigits: 2 })
   */
  const formatNumber = (
    value: number,
    options?: Intl.NumberFormatOptions
  ): string => {
    try {
      return new Intl.NumberFormat(locale(), options).format(value);
    } catch (error) {
      console.error('Error formatting number:', error);
      return String(value);
    }
  };

  /**
   * Format a currency value according to the current locale
   *
   * @param value - Number to format
   * @param currency - Currency code (e.g., 'USD', 'EUR'). Defaults to 'USD'
   * @param options - Additional Intl.NumberFormatOptions
   */
  const formatCurrency = (
    value: number,
    currency: string = 'USD',
    options?: Intl.NumberFormatOptions
  ): string => {
    try {
      return new Intl.NumberFormat(locale(), {
        style: 'currency',
        currency,
        ...options,
      }).format(value);
    } catch (error) {
      console.error('Error formatting currency:', error);
      return `${currency} ${value}`;
    }
  };

  /**
   * Deep merge two objects, with source taking precedence
   */
  const deepMerge = (
    target: Record<string, any>,
    source: Record<string, any>
  ): Record<string, any> => {
    const result = { ...target };
    for (const key of Object.keys(source)) {
      if (
        source[key] &&
        typeof source[key] === 'object' &&
        !Array.isArray(source[key]) &&
        target[key] &&
        typeof target[key] === 'object' &&
        !Array.isArray(target[key])
      ) {
        result[key] = deepMerge(target[key], source[key]);
      } else {
        result[key] = source[key];
      }
    }
    return result;
  };

  /**
   * Extend translations with addon-specific translations.
   * Merges the provided translations into the current translations object
   * and caches them so they survive base-locale replacement.
   */
  const extendTranslations = (addonTranslations: Record<string, any>) => {
    addonTranslationsCache = deepMerge(
      addonTranslationsCache,
      addonTranslations
    );
    setTranslations(
      (current) => deepMerge(current, addonTranslations) as Translations
    );
  };

  const value: I18nContextValue = {
    locale,
    setLocale,
    t,
    tp,
    formatDate: formatDateFn,
    formatNumber,
    formatCurrency,
    translations,
    extendTranslations,
  };

  return (
    <I18nContext.Provider value={value}>{props.children}</I18nContext.Provider>
  );
}

/**
 * Hook to access i18n context
 */
export function useI18n() {
  const context = useContext(I18nContext);
  if (!context) {
    throw new Error('useI18n must be used within an I18nProvider');
  }
  return context;
}

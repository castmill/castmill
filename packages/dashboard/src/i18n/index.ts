/**
 * I18n module exports
 */

export { I18nProvider, useI18n, isLocale } from './i18n-context';
export type {
  Translations,
  TranslationKey,
  PluralForm,
  LocalePreferencesApi,
} from './i18n-context';
export {
  SUPPORTED_LOCALES,
  DEFAULT_LOCALE,
  LOCALE_STORAGE_KEY,
  LOCALE_DATE_FNS_MAP,
} from './types';
export type { Locale, LocaleInfo } from './types';

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createSignal } from 'solid-js';
import { render, screen, cleanup, waitFor } from '@solidjs/testing-library';
import {
  I18nProvider,
  LocalePreferencesApi,
  isLocale,
  useI18n,
} from './i18n-context';
import {
  LOCALE_DATE_FNS_MAP,
  LOCALE_STORAGE_KEY,
  SUPPORTED_LOCALES,
} from './types';

// Test component that uses i18n
function TestComponent() {
  const { t, locale, setLocale } = useI18n();

  return (
    <div>
      <div data-testid="current-locale">{locale()}</div>
      <div data-testid="translation">{t('common.save')}</div>
      <button data-testid="change-locale" onClick={() => setLocale('es')}>
        Change to Spanish
      </button>
      <button data-testid="change-locale-sv" onClick={() => setLocale('sv')}>
        Change to Swedish
      </button>
    </div>
  );
}

describe('I18n Context', () => {
  beforeEach(() => {
    // Clear localStorage before each test
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
  });

  it('renders with default locale (English)', () => {
    render(() => (
      <I18nProvider>
        <TestComponent />
      </I18nProvider>
    ));

    expect(screen.getByTestId('current-locale').textContent).toBe('en');
    expect(screen.getByTestId('translation').textContent).toBe('Save');
  });

  it('persists locale to localStorage', async () => {
    render(() => (
      <I18nProvider>
        <TestComponent />
      </I18nProvider>
    ));

    // Initially English
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBeNull();

    // Change to Spanish
    const button = screen.getByTestId('change-locale');
    button.click();

    // Wait for effects to run
    await new Promise((resolve) => setTimeout(resolve, 100));

    // Check localStorage was updated
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('es');
  });

  it('translates to correct language', async () => {
    render(() => (
      <I18nProvider>
        <TestComponent />
      </I18nProvider>
    ));

    // Change to Spanish
    const button = screen.getByTestId('change-locale');
    button.click();

    // Wait for locale to change
    await waitFor(() => {
      expect(screen.getByTestId('current-locale').textContent).toBe('es');
    });

    // Wait for Spanish translation to load
    await waitFor(
      () => {
        expect(screen.getByTestId('translation').textContent).toBe('Guardar');
      },
      { timeout: 1000 }
    );
  });

  it('loads Hebrew translations with a right-to-left layout', async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'he');

    render(() => (
      <I18nProvider>
        <TestComponent />
      </I18nProvider>
    ));

    await waitFor(
      () => {
        expect(screen.getByTestId('current-locale').textContent).toBe('he');
        expect(screen.getByTestId('translation').textContent).toMatch(
          /[\u0590-\u05FF]/
        );
      },
      { timeout: 1000 }
    );
    expect(document.documentElement.lang).toBe('he');
    expect(document.documentElement.dir).toBe('rtl');

    // Switching to a left-to-right locale restores the direction
    screen.getByTestId('change-locale').click();
    await waitFor(() => {
      expect(screen.getByTestId('current-locale').textContent).toBe('es');
    });
    expect(document.documentElement.dir).toBe('ltr');
  });

  it('registers Hebrew as a supported right-to-left locale', () => {
    expect(SUPPORTED_LOCALES).toContainEqual({
      code: 'he',
      name: 'Hebrew',
      nativeName: 'עברית',
      rtl: true,
    });
    expect(LOCALE_DATE_FNS_MAP.he.code).toBe('he');
  });

  it('handles missing translation keys gracefully', () => {
    function MissingKeyComponent() {
      const { t } = useI18n();
      return <div data-testid="missing">{t('nonexistent.key')}</div>;
    }

    render(() => (
      <I18nProvider>
        <MissingKeyComponent />
      </I18nProvider>
    ));

    // Should return the key itself when translation is missing
    expect(screen.getByTestId('missing').textContent).toBe('nonexistent.key');
  });

  it('supports nested translation keys', () => {
    function NestedComponent() {
      const { t } = useI18n();
      return <div data-testid="nested">{t('settings.title')}</div>;
    }

    render(() => (
      <I18nProvider>
        <NestedComponent />
      </I18nProvider>
    ));

    expect(screen.getByTestId('nested').textContent).toBe('Settings');
  });

  it('supports pluralization', () => {
    function PluralComponent() {
      const { tp } = useI18n();
      return (
        <div>
          <div data-testid="plural-one">{tp('plurals.items', 1)}</div>
          <div data-testid="plural-many">{tp('plurals.items', 5)}</div>
        </div>
      );
    }

    render(() => (
      <I18nProvider>
        <PluralComponent />
      </I18nProvider>
    ));

    expect(screen.getByTestId('plural-one').textContent).toBe('1 item');
    expect(screen.getByTestId('plural-many').textContent).toBe('5 items');
  });

  it('formats numbers correctly', () => {
    function NumberComponent() {
      const { formatNumber } = useI18n();
      return (
        <div data-testid="number">
          {formatNumber(1234.56, { minimumFractionDigits: 2 })}
        </div>
      );
    }

    render(() => (
      <I18nProvider>
        <NumberComponent />
      </I18nProvider>
    ));

    // English locale formats as 1,234.56
    expect(screen.getByTestId('number').textContent).toMatch(/1[,\s]234\.56/);
  });

  it('formats currency correctly', () => {
    function CurrencyComponent() {
      const { formatCurrency } = useI18n();
      return <div data-testid="currency">{formatCurrency(99.99, 'USD')}</div>;
    }

    render(() => (
      <I18nProvider>
        <CurrencyComponent />
      </I18nProvider>
    ));

    // Should include currency symbol and amount
    const text = screen.getByTestId('currency').textContent;
    expect(text).toContain('99.99');
    expect(text).toMatch(/\$|USD/);
  });

  it('formats dates correctly', () => {
    function DateComponent() {
      const { formatDate } = useI18n();
      return <div data-testid="date">{formatDate(new Date('2024-01-15'))}</div>;
    }

    render(() => (
      <I18nProvider>
        <DateComponent />
      </I18nProvider>
    ));

    // English locale formats as "January 15, 2024"
    const text = screen.getByTestId('date').textContent;
    expect(text).toContain('January');
    expect(text).toContain('15');
    expect(text).toContain('2024');
  });
});

describe('I18n locale preference', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
  });

  const renderWithPreferences = (
    preferences: LocalePreferencesApi,
    initialUserId?: string
  ) => {
    const [userId, setUserId] = createSignal<string | undefined>(initialUserId);
    render(() => (
      <I18nProvider userId={userId} preferences={preferences}>
        <TestComponent />
      </I18nProvider>
    ));
    return { setUserId };
  };

  const locale = () => screen.getByTestId('current-locale').textContent;

  it('saves the chosen language to the signed-in user', async () => {
    const preferences = {
      load: vi.fn().mockResolvedValue({ locale: 'en' }),
      save: vi.fn().mockResolvedValue({}),
    };
    renderWithPreferences(preferences, 'user-1');
    await waitFor(() =>
      expect(preferences.load).toHaveBeenCalledWith('user-1')
    );

    screen.getByTestId('change-locale').click();

    await waitFor(() =>
      expect(preferences.save).toHaveBeenCalledWith('user-1', 'es')
    );
    expect(preferences.save).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('es');
  });

  it('adopts the language stored in the preferences on sign-in', async () => {
    const preferences = {
      load: vi.fn().mockResolvedValue({ locale: 'sv' }),
      save: vi.fn().mockResolvedValue({}),
    };
    const { setUserId } = renderWithPreferences(preferences);
    expect(preferences.load).not.toHaveBeenCalled();

    setUserId('user-1');

    await waitFor(() => expect(locale()).toBe('sv'));
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('sv');
    // Adopting the stored language does not save it again.
    expect(preferences.save).not.toHaveBeenCalled();
  });

  it('saves the current language for users without one', async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'de');
    const preferences = {
      load: vi.fn().mockResolvedValue({ theme: 'dark' }),
      save: vi.fn().mockResolvedValue({}),
    };
    renderWithPreferences(preferences, 'user-1');

    await waitFor(() =>
      expect(preferences.save).toHaveBeenCalledWith('user-1', 'de')
    );
    expect(locale()).toBe('de');
  });

  it('ignores unknown stored languages and keeps a choice made while loading', async () => {
    let resolveLoad: (value: { locale?: string }) => void = () => {};
    const preferences = {
      load: vi.fn(
        () =>
          new Promise<{ locale?: string }>((resolve) => {
            resolveLoad = resolve;
          })
      ),
      save: vi.fn().mockResolvedValue({}),
    };
    renderWithPreferences(preferences, 'user-1');

    screen.getByTestId('change-locale').click();
    resolveLoad({ locale: 'ja' });

    await waitFor(() => expect(locale()).toBe('es'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(locale()).toBe('es');
    expect(preferences.save).toHaveBeenCalledTimes(1);
    expect(preferences.save).toHaveBeenCalledWith('user-1', 'es');

    expect(isLocale('ja')).toBe(true);
    expect(isLocale('pt')).toBe(false);
    expect(isLocale(undefined)).toBe(false);
  });

  it('keeps choosing the shown language while the preferences load', async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'es');
    let resolveLoad: (value: { locale?: string }) => void = () => {};
    const preferences = {
      load: vi.fn(
        () =>
          new Promise<{ locale?: string }>((resolve) => {
            resolveLoad = resolve;
          })
      ),
      save: vi.fn().mockResolvedValue({}),
    };
    renderWithPreferences(preferences, 'user-1');
    expect(locale()).toBe('es');

    screen.getByTestId('change-locale').click();
    resolveLoad({ locale: 'ja' });

    await waitFor(() =>
      expect(preferences.save).toHaveBeenCalledWith('user-1', 'es')
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(locale()).toBe('es');
  });

  const deferredSaves = () => {
    const pending: Array<{
      resolve: (value: unknown) => void;
      reject: (error: unknown) => void;
    }> = [];
    const save = vi.fn(
      () =>
        new Promise((resolve, reject) => {
          pending.push({ resolve, reject });
        })
    );
    return { save, pending };
  };

  const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

  it.each([
    ['resolves', (p: { resolve: (v: unknown) => void }) => p.resolve({})],
    [
      'rejects',
      (p: { reject: (e: unknown) => void }) => p.reject(new Error('offline')),
    ],
  ])(
    'saves consecutive choices in order when the first save %s',
    async (_label, settle) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { save, pending } = deferredSaves();
      const preferences = {
        load: vi.fn().mockResolvedValue({ locale: 'en' }),
        save,
      };
      renderWithPreferences(preferences, 'user-1');
      await waitFor(() =>
        expect(preferences.load).toHaveBeenCalledWith('user-1')
      );

      screen.getByTestId('change-locale').click();
      await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
      expect(save).toHaveBeenLastCalledWith('user-1', 'es');

      screen.getByTestId('change-locale-sv').click();
      await waitFor(() => expect(locale()).toBe('sv'));
      await flush();
      // The second save waits for the first one to settle.
      expect(save).toHaveBeenCalledTimes(1);

      settle(pending[0] as any);

      await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
      expect(save).toHaveBeenLastCalledWith('user-1', 'sv');
      pending[1].resolve({});
      await flush();
      expect(save).toHaveBeenCalledTimes(2);
      expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('sv');
      warn.mockRestore();
    }
  );

  it('drops queued saves after sign-out so they cannot overwrite the next sign-in', async () => {
    const { save, pending } = deferredSaves();
    const preferences = {
      load: vi.fn().mockResolvedValue({ locale: 'en' }),
      save,
    };
    const { setUserId } = renderWithPreferences(preferences, 'user-1');
    await waitFor(() =>
      expect(preferences.load).toHaveBeenCalledWith('user-1')
    );

    screen.getByTestId('change-locale').click();
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    // Queued behind the in-flight save.
    screen.getByTestId('change-locale-sv').click();

    setUserId(undefined);
    setUserId('user-1');
    pending[0].resolve({});
    await waitFor(() => expect(preferences.load).toHaveBeenCalledTimes(2));
    await flush();

    // The stale Swedish save never runs and the stored language is shown.
    expect(save).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(locale()).toBe('en'));
  });

  it('loads after a save still in flight when the same user signs in again', async () => {
    let stored = 'en';
    const pendingSaves: Array<() => void> = [];
    const preferences = {
      load: vi.fn(async () => ({ locale: stored })),
      save: vi.fn(
        (_userId: string, next: string) =>
          new Promise<void>((resolve) =>
            pendingSaves.push(() => {
              stored = next;
              resolve();
            })
          )
      ),
    };
    const { setUserId } = renderWithPreferences(preferences, 'user-1');
    await waitFor(() => expect(preferences.load).toHaveBeenCalledTimes(1));

    screen.getByTestId('change-locale').click();
    await waitFor(() => expect(preferences.save).toHaveBeenCalledTimes(1));

    setUserId(undefined);
    setUserId('user-1');
    await flush();
    // The new session's load waits for the in-flight save.
    expect(preferences.load).toHaveBeenCalledTimes(1);

    pendingSaves[0]();
    await waitFor(() => expect(preferences.load).toHaveBeenCalledTimes(2));
    await flush();
    expect(stored).toBe('es');
    expect(locale()).toBe('es');
  });

  it('ignores preferences loaded for a session that has ended', async () => {
    let resolveLoad: (value: { locale?: string }) => void = () => {};
    const preferences = {
      load: vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<{ locale?: string }>((resolve) => {
              resolveLoad = resolve;
            })
        )
        .mockResolvedValue({ locale: 'de' }),
      save: vi.fn().mockResolvedValue({}),
    };
    const { setUserId } = renderWithPreferences(preferences, 'user-1');
    setUserId(undefined);
    setUserId('user-1');
    await waitFor(() => expect(locale()).toBe('de'));

    resolveLoad({ locale: 'ja' });
    await flush();
    expect(locale()).toBe('de');
  });

  it('keeps working when the preferences cannot be loaded or saved', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const preferences = {
      load: vi.fn().mockRejectedValue(new Error('offline')),
      save: vi.fn().mockRejectedValue(new Error('offline')),
    };
    renderWithPreferences(preferences, 'user-1');
    await waitFor(() =>
      expect(warn).toHaveBeenCalledWith(
        'Failed to load language preference',
        expect.any(Error)
      )
    );

    screen.getByTestId('change-locale').click();

    await waitFor(() => expect(locale()).toBe('es'));
    await waitFor(() =>
      expect(warn).toHaveBeenCalledWith(
        'Failed to save language preference',
        expect.any(Error)
      )
    );
    warn.mockRestore();
  });

  it('does not save when nobody is signed in', async () => {
    const preferences = {
      load: vi.fn().mockResolvedValue({}),
      save: vi.fn().mockResolvedValue({}),
    };
    renderWithPreferences(preferences);

    screen.getByTestId('change-locale').click();

    await waitFor(() => expect(locale()).toBe('es'));
    expect(preferences.load).not.toHaveBeenCalled();
    expect(preferences.save).not.toHaveBeenCalled();
  });
});

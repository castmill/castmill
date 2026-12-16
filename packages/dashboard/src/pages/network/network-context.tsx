/**
 * Shared network context providing network data (settings, stats)
 * and admin state to all network sub-pages.
 */
import {
  Component,
  createContext,
  createEffect,
  createSignal,
  on,
  useContext,
  JSX,
  Show,
} from 'solid-js';
import { Button } from '@castmill/ui-common';
import { Navigate } from '@solidjs/router';
import {
  NetworkService,
  NetworkSettings,
  NetworkStats,
} from '../../services/network.service';
import { store } from '../../store';
import { useI18n } from '../../i18n';
import { BsShieldLock } from 'solid-icons/bs';
import styles from './network.module.scss';

interface NetworkContextValue {
  settings: () => NetworkSettings | null;
  setSettings: (s: NetworkSettings) => void;
  stats: () => NetworkStats | null;
  setStats: (s: NetworkStats) => void;
  loading: () => boolean;
  error: () => string | null;
  reload: () => Promise<void>;
}

const NetworkContext = createContext<NetworkContextValue>();

export const useNetworkContext = (): NetworkContextValue => {
  const ctx = useContext(NetworkContext);
  if (!ctx) {
    throw new Error('useNetworkContext must be used within NetworkProvider');
  }
  return ctx;
};

export const NetworkProvider: Component<{
  children: JSX.Element;
  /**
   * The page is open to network managers too. They get no network settings
   * or stats (admin-only); other pages send them to Organizations.
   */
  managerAccess?: boolean;
}> = (props) => {
  const { t } = useI18n();
  const [loading, setLoading] = createSignal(true);
  const [error, setError] = createSignal<string | null>(null);
  const [settings, setSettings] = createSignal<NetworkSettings | null>(null);
  const [stats, setStats] = createSignal<NetworkStats | null>(null);

  const isNetworkAdmin = () => store.network?.isAdmin ?? false;
  const isNetworkManager = () => store.network?.role === 'manager';
  const [managerView, setManagerView] = createSignal(false);

  // The latest load wins: an older answer (e.g. from before a demotion)
  // must not restore admin-only data.
  let loadRequest = 0;

  const loadNetworkData = async () => {
    const request = ++loadRequest;
    const stale = () => request !== loadRequest;
    setLoading(true);
    setError(null);
    // Data and view from a previous role must not outlive it.
    setSettings(null);
    setStats(null);
    setManagerView(false);

    try {
      if (!isNetworkAdmin() && isNetworkManager()) {
        setManagerView(true);
        setError(props.managerAccess ? null : 'manager_only');
        return;
      }

      if (!isNetworkAdmin()) {
        setError('not_admin');
        return;
      }

      const [settingsData, statsData] = await Promise.all([
        NetworkService.getSettings(),
        NetworkService.getStats(),
      ]);
      if (stale()) return;

      setSettings(settingsData);
      setStats(statsData);
    } catch (err) {
      if (stale()) return;
      console.error('Failed to load network data:', err);
      setError(
        err instanceof Error ? err.message : 'Failed to load network data'
      );
    } finally {
      if (!stale()) setLoading(false);
    }
  };

  // The admin status loads with the dashboard: on a direct link to a network
  // page it can still be pending, so wait for it before denying access. A
  // role refresh (promotion or demotion) keeps it loaded, so the access
  // decision also reruns whenever the role changes.
  createEffect(
    on(
      () =>
        [store.network?.loaded, isNetworkAdmin(), store.network?.role] as const,
      ([loaded]) => {
        if (loaded) void loadNetworkData();
      }
    )
  );

  const contextValue: NetworkContextValue = {
    settings,
    setSettings,
    stats,
    setStats,
    loading,
    error,
    reload: loadNetworkData,
  };

  return (
    <NetworkContext.Provider value={contextValue}>
      {/* Loading State */}
      <Show when={loading()}>
        <div class={styles['loading-container']}>
          <div class={styles['loading-text']}>{t('common.loading')}</div>
        </div>
      </Show>

      {/* Error State */}
      <Show when={!loading() && error() === 'manager_only'}>
        <Navigate href="/network/organizations" />
      </Show>

      <Show
        when={
          !loading() &&
          error() &&
          error() !== 'not_admin' &&
          error() !== 'manager_only'
        }
      >
        <div class={styles['error-container']}>
          <div class={styles['error-icon']}>⚠️</div>
          <div class={styles['error-message']}>{error()}</div>
          <div class={styles['error-hint']}>{t('network.errorHint')}</div>
          <Button onClick={loadNetworkData}>{t('common.retry')}</Button>
        </div>
      </Show>

      {/* Not Admin State */}
      <Show when={!loading() && error() === 'not_admin'}>
        <div class={styles['not-admin-container']}>
          <div class={styles['not-admin-icon']}>
            <BsShieldLock />
          </div>
          <div class={styles['not-admin-title']}>
            {t('network.accessDenied')}
          </div>
          <div class={styles['not-admin-message']}>
            {t('network.accessDeniedMessage')}
          </div>
        </div>
      </Show>

      {/* Main Content */}
      <Show when={!loading() && !error() && (settings() || managerView())}>
        {props.children}
      </Show>
    </NetworkContext.Provider>
  );
};

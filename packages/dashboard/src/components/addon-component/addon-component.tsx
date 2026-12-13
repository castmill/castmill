/**
 * Renders an add-on's lazily loaded component.
 *
 * The add-on gets the shared store (with i18n and router helpers), the
 * selected organization, the search params and the route params. The
 * component remounts when the organization or the language changes, and a
 * failed import or render shows an error instead of breaking the page.
 */
import { Component, For, lazy, ErrorBoundary, createEffect } from 'solid-js';
import { useSearchParams, useNavigate, useLocation } from '@solidjs/router';
import { useToast } from '@castmill/ui-common';
import { baseUrl } from '../../env';
import { useI18n } from '../../i18n';
import { store, setStore } from '../../store/store';

const addOnBasePath = `${baseUrl}/assets/addons`;

export const wrapLazyComponent = (addon: { path: string; name: string }) => {
  return (props: any) => {
    const [searchParams, setSearchParams] = useSearchParams();
    const routeParams = props.routeParams;
    const i18n = useI18n();
    const navigate = useNavigate();
    const location = useLocation();

    // Initial synchronous update of store with i18n functions
    setStore('i18n', {
      t: i18n.t,
      tp: i18n.tp,
      formatDate: i18n.formatDate,
      formatNumber: i18n.formatNumber,
      formatCurrency: i18n.formatCurrency,
      locale: i18n.locale,
      setLocale: i18n.setLocale,
    });

    // Also track locale changes to update store reactively when language changes
    createEffect(() => {
      // Access locale() to create reactive dependency
      const currentLocale = i18n.locale();
      // Update the store when locale changes
      setStore('i18n', {
        t: i18n.t,
        tp: i18n.tp,
        formatDate: i18n.formatDate,
        formatNumber: i18n.formatNumber,
        formatCurrency: i18n.formatCurrency,
        locale: i18n.locale,
        setLocale: i18n.setLocale,
      });
    });

    // Update store with router utilities
    setStore('router', {
      navigate,
    });

    const toast = useToast();

    const LazyComponent = lazy(async () => {
      try {
        return await import(`${addOnBasePath}${addon.path}`);
      } catch (error) {
        console.error(`Failed to load addon module: ${addon.name}`, error);
        toast.error(
          `Failed to load addon "${addon.name}". The module may not be available.`
        );
        // Return a fallback component
        return {
          default: () => (
            <div class="addon-error">
              <h2>{i18n.t('common.addonLoadingError')}</h2>
              <p>
                Failed to load the "{addon.name}" addon. Please contact your
                administrator.
              </p>
            </div>
          ),
        };
      }
    });

    // Create a wrapper component that tracks selectedOrgId and locale reactively
    const ReactiveWrapper: Component = () => {
      // Access selectedOrgId and locale in this component's render to create reactive dependencies
      const orgId = () => store.organizations.selectedId;
      const locale = () => i18n.locale();

      // Create a combined key that changes when org or locale changes
      const componentKey = () => `${orgId()}-${locale()}`;

      // Use key to force remount when org or locale changes
      return (
        <ErrorBoundary
          fallback={(err, reset) => {
            console.error('Addon component error:', err);
            toast.error(`Error in addon "${addon.name}": ${err.message}`);
            return (
              <div class="addon-error">
                <h2>{i18n.t('common.addonError')}</h2>
                <p>
                  An error occurred while rendering the "{addon.name}" addon.
                </p>
                <button onClick={reset}>Retry</button>
              </div>
            );
          }}
        >
          {/* Use For with a single-item array keyed by locale+orgId to force full remount on change */}
          <For each={[componentKey()]}>
            {(key) => (
              <LazyComponent
                {...props}
                store={store}
                selectedOrgId={orgId()}
                params={[searchParams, setSearchParams]}
                routeParams={routeParams}
              />
            )}
          </For>
        </ErrorBoundary>
      );
    };

    return <ReactiveWrapper />;
  };
};

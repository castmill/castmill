/* @refresh reload */
import './index.scss';
import { baseUrl } from './env';

import { render } from 'solid-js/web';
import {
  Router,
  Route,
  RouteSectionProps,
  useSearchParams,
  useNavigate,
  useParams,
  useLocation,
} from '@solidjs/router';

import {
  Component,
  For,
  Suspense,
  lazy,
  ErrorBoundary,
  onMount,
  createEffect,
  Show,
} from 'solid-js';
import ProtectedRoute from './components/protected-route';
import { organizationRoute } from './components/organization-route';
import RootRedirect from './components/root-redirect';
import Topbar from './components/topbar/topbar';
import SettingsPage from './pages/settings-page/settings-page';
import Footer from './components/footer/footer';
import SearchPage from './pages/search-page/search-page';
import { SelectSheetHost, ToastProvider, useToast } from '@castmill/ui-common';

import { AddOnTree } from './classes/addon-tree';
import { addonAllowedForRole } from './utils/addon-access';

import { store, setStore } from './store/store';
import UsagePage from './pages/usage-page/usage-page';
import TeamsPage from './pages/teams-page/teams-page';
import TeamsInvitationPage from './pages/teams-invitations-page/teams-invitations-page';
import OrganizationPage from './pages/organization-page/organization-page';
import OrganizationsInvitationPage from './pages/organization-invitations/organizations-invitations-page';
import ChannelsPage from './pages/channels-page/channels-page';
import TagsPage from './pages/tags-page/tags-page';
import AgentsPage from './pages/agents-page/agents-page';
import FeedsPage from './pages/feeds-page/feeds-page';
import FeedPage from './pages/feeds-page/feed-page';
import AutomationsPage from './pages/automations-page/automations-page';
import {
  NetworkProvider,
  NetworkOverview,
  NetworkSettings,
  NetworkOrganizations,
  NetworkUsers,
  NetworkWidgets,
} from './pages/network';
import { I18nProvider, useI18n } from './i18n';
import { KeyboardShortcutsProvider, useKeyboardShortcuts } from './hooks';
import { ThemeProvider, ThemePreferencesApi } from './theme';
import { getUser } from './components/auth';
import { UserService } from './services/user.service';

const Login = lazy(() => import('./components/login/login'));
const SignUp = lazy(() => import('./components/signup/signup'));
const CompleteRecovery = lazy(
  () => import('./components/login/complete-recovery')
);
const SetupPasskey = lazy(() => import('./components/login/setup-passkey'));
const NotFound = lazy(() => import('./components/not-found'));
const AndromotePage = lazy(
  () => import('./pages/andromote-page/andromote-page')
);
const OrganizationAndromotePage = organizationRoute(AndromotePage);
const UnregisteredAndromotePage = lazy(() =>
  import('./pages/andromote-page/andromote-page').then((m) => ({
    default: m.UnregisteredAndromotePage,
  }))
);
const OrganizationUnregisteredAndromotePage = organizationRoute(
  UnregisteredAndromotePage
);

const root = document.getElementById('root');

const themePreferences: ThemePreferencesApi = {
  load: (userId) => UserService.getPreferences(userId),
  save: (userId, theme) => UserService.updatePreferences(userId, { theme }),
};

const addOnBasePath = `${baseUrl}/assets/addons`;

if (import.meta.env.DEV && !(root instanceof HTMLElement)) {
  throw new Error(
    'Root element not found. Did you forget to add it to your index.html? Or maybe the id attribute got misspelled?'
  );
}

const EmptyComponent: Component = () => {
  return <div></div>;
};

const LoadingFallback: Component = () => {
  return <div style="min-height: 10em;"></div>;
};

const App: Component<RouteSectionProps<unknown>> = (props) => {
  const keyboardShortcuts = useKeyboardShortcuts();

  // Inject keyboard shortcuts into store so addons can access them
  onMount(() => {
    setStore('keyboardShortcuts', {
      registerShortcut: keyboardShortcuts.registerShortcut,
      unregisterShortcut: keyboardShortcuts.unregisterShortcut,
      registerShortcutAction: keyboardShortcuts.registerShortcutAction,
      unregisterShortcutAction: keyboardShortcuts.unregisterShortcutAction,
      getShortcuts: keyboardShortcuts.getShortcuts,
      formatShortcut: keyboardShortcuts.formatShortcut,
      isMac: keyboardShortcuts.isMac,
      isMobile: keyboardShortcuts.isMobile,
    });
  });

  return (
    <div style={{ display: 'flex', 'flex-direction': 'column', flex: '1' }}>
      <Topbar />
      <div style={{ flex: '1', display: 'flex', 'flex-direction': 'column' }}>
        {props.children}
      </div>
      <Footer />
    </div>
  );
};

const wrapLazyComponent = (addon: { path: string; name: string }) => {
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

// Mobile browsers can draw native select popups away from their control, so
// every select in the dashboard and its addons opens a bottom sheet there.
const LocalizedSelectSheetHost = () => {
  const { t } = useI18n();
  return (
    <SelectSheetHost
      closeLabel={t('common.close')}
      fallbackTitle={t('common.selectOption')}
    />
  );
};

render(() => {
  const Dashboard = lazy(() => import('./components/dashboard/dashboard'));

  return (
    <I18nProvider>
      <ThemeProvider
        userId={() => getUser().id}
        preferences={themePreferences}
        onChange={(theme) => setStore('theme', theme)}
      >
        <KeyboardShortcutsProvider>
          <ToastProvider>
            <LocalizedSelectSheetHost />
            <Router>
              {/* Routes without App wrapper (no Topbar/Footer) */}
              <Route path="/login" component={Login} />
              <Route path="/signup" component={SignUp} />
              <Route path="/recover-credentials" component={CompleteRecovery} />
              <Route path="/setup-passkey" component={SetupPasskey} />
              <Route
                path="/invite-organization"
                component={OrganizationsInvitationPage}
              />
              <Route path="/invite" component={TeamsInvitationPage} />

              {/* Full-screen Andromote remote session (no Topbar/Footer) */}
              <Route
                path="/org/:orgId/devices/:deviceId/andromote"
                component={(props: any) => (
                  <Suspense fallback={<LoadingFallback />}>
                    <ProtectedRoute>
                      {() => <OrganizationAndromotePage {...props} />}
                    </ProtectedRoute>
                  </Suspense>
                )}
              />

              {/* Andromote on a device removed from Castmill */}
              <Route
                path="/org/:orgId/andromote/unregistered/:installationId"
                component={(props: any) => (
                  <Suspense fallback={<LoadingFallback />}>
                    <ProtectedRoute>
                      {() => (
                        <OrganizationUnregisteredAndromotePage {...props} />
                      )}
                    </ProtectedRoute>
                  </Suspense>
                )}
              />

              {/* Routes with App wrapper (Topbar + Footer) */}
              <Route path="/" component={App}>
                <Route
                  path="/"
                  component={(props: any) => (
                    <Suspense fallback={<LoadingFallback />}>
                      <ProtectedRoute>
                        {(addons) => (
                          <RootRedirect
                            layout={(layoutProps) => (
                              <Dashboard
                                {...props}
                                addons={new AddOnTree(addons)}
                              >
                                {layoutProps.children}
                              </Dashboard>
                            )}
                          />
                        )}
                      </ProtectedRoute>
                    </Suspense>
                  )}
                />
                <Route
                  path="/org/:orgId"
                  component={(props: any) => (
                    <Suspense fallback={<LoadingFallback />}>
                      <ProtectedRoute>
                        {(addons) => (
                          <Dashboard
                            {...props}
                            addons={new AddOnTree(addons)}
                          />
                        )}
                      </ProtectedRoute>
                    </Suspense>
                  )}
                >
                  <Route
                    path="/"
                    component={organizationRoute(EmptyComponent)}
                  />
                  <Route
                    path="search"
                    component={organizationRoute(SearchPage)}
                  />
                  <Route
                    path="usage"
                    component={organizationRoute(UsagePage)}
                  />
                  <Route
                    path="teams"
                    component={organizationRoute(TeamsPage)}
                  />
                  <Route path="tags" component={organizationRoute(TagsPage)} />
                  <Route
                    path="agents"
                    component={organizationRoute(AgentsPage)}
                  />
                  <Route
                    path="feeds"
                    component={organizationRoute(FeedsPage)}
                  />
                  <Route
                    path="feeds/:feedId"
                    component={organizationRoute(FeedPage)}
                  />
                  <Route
                    path="organization"
                    component={organizationRoute(OrganizationPage)}
                  />
                  <Route
                    path="channels"
                    component={organizationRoute(ChannelsPage)}
                  />
                  <Route
                    path="automations"
                    component={organizationRoute(AutomationsPage)}
                  />
                  <Route
                    path="invite"
                    component={organizationRoute(TeamsInvitationPage)}
                  />

                  {/* Dynamically generate routes for AddOns */}
                  <For each={store.addons}>
                    {(addon) => {
                      if (!addon.mount_path) {
                        return null;
                      }
                      const KeyedComponent = organizationRoute((props) => {
                        const routeParams = useParams();
                        const Component = wrapLazyComponent(addon);
                        // Roles the add-on is not meant for get a not-found
                        // page, once the member's role is known.
                        return (
                          <Show
                            when={addonAllowedForRole(
                              addon,
                              store.permissions?.role
                            )}
                            fallback={
                              <Show when={!store.permissions?.loading}>
                                <NotFound />
                              </Show>
                            }
                          >
                            <Component {...props} routeParams={routeParams} />
                          </Show>
                        );
                      });

                      return (
                        <Route
                          path={addon.mount_path}
                          component={KeyedComponent}
                        />
                      );
                    }}
                  </For>

                  <Route path="/*404" component={organizationRoute(NotFound)} />
                </Route>

                <Route
                  path="/settings"
                  component={(props: any) => (
                    <Suspense fallback={<LoadingFallback />}>
                      <ProtectedRoute>
                        {(addons) => (
                          <Dashboard
                            {...props}
                            addons={new AddOnTree(addons)}
                          />
                        )}
                      </ProtectedRoute>
                    </Suspense>
                  )}
                >
                  <Route path="/" component={SettingsPage} />
                </Route>

                {/* Network admin routes (top-level, not scoped to org) */}
                <Route
                  path="/network"
                  component={(props: any) => (
                    <Suspense fallback={<LoadingFallback />}>
                      <ProtectedRoute>
                        {(addons) => (
                          <Dashboard
                            {...props}
                            addons={new AddOnTree(addons)}
                          />
                        )}
                      </ProtectedRoute>
                    </Suspense>
                  )}
                >
                  <Route
                    path="/"
                    component={() => (
                      <NetworkProvider>
                        <NetworkOverview />
                      </NetworkProvider>
                    )}
                  />
                  <Route
                    path="/settings"
                    component={() => (
                      <NetworkProvider>
                        <NetworkSettings />
                      </NetworkProvider>
                    )}
                  />
                  <Route
                    path="/organizations"
                    component={() => (
                      <NetworkProvider>
                        <NetworkOrganizations />
                      </NetworkProvider>
                    )}
                  />
                  <Route
                    path="/users"
                    component={() => (
                      <NetworkProvider>
                        <NetworkUsers />
                      </NetworkProvider>
                    )}
                  />
                  <Route
                    path="/widgets"
                    component={() => (
                      <NetworkProvider>
                        <NetworkWidgets />
                      </NetworkProvider>
                    )}
                  />

                  {/* Dynamically generate routes for network AddOns */}
                  <For
                    each={store.addons.filter((a) =>
                      a.mount_point?.startsWith('network.')
                    )}
                  >
                    {(addon) => {
                      if (!addon.mount_path) {
                        return null;
                      }
                      const NetworkAddonComponent = (props: any) => {
                        const routeParams = useParams();
                        const Component = wrapLazyComponent(addon);
                        return (
                          <Component {...props} routeParams={routeParams} />
                        );
                      };

                      return (
                        <Route
                          path={addon.mount_path}
                          component={NetworkAddonComponent}
                        />
                      );
                    }}
                  </For>

                  <Route path="/*404" component={NotFound} />
                </Route>

                {/* Catch-all for any unmatched routes at root level */}
                <Route
                  path="/*404"
                  component={(props: any) => (
                    <Suspense fallback={<LoadingFallback />}>
                      <ProtectedRoute>
                        {(addons) => <NotFound />}
                      </ProtectedRoute>
                    </Suspense>
                  )}
                />
              </Route>
            </Router>
          </ToastProvider>
        </KeyboardShortcutsProvider>
      </ThemeProvider>
    </I18nProvider>
  );
}, root!);

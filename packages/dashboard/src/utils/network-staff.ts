import { getAuthSession } from '../components/auth-session';
import { NetworkService } from '../services/network.service';
import { store, setStore } from '../store/store';

/** Network admins and managers: they may use the network dashboard. */
export const isNetworkStaff = () =>
  store.network.isAdmin || store.network.role === 'manager';

// The latest request wins: an older answer must not overwrite a newer one.
let statusRequest = 0;

/**
 * Loads the user's network role (admin, manager or none) into the store.
 * Loads once per session unless `refresh` is set, which reloads it after the
 * role may have changed elsewhere (in another session, or while the socket
 * was disconnected) and keeps the current state until the answer arrives.
 * An answer for a session that has since ended is ignored.
 */
export const loadNetworkStatus = async ({ refresh = false } = {}) => {
  if (!refresh && (store.network.loaded || store.network.loading)) return;

  const request = ++statusRequest;
  const session = getAuthSession();
  const stale = () => request !== statusRequest || getAuthSession() !== session;
  setStore('network', 'loading', true);

  try {
    const status = await NetworkService.checkAdminStatus();
    if (stale()) return;
    const role = status.role ?? (status.is_admin ? 'admin' : undefined);
    setStore('network', {
      loaded: true,
      loading: false,
      isAdmin: role === 'admin',
      networkId: status.network_id,
      access: status.access,
      role,
    });
  } catch (error) {
    if (stale()) return;
    console.warn('Failed to load network admin status:', error);
    setStore('network', {
      loaded: true,
      loading: false,
      isAdmin: false,
      networkId: null,
      access: undefined,
      role: undefined,
    });
  }
};

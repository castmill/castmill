import { store } from '../store/store';

/** Network admins and managers: they may use the network dashboard. */
export const isNetworkStaff = () =>
  store.network.isAdmin || store.network.role === 'manager';

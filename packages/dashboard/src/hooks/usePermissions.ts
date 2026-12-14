/**
 * usePermissions Hook
 *
 * Provides permissions checking functionality throughout the Dashboard.
 * Automatically loads permissions when organization changes.
 */

import { createEffect, createMemo } from 'solid-js';
import { store, setStore } from '../store';
import {
  fetchPermissions,
  canPerformAction as checkPermission,
  getAllowedActions as getActions,
  type ResourceType,
  type Action,
  type Role,
} from '../services/permissions.service';

// Permissions live in the global store, so requests from different hook
// instances must share the same ordering (including across route remounts).
let permissionsRequest = 0;

/**
 * Loads the permissions of `organizationId` (the selected organization) into
 * the store. With `keepCurrent` (a refresh of the same organization, for
 * example after its support access changed) the current permissions stay
 * until the response arrives instead of being cleared.
 */
export const loadPermissions = async (
  organizationId: string,
  { keepCurrent = false }: { keepCurrent?: boolean } = {}
) => {
  if (!organizationId) {
    return;
  }

  const request = ++permissionsRequest;
  const isCurrent = () =>
    request === permissionsRequest &&
    store.organizations.selectedId === organizationId;
  if (!keepCurrent) {
    setStore('permissions', {
      loaded: false,
      loading: true,
      role: undefined,
      matrix: undefined,
      supportAccess: null,
    });
  }

  try {
    const response = await fetchPermissions(organizationId);
    if (!isCurrent()) return;

    setStore('permissions', {
      loaded: true,
      loading: false,
      role: response.role,
      matrix: response.permissions,
      addonRoles: response.addon_roles ?? [],
      supportAccess: response.support_access ?? null,
    });
  } catch (error) {
    console.error('Failed to load permissions:', error);
    // A failed refresh keeps the permissions it would have replaced, unless
    // it superseded a load that had already cleared them.
    if (!isCurrent() || (keepCurrent && store.permissions.loaded)) return;
    setStore('permissions', {
      loaded: false,
      loading: false,
      role: undefined,
      matrix: undefined,
    });
  }
};

/**
 * Hook to manage and check permissions
 */
export function usePermissions() {
  /**
   * Check if user can perform an action on a resource
   */
  const canPerformAction = (
    resource: ResourceType,
    action: Action
  ): boolean => {
    return checkPermission(store.permissions.matrix, resource, action);
  };

  /**
   * Get all allowed actions for a resource
   */
  const getAllowedActions = (resource: ResourceType): Action[] => {
    return getActions(store.permissions.matrix, resource);
  };

  /**
   * Check if user has a specific role
   */
  const hasRole = (role: Role): boolean => {
    return store.permissions.role === role;
  };

  /**
   * Check if user has any of the specified roles
   */
  const hasAnyRole = (roles: Role[]): boolean => {
    return store.permissions.role
      ? roles.includes(store.permissions.role)
      : false;
  };

  /**
   * Get the current user's role
   */
  const getUserRole = (): Role | undefined => {
    return store.permissions.role;
  };

  /**
   * Check if permissions are loaded
   */
  const isLoaded = createMemo(() => store.permissions.loaded);

  /**
   * Check if permissions are loading
   */
  const isLoading = createMemo(() => store.permissions.loading);

  return {
    loadPermissions,
    canPerformAction,
    getAllowedActions,
    hasRole,
    hasAnyRole,
    getUserRole,
    isLoaded,
    isLoading,
  };
}

/**
 * Effect to automatically load permissions when organization changes
 * Use this in the main App component or ProtectedRoute
 */
export function createPermissionsEffect() {
  createEffect(() => {
    const orgId = store.organizations.selectedId;
    if (orgId && store.organizations.loaded) {
      loadPermissions(orgId);
    }
  });
}

import {
  Component,
  createSignal,
  createEffect,
  Show,
  onCleanup,
} from 'solid-js';
import { FaRegularBell, FaSolidBell } from 'solid-icons/fa';
import { notificationsService } from '../../services/notifications.service';
import { NotificationDialog } from '../notification-dialog/notification-dialog';
import { getUser } from '../auth';
import { store } from '../../store';
import {
  dropOrganization,
  refreshOrganizationAccess,
  reloadOrganizations,
} from '../../utils/organization-membership';
import { loadNetworkStatus } from '../../utils/network-staff';
import './notification-bell.scss';

interface NotificationBellProps {}

const NotificationBell: Component<NotificationBellProps> = () => {
  const [unreadCount, setUnreadCount] = createSignal(0);
  const [showDialog, setShowDialog] = createSignal(false);
  const [channel, setChannel] = createSignal<any>(null);
  // Counts unread count updates from events, so the initial request does not
  // overwrite a newer count.
  let countUpdates = 0;

  const updateUnreadCount = (count: number | undefined) => {
    if (count !== undefined) {
      countUpdates++;
      setUnreadCount(count);
    }
  };

  // Load initial unread count
  createEffect(async () => {
    const updatesBefore = countUpdates;
    try {
      const count = await notificationsService.getUnreadCount();
      if (countUpdates === updatesBefore) setUnreadCount(count);
    } catch (error) {
      console.error('Failed to load unread count:', error);
    }
  });

  const refreshAccess = (organizationId?: string) =>
    refreshOrganizationAccess(organizationId).catch((error) =>
      console.error('Failed to refresh organization access:', error)
    );

  // Setup WebSocket connection - wait for both socket and user to be ready
  createEffect(() => {
    const existingSocket = store.socket;
    const currentUser = getUser();

    // Only proceed when both socket and user are available
    if (!existingSocket || !currentUser?.id) {
      return;
    }

    // Join notifications channel using the existing socket
    const notifChannel = existingSocket.channel(
      `notifications:${currentUser.id}`,
      {}
    );

    // Membership and network role events are only received once the
    // channel has joined: those sent before the first join (while the
    // dashboard loads its access over HTTP) or while disconnected (Phoenix
    // rejoins after a reconnect and calls this again) are lost. Every join
    // reloads the organizations, permissions and network role.
    notifChannel
      .join()
      .receive('ok', (resp: any) => {
        console.log('Joined notifications channel', resp);
        updateUnreadCount(resp.unread_count);
        refreshAccess();
        loadNetworkStatus({ refresh: true });
      })
      .receive('error', (resp: any) => {
        console.error('Failed to join notifications channel', resp);
      });

    // Listen for new notifications
    notifChannel.on('new_notification', (payload: any) => {
      console.log('New notification received:', payload);
      updateUnreadCount(payload.unread_count);
      // Support access changes (granted, extended, converted to a regular
      // role, ended) change the user's access without always starting or
      // ending the membership: refresh the organization's access.
      const notification = payload?.notification;
      const organizationId = notification?.metadata?.organization_id;
      if (
        organizationId &&
        String(notification?.type ?? '').startsWith('support_access_')
      ) {
        refreshAccess(organizationId);
      }
    });

    // Deleted notifications (for example invitations whose link was replaced)
    // change the unread count even while the dialog is closed.
    notifChannel.on('notifications_deleted', (payload: any) => {
      updateUnreadCount(payload.unread_count);
    });

    // A membership ended (support access expired, member removed) or
    // started: update the organization switcher. Leaving the current
    // organization redirects to another one.
    notifChannel.on('membership_ended', (payload: any) => {
      if (payload?.organization_id) dropOrganization(payload.organization_id);
    });
    notifChannel.on('membership_started', () => {
      reloadOrganizations().catch((error) =>
        console.error('Failed to reload organizations:', error)
      );
    });
    // A role or expiry changed (e.g. a member's role was updated).
    notifChannel.on('membership_changed', (payload: any) => {
      if (payload?.organization_id) refreshAccess(payload.organization_id);
    });
    // The user's network role changed (promoted, demoted or removed from
    // the network): show or hide the network dashboard.
    notifChannel.on('network_role_changed', () => {
      loadNetworkStatus({ refresh: true });
    });

    setChannel(notifChannel);
  });

  // Cleanup on unmount - only leave the channel, don't disconnect the shared socket
  onCleanup(() => {
    const ch = channel();
    if (ch) {
      ch.leave();
    }
  });

  // Helper to get user ID from auth
  const getUserId = () => {
    const currentUser = getUser();
    return currentUser?.id || null;
  };

  const handleClick = () => {
    setShowDialog(!showDialog());
  };

  const handleNotificationRead = (count: number) => {
    updateUnreadCount(count);
  };

  return (
    <>
      <div class="notification-bell" onClick={handleClick}>
        <Show when={unreadCount() > 0} fallback={<FaRegularBell size={20} />}>
          <div class="notification-bell-with-badge">
            <FaSolidBell size={20} />
            <span class="notification-badge">{unreadCount()}</span>
          </div>
        </Show>
      </div>

      <Show when={showDialog()}>
        <NotificationDialog
          onClose={() => setShowDialog(false)}
          onNotificationRead={handleNotificationRead}
          channel={channel()}
        />
      </Show>
    </>
  );
};

export default NotificationBell;

defmodule CastmillWeb.NotificationsChannel do
  use CastmillWeb, :channel

  alias Castmill.Notifications

  @impl true
  def join("notifications:" <> user_id, _params, socket) do
    require Logger

    if authorized?(user_id, socket) do
      # Subscribe to user's personal notification channel
      Phoenix.PubSub.subscribe(Castmill.PubSub, "users:#{user_id}")
      Logger.info("User #{user_id} subscribed to personal channel: users:#{user_id}")

      # Subscribe to all organization channels the user belongs to
      # Note: We only preload organizations since teams association doesn't exist yet
      Enum.each(Castmill.Organizations.list_user_organizations(user_id), fn org ->
        Phoenix.PubSub.subscribe(Castmill.PubSub, "organization:#{org.id}")
        Logger.info("User #{user_id} subscribed to organization channel: organization:#{org.id}")
      end)

      # TODO: Subscribe to team channels when teams association is added to User schema
      # Enum.each(user.teams, fn team ->
      #   Phoenix.PubSub.subscribe(Castmill.PubSub, "team:#{team.id}")
      # end)

      # Send current unread count on join
      count = Notifications.count_unread_notifications(user_id)
      Logger.info("User #{user_id} joined notifications channel, unread count: #{count}")
      {:ok, %{unread_count: count}, socket}
    else
      {:error, %{reason: "unauthorized"}}
    end
  end

  @impl true
  def handle_in("mark_read", %{"id" => id}, socket) do
    case Notifications.mark_as_read(id) do
      {:ok, _notification} ->
        user_id = socket.assigns.user.id
        count = Notifications.count_unread_notifications(user_id)
        {:reply, {:ok, %{unread_count: count}}, socket}

      {:error, _reason} ->
        {:reply, {:error, %{reason: "not_found"}}, socket}
    end
  end

  @impl true
  def handle_in("mark_all_read", _params, socket) do
    user_id = socket.assigns.user.id
    {count, _} = Notifications.mark_all_as_read(user_id)
    {:reply, {:ok, %{marked_read: count, unread_count: 0}}, socket}
  end

  # The user left or lost an organization (removed, support access ended,
  # temporary membership expired, organization deleted): stop receiving its
  # broadcasts and tell the dashboard, which drops it. Ignored while the user
  # has an active membership: the broadcast may arrive after they rejoined.
  @impl true
  def handle_info({:membership_ended, organization_id}, socket) do
    unless Castmill.Organizations.get_user_role(organization_id, socket.assigns.user.id) do
      Phoenix.PubSub.unsubscribe(Castmill.PubSub, "organization:#{organization_id}")
      push(socket, "membership_ended", %{organization_id: organization_id})
    end

    {:noreply, socket}
  end

  # The user got access to an organization (e.g. support access).
  @impl true
  def handle_info({:membership_started, organization_id}, socket) do
    user_id = socket.assigns.user.id

    if Castmill.Organizations.get_user_role(organization_id, user_id) do
      # PubSub subscriptions are per process and topic: subscribe once.
      Phoenix.PubSub.unsubscribe(Castmill.PubSub, "organization:#{organization_id}")
      Phoenix.PubSub.subscribe(Castmill.PubSub, "organization:#{organization_id}")
      push(socket, "membership_started", %{organization_id: organization_id})
    end

    {:noreply, socket}
  end

  # The user's role or expiry in an organization changed (role update,
  # support access extended or made permanent): the dashboard refreshes its
  # access to it.
  @impl true
  def handle_info({:membership_changed, organization_id}, socket) do
    push(socket, "membership_changed", %{organization_id: organization_id})
    {:noreply, socket}
  end

  # The user's network role changed or they left the network: the dashboard
  # loads it again, showing or hiding the network pages.
  @impl true
  def handle_info({:network_role_changed, network_id}, socket) do
    push(socket, "network_role_changed", %{network_id: network_id})
    {:noreply, socket}
  end

  # The account was blocked: `SessionUtils.disconnect_user/1` closes this
  # socket as well.
  @impl true
  def handle_info(:access_revoked, socket), do: {:noreply, socket}

  # Notifications deleted for this user, e.g. invitations whose link was replaced
  @impl true
  def handle_info({:notifications_deleted, notification_ids, unread_count}, socket) do
    push(socket, "notifications_deleted", %{
      ids: notification_ids,
      unread_count: unread_count
    })

    {:noreply, socket}
  end

  # Listen for notifications broadcast via PubSub. The count is the
  # recipient's when the notification is addressed to this user; organization
  # and team broadcasts carry a placeholder, so it is computed per user.
  @impl true
  def handle_info({:new_notification, notification, unread_count}, socket) do
    user_id = socket.assigns.user.id

    count =
      if Map.get(notification, :user_id) == user_id,
        do: unread_count,
        else: :compute

    push_notification(socket, notification, count)
  end

  # Listen for notifications broadcast via PubSub (compute count)
  @impl true
  def handle_info({:new_notification, notification}, socket) do
    push_notification(socket, notification, :compute)
  end

  # Handle notification_read event broadcast
  @impl true
  def handle_info({:notification_read, notification_id, unread_count}, socket) do
    require Logger

    user_id = socket.assigns.user.id

    Logger.info(
      "NotificationsChannel received notification_read for notification #{notification_id}, user #{user_id}"
    )

    push(socket, "notification_read", %{id: notification_id, unread_count: unread_count})

    {:noreply, socket}
  end

  # Handle widget config data updates (for real-time widget preview updates)
  # This is triggered when integration data (e.g., Spotify Now Playing) is updated
  # Security: Users only receive this if they're members of the organization
  # (they subscribed to organization:#{org_id} on join)
  @impl true
  def handle_info({:widget_config_data_update, payload}, socket) do
    require Logger

    Logger.debug(
      "NotificationsChannel received widget_config_data_update: widget_id=#{payload.widget_id}"
    )

    organization_id = Map.get(payload, :organization_id)

    if is_binary(organization_id) and
         Castmill.Organizations.get_user_role(organization_id, socket.assigns.user.id) do
      push(socket, "widget_config_data_update", Map.delete(payload, :organization_id))
    end

    {:noreply, socket}
  end

  # Catch-all for debugging - log any unhandled messages
  @impl true
  def handle_info(msg, socket) do
    require Logger
    Logger.warning("NotificationsChannel received unhandled message: #{inspect(msg)}")
    {:noreply, socket}
  end

  # Pushes a notification only to users who may see it (the rules of the
  # notifications list: recipient, membership, roles, exclusions).
  defp push_notification(socket, notification, count) do
    require Logger

    user_id = socket.assigns.user.id
    notif_id = Map.get(notification, :id)

    if Notifications.visible_to_user?(notification, user_id) do
      count =
        if count == :compute, do: Notifications.count_unread_notifications(user_id), else: count

      push(socket, "new_notification", %{
        notification: normalize_notification(notification),
        unread_count: count
      })

      Logger.debug("Pushed notification #{notif_id} to user #{user_id}, unread count: #{count}")
    end

    {:noreply, socket}
  end

  # Helper to normalize notification (handles both struct and map). Access
  # syntax (`notification[:id]`) raises for structs, so use Map.get.
  defp normalize_notification(notification) do
    %{
      id: Map.get(notification, :id),
      title_key: Map.get(notification, :title_key),
      description_key: Map.get(notification, :description_key),
      link: Map.get(notification, :link),
      type: Map.get(notification, :type),
      read: Map.get(notification, :read, false),
      metadata: Map.get(notification, :metadata),
      actor: normalize_actor(notification),
      inserted_at: Map.get(notification, :inserted_at)
    }
  end

  # Same shape as `CastmillWeb.NotificationJSON`.
  defp normalize_actor(notification) do
    case Map.get(notification, :actor_type) do
      nil -> nil
      type -> %{type: type, name: Map.get(notification, :actor_name)}
    end
  end

  # Only the user can join their own notification channel
  defp authorized?(user_id, socket) do
    %{:id => id} = socket.assigns.user
    user_id == id
  end
end

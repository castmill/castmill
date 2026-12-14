defmodule CastmillWeb.NotificationsChannelTest do
  use CastmillWeb.ChannelCase

  import Castmill.OrganizationsFixtures
  import Castmill.NetworksFixtures

  alias Castmill.{Repo, Notifications, Organizations}
  alias Castmill.Notifications.Notification

  setup do
    # Create network, user and organization using fixtures
    network = network_fixture(%{name: "Test Network"})
    user = user_fixture(%{email: "test@example.com", name: "Test User", network_id: network.id})
    org = organization_fixture(%{name: "Test Org", network_id: network.id})

    # Associate user with organization
    {:ok, _} = Castmill.Organizations.add_user(org.id, user.id, :admin)

    %{user: user, organization: org, network: network}
  end

  # Nothing about `type` was pushed to the socket's user. Each test process
  # receives the pushes of every socket it joined, tagged with their topic.
  defp refute_push_to(socket, type) do
    topic = socket.topic

    refute_receive %Phoenix.Socket.Message{
                     event: "new_notification",
                     topic: ^topic,
                     payload: %{notification: %{type: ^type}}
                   },
                   200
  end

  describe "join/3" do
    test "allows authorized user to join their notification channel", %{user: user} do
      {:ok, response, _socket} =
        CastmillWeb.UserSocket
        |> socket(user.id, %{user: user})
        |> subscribe_and_join(
          CastmillWeb.NotificationsChannel,
          "notifications:#{user.id}"
        )

      assert response.unread_count == 0
    end

    test "returns unread count on join", %{user: user, organization: org} do
      # Create unread notifications
      {:ok, _} =
        Notifications.create_user_notification(%{
          title_key: "test.notification1",
          description_key: "test.description1",
          type: "info",
          user_id: user.id,
          organization_id: org.id,
          read: false
        })

      {:ok, _} =
        Notifications.create_user_notification(%{
          title_key: "test.notification2",
          description_key: "test.description2",
          type: "info",
          user_id: user.id,
          organization_id: org.id,
          read: false
        })

      {:ok, response, _socket} =
        CastmillWeb.UserSocket
        |> socket(user.id, %{user: user})
        |> subscribe_and_join(
          CastmillWeb.NotificationsChannel,
          "notifications:#{user.id}"
        )

      assert response.unread_count == 2
    end

    test "rejects unauthorized users", %{user: user, network: network} do
      # Create another user
      another_user =
        user_fixture(%{
          email: "other@example.com",
          name: "Other User",
          network_id: network.id
        })

      assert {:error, %{reason: "unauthorized"}} =
               CastmillWeb.UserSocket
               |> socket(another_user.id, %{user: another_user})
               |> subscribe_and_join(
                 CastmillWeb.NotificationsChannel,
                 "notifications:#{user.id}"
               )
    end

    test "subscribes to organization PubSub channels", %{user: user, organization: org} do
      {:ok, _, _socket} =
        CastmillWeb.UserSocket
        |> socket(user.id, %{user: user})
        |> subscribe_and_join(
          CastmillWeb.NotificationsChannel,
          "notifications:#{user.id}"
        )

      # Verify subscription by broadcasting to organization channel
      Phoenix.PubSub.broadcast(
        Castmill.PubSub,
        "organization:#{org.id}",
        {:new_notification,
         %{id: "test", title_key: "test.org_notification", organization_id: org.id}}
      )

      # Should receive the broadcast
      assert_push "new_notification", %{notification: %{id: "test"}}
    end
  end

  describe "handle_in mark_read" do
    test "marks notification as read and returns new unread count", %{
      user: user,
      organization: org
    } do
      {:ok, notification} =
        Notifications.create_user_notification(%{
          title_key: "test.notification",
          description_key: "test.description",
          type: "info",
          user_id: user.id,
          organization_id: org.id,
          read: false
        })

      {:ok, _, socket} =
        CastmillWeb.UserSocket
        |> socket(user.id, %{user: user})
        |> subscribe_and_join(
          CastmillWeb.NotificationsChannel,
          "notifications:#{user.id}"
        )

      ref = push(socket, "mark_read", %{"id" => notification.id})
      assert_reply ref, :ok, %{unread_count: 0}

      # Verify notification was marked as read
      updated = Repo.get(Notification, notification.id)
      assert updated.read == true
    end

    test "returns error for non-existent notification", %{user: user} do
      {:ok, _, socket} =
        CastmillWeb.UserSocket
        |> socket(user.id, %{user: user})
        |> subscribe_and_join(
          CastmillWeb.NotificationsChannel,
          "notifications:#{user.id}"
        )

      ref = push(socket, "mark_read", %{"id" => 999_999_999})
      assert_reply ref, :error, %{reason: "not_found"}
    end
  end

  describe "handle_info new_notification" do
    test "drops malformed widget updates and stops forwarding updates after expiry", %{
      user: user,
      organization: org
    } do
      {:ok, _, _socket} =
        CastmillWeb.UserSocket
        |> socket(user.id, %{user: user})
        |> subscribe_and_join(CastmillWeb.NotificationsChannel, "notifications:#{user.id}")

      topic = "organization:#{org.id}"

      Phoenix.PubSub.broadcast(
        Castmill.PubSub,
        topic,
        {:widget_config_data_update, %{widget_id: 1}}
      )

      refute_push "widget_config_data_update", _, 100

      Phoenix.PubSub.broadcast(
        Castmill.PubSub,
        topic,
        {:widget_config_data_update, %{organization_id: org.id, widget_id: 2}}
      )

      assert_push "widget_config_data_update", %{widget_id: 2}

      membership = Castmill.Organizations.get_organizations_user(org.id, user.id)

      membership
      |> Ecto.Changeset.change(
        expires_at: DateTime.utc_now() |> DateTime.add(-60) |> DateTime.truncate(:second)
      )
      |> Repo.update!()

      Phoenix.PubSub.broadcast(
        Castmill.PubSub,
        topic,
        {:widget_config_data_update, %{organization_id: org.id, widget_id: 3}}
      )

      Phoenix.PubSub.broadcast(
        Castmill.PubSub,
        topic,
        {:new_notification, %{id: "expired", organization_id: org.id}}
      )

      refute_push "widget_config_data_update", %{widget_id: 3}, 100
      refute_push "new_notification", %{notification: %{id: "expired"}}, 100
    end

    test "broadcasts new notification to client", %{user: user, organization: org} do
      {:ok, _, _socket} =
        CastmillWeb.UserSocket
        |> socket(user.id, %{user: user})
        |> subscribe_and_join(
          CastmillWeb.NotificationsChannel,
          "notifications:#{user.id}"
        )

      notification_id = Ecto.UUID.generate()

      notification = %{
        id: notification_id,
        title_key: "test.new_notification",
        description_key: "test.description",
        type: "info",
        user_id: user.id,
        organization_id: org.id,
        read: false
      }

      # Broadcast to user's personal channel
      Phoenix.PubSub.broadcast(
        Castmill.PubSub,
        "users:#{user.id}",
        {:new_notification, notification, 1}
      )

      assert_push "new_notification", %{
        notification: %{
          id: ^notification_id,
          title_key: "test.new_notification",
          description_key: "test.description",
          type: "info",
          read: false
        },
        unread_count: 1
      }
    end

    test "pushes who performed the action", %{user: user, organization: org} do
      {:ok, _, _socket} =
        CastmillWeb.UserSocket
        |> socket(user.id, %{user: user})
        |> subscribe_and_join(
          CastmillWeb.NotificationsChannel,
          "notifications:#{user.id}"
        )

      Castmill.Notifications.Events.notify_member_removed("Bob", org.id, user.id)

      assert_push "new_notification", %{
        notification: %{actor: %{type: "user", name: "Test User"}}
      }
    end

    test "pushes organization notifications only to members who may see them", %{
      user: user,
      organization: org,
      network: network
    } do
      join = fn member ->
        {:ok, _, socket} =
          CastmillWeb.UserSocket
          |> socket(member.id, %{user: member})
          |> subscribe_and_join(CastmillWeb.NotificationsChannel, "notifications:#{member.id}")

        socket
      end

      guest = user_fixture(%{name: "Guest", network_id: network.id})
      {:ok, _} = Castmill.Organizations.add_user(org.id, guest.id, :guest)
      user_socket = join.(user)
      guest_socket = join.(guest)

      # Role-restricted alert: the admin gets it, the guest doesn't.
      Castmill.Notifications.Events.notify_device_offline_alert(
        "Lobby",
        Ecto.UUID.generate(),
        org.id
      )

      assert_push "new_notification", %{notification: %{type: "device_offline_alert"}}
      refute_push_to(guest_socket, "device_offline_alert")

      # Excluded users don't get it.
      Castmill.Notifications.Events.notify_invitation_accepted("Test User", user.id, org.id)
      Castmill.Notifications.Events.notify_member_removed("Bob", org.id)
      assert_push "new_notification", %{notification: %{type: "member_removed"}}

      refute_push_to(user_socket, "invitation_accepted")

      # Another user's notification isn't pushed to this one.
      Notifications.create_user_notification(%{
        type: "info",
        user_id: guest.id,
        organization_id: org.id
      })

      refute_push_to(user_socket, "info")
    end

    test "organization notifications carry the recipient's unread count", %{
      user: user,
      organization: org
    } do
      {:ok, _, _socket} =
        CastmillWeb.UserSocket
        |> socket(user.id, %{user: user})
        |> subscribe_and_join(CastmillWeb.NotificationsChannel, "notifications:#{user.id}")

      Notifications.create_user_notification(%{type: "info", user_id: user.id})
      assert_push "new_notification", %{unread_count: 1}

      Castmill.Notifications.Events.notify_member_removed("Bob", org.id)
      assert_push "new_notification", %{notification: %{type: "member_removed"}, unread_count: 2}
    end

    test "receives organization-wide notifications", %{user: user, organization: org} do
      {:ok, _, _socket} =
        CastmillWeb.UserSocket
        |> socket(user.id, %{user: user})
        |> subscribe_and_join(
          CastmillWeb.NotificationsChannel,
          "notifications:#{user.id}"
        )

      notification_id = Ecto.UUID.generate()

      notification = %{
        id: notification_id,
        title_key: "test.org_announcement",
        description_key: "test.important_update",
        type: "info",
        organization_id: org.id,
        read: false
      }

      # Broadcast to organization channel
      Phoenix.PubSub.broadcast(
        Castmill.PubSub,
        "organization:#{org.id}",
        {:new_notification, notification, 0}
      )

      assert_push "new_notification", %{
        notification: %{
          id: ^notification_id,
          title_key: "test.org_announcement",
          description_key: "test.important_update",
          type: "info",
          read: false
        }
      }
    end
  end

  describe "handle_info notifications_deleted" do
    test "broadcasts deleted notification ids and the updated unread count", %{user: user} do
      {:ok, notification} =
        Notifications.create_user_notification(%{
          title_key: "test.invitation",
          type: "organization_invitation",
          user_id: user.id,
          metadata: %{token: "old-token"},
          read: false
        })

      {:ok, _, _socket} =
        CastmillWeb.UserSocket
        |> socket(user.id, %{user: user})
        |> subscribe_and_join(
          CastmillWeb.NotificationsChannel,
          "notifications:#{user.id}"
        )

      deleted =
        Notifications.delete_notifications_with_token(
          "organization_invitation",
          "old-token"
        )

      Notifications.broadcast_notifications_deleted(deleted)

      assert_push "notifications_deleted", %{ids: [id], unread_count: 0}
      assert id == notification.id
    end
  end

  describe "handle_info notification_read" do
    test "broadcasts updated unread count when notification is read", %{
      user: user,
      organization: org
    } do
      {:ok, notification} =
        Notifications.create_user_notification(%{
          title_key: "test.notification",
          description_key: "test.description",
          type: "info",
          user_id: user.id,
          organization_id: org.id,
          read: false
        })

      {:ok, _, _socket} =
        CastmillWeb.UserSocket
        |> socket(user.id, %{user: user})
        |> subscribe_and_join(
          CastmillWeb.NotificationsChannel,
          "notifications:#{user.id}"
        )

      # Broadcast notification_read event
      Phoenix.PubSub.broadcast(
        Castmill.PubSub,
        "users:#{user.id}",
        {:notification_read, notification.id, 0}
      )

      assert_push "notification_read", %{id: _, unread_count: 0}
    end
  end

  describe "membership changes" do
    test "stops the organization's broadcasts when the membership ends", %{
      user: user,
      organization: org
    } do
      {:ok, _, socket} =
        CastmillWeb.UserSocket
        |> socket(user.id, %{user: user})
        |> subscribe_and_join(CastmillWeb.NotificationsChannel, "notifications:#{user.id}")

      Organizations.delete_membership(org.id, user.id)
      Organizations.broadcast_membership_ended(user.id, org.id)
      org_id = org.id
      assert_push "membership_ended", %{organization_id: ^org_id}

      # The channel no longer receives what is broadcast to the organization
      Phoenix.PubSub.broadcast(
        Castmill.PubSub,
        "organization:#{org.id}",
        {:widget_config_data_update, %{widget_id: 1, organization_id: org.id}}
      )

      refute_push "widget_config_data_update", _payload, 200
      assert Process.alive?(socket.channel_pid)
    end

    test "ignores a membership end delivered after the user rejoined", %{
      user: user,
      organization: org
    } do
      {:ok, _, _socket} =
        CastmillWeb.UserSocket
        |> socket(user.id, %{user: user})
        |> subscribe_and_join(CastmillWeb.NotificationsChannel, "notifications:#{user.id}")

      # The user is a member again (the setup membership) when the end of
      # their previous membership arrives.
      Organizations.broadcast_membership_ended(user.id, org.id)
      refute_push "membership_ended", _payload, 100

      Phoenix.PubSub.broadcast(
        Castmill.PubSub,
        "organization:#{org.id}",
        {:widget_config_data_update, %{widget_id: 1, organization_id: org.id}}
      )

      assert_push "widget_config_data_update", %{widget_id: 1}
    end

    test "subscribes to an organization the user joins", %{user: user, network: network} do
      {:ok, _, _socket} =
        CastmillWeb.UserSocket
        |> socket(user.id, %{user: user})
        |> subscribe_and_join(CastmillWeb.NotificationsChannel, "notifications:#{user.id}")

      other = organization_fixture(%{network_id: network.id})
      Organizations.broadcast_membership_started(user.id, other.id)
      refute_push "membership_started", _payload, 100

      {:ok, _} = Organizations.add_user(other.id, user.id, :member)
      Organizations.broadcast_membership_started(user.id, other.id)
      other_id = other.id
      assert_push "membership_started", %{organization_id: ^other_id}
    end

    test "tells the dashboard when the user's role changes", %{user: user, organization: org} do
      {:ok, _, _socket} =
        CastmillWeb.UserSocket
        |> socket(user.id, %{user: user})
        |> subscribe_and_join(CastmillWeb.NotificationsChannel, "notifications:#{user.id}")

      member = user_fixture(%{network_id: org.network_id})
      {:ok, _} = Organizations.add_user(org.id, member.id, :admin)
      {:ok, _} = Organizations.update_role(org.id, user.id, :editor)

      org_id = org.id
      assert_push "membership_changed", %{organization_id: ^org_id}
    end

    test "tells the dashboard when the user's network role changes", %{
      user: user,
      network: network
    } do
      {:ok, _, _socket} =
        CastmillWeb.UserSocket
        |> socket(user.id, %{user: user})
        |> subscribe_and_join(CastmillWeb.NotificationsChannel, "notifications:#{user.id}")

      admin = user_fixture(%{network_id: network.id, network_role: :admin})

      network_id = network.id
      {:ok, _} = Castmill.Networks.set_network_role(user.id, network.id, :manager, admin.id)
      assert_push "network_role_changed", %{network_id: ^network_id}

      {:ok, _} = Castmill.Networks.remove_user_from_network(user.id, network.id)
      assert_push "network_role_changed", %{network_id: ^network_id}
    end
  end

  describe "blocked users" do
    defp connect_with_token(user) do
      token =
        Phoenix.Token.sign(
          CastmillWeb.Endpoint,
          CastmillWeb.Secrets.get_dashboard_user_token_salt(),
          user.id
        )

      connect(CastmillWeb.UserSocket, %{"token" => token})
    end

    test "cannot connect with a token issued before the block", %{
      user: user,
      organization: org
    } do
      assert {:ok, _socket} = connect_with_token(user)

      {:ok, blocked} =
        user
        |> Castmill.Accounts.User.block_changeset(%{blocked_at: DateTime.utc_now()})
        |> Repo.update()

      assert {:error, %{reason: "user_blocked"}} = connect_with_token(blocked)

      {:ok, _} =
        blocked
        |> Castmill.Accounts.User.block_changeset(%{blocked_at: nil})
        |> Repo.update()

      {:ok, _} =
        org
        |> Castmill.Organizations.Organization.block_changeset(%{blocked_at: DateTime.utc_now()})
        |> Repo.update()

      assert {:error, %{reason: "organization_blocked"}} = connect_with_token(user)
    end
  end
end

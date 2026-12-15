defmodule CastmillWeb.DeviceUpdatesChannelTest do
  use CastmillWeb.ChannelCase, async: true

  alias CastmillWeb.DeviceUpdatesChannel
  alias Castmill.Organizations

  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.DevicesFixtures

  setup do
    # Create a network, organization, user, and device
    network = network_fixture()
    organization = organization_fixture(%{network_id: network.id})
    user = user_fixture(%{organization_id: organization.id})

    Organizations.add_user(organization.id, user.id, :admin)

    device = device_fixture(%{organization_id: organization.id})

    {:ok, _, socket} =
      CastmillWeb.UserSocket
      |> socket(user.id, %{user: user})
      |> subscribe_and_join(DeviceUpdatesChannel, "device_updates:" <> device.id, %{})

    %{socket: socket, user: user, device: device, organization: organization}
  end

  describe "join/3" do
    test "a delayed sweep cannot clear a reopened window", %{
      socket: socket,
      device: device,
      user: user
    } do
      assert_push "device:status", %{autorecover_until: nil}
      {:ok, reopened} = Castmill.Devices.open_recovery_window(device, user, 60)
      until = reopened.autorecover_until
      assert_push "device:status", %{autorecover_until: ^until}

      send(socket.channel_pid, %{autorecover_until: nil})
      assert_push "device:status", %{autorecover_until: ^until}
    end

    test "snapshot reconciles an opened and a closed recovery window", %{
      socket: socket,
      device: device
    } do
      until = DateTime.utc_now() |> DateTime.add(600) |> DateTime.truncate(:second)
      assert_push "device:status", %{autorecover_until: nil}

      for value <- [until, nil] do
        device.id
        |> Castmill.Devices.get_device()
        |> Ecto.Changeset.change(autorecover_until: value)
        |> Castmill.Repo.update!()

        assert {:noreply, _} = DeviceUpdatesChannel.handle_info(:push_status, socket)
        assert_push "device:status", %{device_id: id, autorecover_until: ^value}
        assert id == device.id
      end
    end

    test "forwards desired and applied orientation without changing online status", %{
      socket: socket
    } do
      DeviceUpdatesChannel.handle_info(%{orientation: 90}, socket)
      assert_push "device:status", %{orientation: 90}
      report = %{orientation: 90, status: "applied", mode: "css"}
      DeviceUpdatesChannel.handle_info(%{orientation_status: report}, socket)
      assert_push "device:status", %{orientation_status: ^report}
    end

    test "forwards a Castmill OS PC's display report from the broadcast", %{device: device} do
      report = %{"host" => "abc", "revision" => 2, "outputs" => []}

      Phoenix.PubSub.broadcast(Castmill.PubSub, "device_updates:#{device.id}", %{
        displays_report: report
      })

      assert_push "device:status", %{displays_report: ^report, device_id: device_id}
      assert device_id == device.id
    end

    test "forwards updated player info and capabilities", %{socket: socket} do
      info = %{"capabilities" => %{"orientation" => true}}
      DeviceUpdatesChannel.handle_info(%{info: info}, socket)
      assert_push "device:status", %{info: ^info}
    end

    test "authorizes user by role and joins the channel", %{
      socket: socket,
      device: device
    } do
      # Join the channel
      {:ok, socket} = DeviceUpdatesChannel.join("device_updates:" <> device.id, %{}, socket)

      assert socket.assigns.device_id == device.id
    end

    test "authorizes user by access and joins the channel", %{
      socket: socket,
      user: user,
      device: device,
      organization: organization
    } do
      {:ok, _} = Organizations.add_user(organization.id, user_fixture().id, :admin)
      Organizations.update_role(organization.id, user.id, :member)
      Organizations.give_access(organization.id, user.id, "devices", "read")

      # Join the channel
      {:ok, socket} = DeviceUpdatesChannel.join("device_updates:" <> device.id, %{}, socket)

      assert socket.assigns.device_id == device.id
    end

    test "returns unauthorized error if the user is not authorized", %{
      socket: socket,
      user: user,
      device: device,
      organization: organization
    } do
      # device_id = "unauthorized_device_id"

      {:ok, _} = Organizations.add_user(organization.id, user_fixture().id, :admin)
      Organizations.update_role(organization.id, user.id, :member)

      # Attempt to join the channel
      assert {:error, %{reason: "unauthorized"}} ==
               DeviceUpdatesChannel.join("device_updates:" <> device.id, %{}, socket)
    end

    test "returns unauthorized error if the device does not exist", %{
      socket: socket
    } do
      device_id = "unauthorized_device_id"

      # Attempt to join the channel
      assert {:error, %{reason: "unauthorized"}} ==
               DeviceUpdatesChannel.join("device_updates:" <> device_id, %{}, socket)
    end
  end

  describe "status on join" do
    test "sends the current status to the dashboard that joins", %{socket: socket, device: device} do
      {:ok, last_online} = Castmill.Devices.mark_online(device.id, "127.0.0.1")
      device_id = device.id

      {:ok, _, _} =
        subscribe_and_join(socket, DeviceUpdatesChannel, "device_updates:#{device_id}")

      assert_push "device:status", %{
        device_id: ^device_id,
        online: true,
        last_online: ^last_online
      }
    end

    test "reports a device without a recent heartbeat as offline", %{
      socket: socket,
      device: device
    } do
      stale = DateTime.add(DateTime.utc_now(), -300, :second) |> DateTime.truncate(:second)
      {:ok, _} = Castmill.Devices.update_device(device, %{online: true, last_online: stale})
      device_id = device.id

      {:ok, _, _} =
        subscribe_and_join(socket, DeviceUpdatesChannel, "device_updates:#{device_id}")

      assert_push "device:status", %{device_id: ^device_id, online: false}
    end
  end

  describe "handle_info/2" do
    test "an already joined socket stops forwarding when membership expires", %{
      socket: socket,
      user: user,
      organization: org
    } do
      membership = Organizations.get_organizations_user(org.id, user.id)

      membership
      |> Ecto.Changeset.change(
        expires_at: DateTime.utc_now() |> DateTime.add(-60) |> DateTime.truncate(:second)
      )
      |> Castmill.Repo.update!()

      assert {:stop, :normal, _} =
               DeviceUpdatesChannel.handle_info(%{orientation: 90}, socket)

      refute_push "device:status", %{orientation: 90}
    end

    test "broadcasts that the device is online", %{socket: socket, device: device} do
      last_online = DateTime.utc_now()
      # Send the information to the channel
      DeviceUpdatesChannel.handle_info(
        %{online: true, last_online: last_online},
        socket
      )

      # Directly compare device_id without invoking functions within the pattern
      expected_payload = %{
        device_id: device.id,
        online: true,
        last_online: last_online
      }

      assert_push("device:status", ^expected_payload)
    end

    test "broadcasts that the device is offline", %{socket: socket, device: device} do
      last_online = DateTime.utc_now()

      DeviceUpdatesChannel.handle_info(
        %{online: false, last_online: last_online},
        socket
      )

      expected_payload = %{
        device_id: device.id,
        online: false,
        last_online: last_online,
        orientation_status: nil
      }

      assert_push("device:status", ^expected_payload)
    end
  end

  describe "orientation confirmation recovery" do
    setup %{device: device} do
      {:ok, device} =
        Castmill.Devices.update_device(device, %{
          orientation: 90,
          info: %{"capabilities" => %{"orientation" => true}}
        })

      Phoenix.PubSub.subscribe(Castmill.PubSub, "devices:#{device.id}")
      %{device: device}
    end

    test "requests a fresh acknowledgement when a dashboard joins an online player", %{
      socket: socket,
      device: device
    } do
      {:ok, _} = Castmill.Devices.mark_online(device.id, "127.0.0.1")
      {:ok, joined} = DeviceUpdatesChannel.join("device_updates:#{device.id}", %{}, socket)

      # As on a real join: the current status first, then the orientation.
      assert_receive :push_status
      assert {:noreply, joined} = DeviceUpdatesChannel.handle_info(:push_status, joined)
      assert joined.assigns.online
      assert_receive :sync_orientation
      assert {:noreply, _} = DeviceUpdatesChannel.handle_info(:sync_orientation, joined)
      assert_receive %{event: "orientation_updated", orientation: 90}
      refute_push "device:status", %{orientation_status: %{status: "applied"}}
    end

    test "requests the saved offline orientation when the player comes online", %{
      socket: socket,
      device: device
    } do
      {:noreply, socket} = DeviceUpdatesChannel.handle_info(%{online: false}, socket)
      {:ok, _} = Castmill.Devices.update_device(device, %{orientation: 270})

      # The online broadcast can arrive before mark_online finishes its database update.
      assert {:noreply, _} = DeviceUpdatesChannel.handle_info(%{online: true}, socket)
      assert_receive %{event: "orientation_updated", orientation: 270}
      assert_push "device:status", %{online: true}
    end

    test "clears matching reports on disconnect and requests fresh confirmation at the same angle",
         %{
           socket: socket,
           device: device
         } do
      for status <- ["applied", "error"] do
        report = %{orientation: 90, status: status, mode: "css"}

        {:noreply, confirmed} =
          DeviceUpdatesChannel.handle_info(%{orientation_status: report}, socket)

        assert_push "device:status", %{orientation_status: ^report}

        {:noreply, offline} = DeviceUpdatesChannel.handle_info(%{online: false}, confirmed)
        device_id = device.id

        assert_push "device:status", %{
          device_id: ^device_id,
          online: false,
          orientation_status: nil
        }

        assert offline.assigns.orientation_status == nil
        {:noreply, reconnected} = DeviceUpdatesChannel.handle_info(%{online: true}, offline)
        assert_push "device:status", %{online: true}
        assert reconnected.assigns.orientation_status == nil
        assert_receive %{event: "orientation_updated", orientation: 90}

        fresh_report = %{report | status: "applied"}
        DeviceUpdatesChannel.handle_info(%{orientation_status: fresh_report}, reconnected)
        assert_push "device:status", %{orientation_status: ^fresh_report}
      end
    end

    test "delivers the reconnect acknowledgement through both live channels", %{device: device} do
      {:ok, _} = Castmill.Devices.update_device(device, %{orientation: 270})

      {:ok, %{orientation: 270}, player_socket} =
        CastmillWeb.DeviceSocket
        |> socket(device.id, %{
          device_ip: "127.0.0.1"
        })
        |> subscribe_and_join(CastmillWeb.DevicesChannel, "devices:#{device.id}", %{
          "token" => device.token
        })

      # A request sent during player join can precede its PubSub subscription.
      push(player_socket, "heartbeat", %{})
      assert_push "orientation_updated", %{orientation: 270}

      ref =
        push(player_socket, "orientation:report", %{
          "orientation" => 270,
          "status" => "applied",
          "mode" => "css"
        })

      assert_reply ref, :ok

      assert_push "device:status", %{
        orientation_status: %{orientation: 270, status: "applied", mode: "css"}
      }
    end

    test "retries missed reports, but stops after matching applied or error reports", %{
      socket: socket
    } do
      for status <- ["applied", "error"] do
        {:noreply, socket} = DeviceUpdatesChannel.handle_info(%{online: false}, socket)
        {:noreply, socket} = DeviceUpdatesChannel.handle_info(%{online: true}, socket)
        assert_receive %{event: "orientation_updated", orientation: 90}

        {:noreply, socket} = DeviceUpdatesChannel.handle_info(%{online: true}, socket)
        assert_receive %{event: "orientation_updated", orientation: 90}

        obsolete = %{orientation: 0, status: "applied", mode: "css"}

        {:noreply, socket} =
          DeviceUpdatesChannel.handle_info(%{orientation_status: obsolete}, socket)

        {:noreply, socket} = DeviceUpdatesChannel.handle_info(%{online: true}, socket)
        assert_receive %{event: "orientation_updated", orientation: 90}

        report = %{orientation: 90, status: status, mode: "css"}

        {:noreply, socket} =
          DeviceUpdatesChannel.handle_info(%{orientation_status: report}, socket)

        assert_push "device:status", %{orientation_status: ^report}
        DeviceUpdatesChannel.handle_info(%{online: true}, socket)
        refute_receive %{event: "orientation_updated"}
      end
    end

    test "requests confirmation again after the desired orientation changes", %{
      socket: socket,
      device: device
    } do
      {:noreply, socket} = DeviceUpdatesChannel.handle_info(%{online: true}, socket)
      assert_receive %{event: "orientation_updated", orientation: 90}
      report = %{orientation: 90, status: "applied", mode: "css"}

      {:noreply, socket} =
        DeviceUpdatesChannel.handle_info(%{orientation_status: report}, socket)

      {:ok, _} = Castmill.Devices.update_device(device, %{orientation: 180})
      {:noreply, socket} = DeviceUpdatesChannel.handle_info(%{orientation: 180}, socket)
      DeviceUpdatesChannel.handle_info(%{online: true}, socket)
      assert_receive %{event: "orientation_updated", orientation: 180}
    end

    test "does not request application from offline or unsupported players", %{
      socket: socket,
      device: device
    } do
      DeviceUpdatesChannel.handle_info(:sync_orientation, socket)
      refute_receive %{event: "orientation_updated"}

      {:ok, device} = Castmill.Devices.update_device(device, %{info: %{}})
      {:noreply, socket} = DeviceUpdatesChannel.handle_info(%{online: true}, socket)
      refute_receive %{event: "orientation_updated"}

      info = %{"capabilities" => %{"orientation" => true}}
      {:ok, _} = Castmill.Devices.update_device(device, %{info: info})
      DeviceUpdatesChannel.handle_info(%{info: info}, socket)
      assert_receive %{event: "orientation_updated", orientation: 90}
    end
  end
end

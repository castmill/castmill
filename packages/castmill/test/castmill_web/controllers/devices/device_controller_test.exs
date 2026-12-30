defmodule CastmillWeb.DeviceControllerTest do
  use CastmillWeb.ConnCase, async: true

  alias Castmill.Organizations

  import Castmill.AccountsFixtures
  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.DevicesFixtures
  import Castmill.ChannelsFixtures
  import Castmill.PlaylistsFixtures

  defp run_request_with_device_response(request_fun, response) do
    task = Task.async(request_fun)
    send(task.pid, {:device_response, response})
    Task.await(task)
  end

  @moduletag :e2e
  @moduletag :device_controller

  setup %{conn: conn} do
    # Create network, organization, user
    network = network_fixture()
    organization = organization_fixture(%{network_id: network.id})
    user = user_fixture(%{organization_id: organization.id})

    # Set user as admin
    {:ok, _} = Organizations.set_user_role(organization.id, user.id, :admin)

    # Create an access token for the user
    access_token =
      access_token_fixture(%{
        secret: "testuser:testpass:#{System.unique_integer([:positive])}",
        user_id: user.id,
        is_root: false
      })

    # Build an authenticated conn
    conn =
      conn
      |> put_req_header("accept", "application/json")
      |> put_req_header("authorization", "Bearer #{access_token.secret}")

    {:ok, conn: conn, user: user, organization: organization}
  end

  test "history works offline, restricts ranges and requires device read access", %{
    conn: conn,
    organization: org
  } do
    device = device_fixture(%{organization_id: org.id})
    path = "/dashboard/devices/#{device.id}/telemetry/history"

    assert %{"activity" => [%{"state" => "unknown"}], "trends" => %{}, "connectionOnly" => true} =
             conn |> get(path <> "?range=30d") |> json_response(200)

    assert %{"error" => "invalid_range"} =
             conn |> get(path <> "?range=365d") |> json_response(400)

    other = organization_fixture(%{network_id: network_fixture().id})
    foreign = device_fixture(%{organization_id: other.id})
    assert conn |> get("/dashboard/devices/#{foreign.id}/telemetry/history") |> json_response(403)
  end

  describe "show as device" do
    test "returns the device's current identity", %{organization: organization} do
      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "show-hw-id", pincode: "show1234"})

      {:ok, {device, token}} =
        Castmill.Devices.register_device(organization.id, devices_registration.pincode, %{
          name: "Current Device Name"
        })

      conn =
        build_conn()
        |> put_req_header("accept", "application/json")
        |> put_req_header("authorization", Enum.join(["Bearer", token], " "))
        |> get("/devices/#{device.id}")

      assert json_response(conn, 200) == %{
               "data" => %{
                 "id" => device.id,
                 "name" => "Current Device Name"
               }
             }
    end
  end

  describe "info as device" do
    test "stores the player metadata", %{organization: organization} do
      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "info-hw-id", pincode: "info1234"})

      {:ok, {device, token}} =
        Castmill.Devices.register_device(organization.id, devices_registration.pincode, %{
          name: "Info Device"
        })

      info = %{
        "appType" => "Electron",
        "appVersion" => "1.2.3",
        "appCommit" => "abcd1234",
        "appPlatform" => "linux-x64",
        "os" => "Linux",
        "hardware" => "x86_64",
        "userAgent" => "Castmill Player"
      }

      conn =
        build_conn()
        |> put_req_header("accept", "application/json")
        |> put_req_header("authorization", Enum.join(["Bearer", token], " "))
        |> post("/devices/#{device.id}/info", %{"info" => info})

      assert response(conn, 204)
      stored = Castmill.Devices.get_device(device.id)
      assert stored.info == info
      assert stored.version == "1.2.3"
    end

    test "keeps the version when the player reports none", %{organization: organization} do
      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "no-version-hw-id", pincode: "nover123"})

      {:ok, {device, token}} =
        Castmill.Devices.register_device(organization.id, devices_registration.pincode, %{
          name: "No Version Device"
        })

      conn =
        build_conn()
        |> put_req_header("accept", "application/json")
        |> put_req_header("authorization", Enum.join(["Bearer", token], " "))
        |> post("/devices/#{device.id}/info", %{"info" => %{"appType" => "Electron"}})

      assert response(conn, 204)
      assert Castmill.Devices.get_device(device.id).version == device.version
    end

    test "stores player capabilities", %{organization: organization} do
      {:ok, devices_registration} =
        device_registration_fixture(%{
          hardware_id: "capabilities-hw-id",
          pincode: "capabilities1234"
        })

      {:ok, {device, token}} =
        Castmill.Devices.register_device(organization.id, devices_registration.pincode, %{
          name: "Capabilities Device"
        })

      info = %{
        "appType" => "WebOS",
        "appVersion" => "1.2.3",
        "os" => "WebOS",
        "hardware" => "LG",
        "userAgent" => "Castmill Player",
        "capabilities" => %{
          "restart" => true,
          "quit" => false,
          "reboot" => true,
          "shutdown" => true,
          "update" => true,
          "updateFirmware" => true,
          "orientation" => true,
          "remote_management" => true,
          "display_outputs" => 2,
          "gpu" => true,
          "css_hardware" => true,
          "max_videos" => 4
        }
      }

      Phoenix.PubSub.subscribe(Castmill.PubSub, "device_updates:#{device.id}")

      conn =
        build_conn()
        |> put_req_header("accept", "application/json")
        |> put_req_header("authorization", Enum.join(["Bearer", token], " "))
        |> post("/devices/#{device.id}/info", %{"info" => info})

      assert response(conn, 204)
      assert Castmill.Devices.get_device(device.id).info == info
      assert_receive %{info: ^info}
    end

    test "stores hardware details", %{organization: organization} do
      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "hardware-hw-id", pincode: "hardw123"})

      {:ok, {device, token}} =
        Castmill.Devices.register_device(organization.id, devices_registration.pincode, %{
          name: "Hardware Device"
        })

      info = %{
        "appType" => "Castmill OS",
        "appVersion" => "0.2.0",
        "os" => "Castmill OS 0.2.0",
        "hardware" => "Intel NUC",
        "userAgent" => "Castmill Player",
        "cpu" => "Intel N100 (4 cores)",
        "memory" => "8 GB",
        "gpu" => "Mesa Intel(R) Graphics (ADL-N)",
        "graphicsAcceleration" => "hardware",
        "videoDecoding" => ["H.264", "HEVC", "VP9", "AV1"],
        "display" => "HDMI-A-1, 3840 × 2160, 60 Hz"
      }

      conn =
        build_conn()
        |> put_req_header("accept", "application/json")
        |> put_req_header("authorization", Enum.join(["Bearer", token], " "))
        |> post("/devices/#{device.id}/info", %{"info" => info})

      assert response(conn, 204)
      assert Castmill.Devices.get_device(device.id).info == info
    end

    test "drops unknown and invalid player metadata, keeping the rest", %{
      organization: organization
    } do
      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "invalid-info-hw-id", pincode: "info5678"})

      {:ok, {device, token}} =
        Castmill.Devices.register_device(organization.id, devices_registration.pincode, %{
          name: "Invalid Info Device"
        })

      post_info = fn info ->
        build_conn()
        |> put_req_header("accept", "application/json")
        |> put_req_header("authorization", Enum.join(["Bearer", token], " "))
        |> post("/devices/#{device.id}/info", %{"info" => info})
      end

      assert response(post_info.("invalid"), 400)
      assert Castmill.Devices.get_device(device.id).info == nil

      info = %{
        "appType" => "WebOS",
        # A newer player may send metadata this server doesn't know yet.
        "unknown" => "value",
        "os" => %{"nested" => "value"},
        "userAgent" => String.duplicate("a", 1025),
        "graphicsAcceleration" => "fast",
        "videoDecoding" => List.duplicate("H.264", 17),
        "capabilities" => %{
          "reboot" => true,
          "updateFirmware" => "true",
          "unknown" => true,
          "max_videos" => -1,
          "display_outputs" => 65,
          "gpu" => "yes",
          "css_hardware" => false,
          "automation_actions" => [1]
        }
      }

      assert response(post_info.(info), 204)

      assert Castmill.Devices.get_device(device.id).info == %{
               "appType" => "WebOS",
               "capabilities" => %{"reboot" => true, "css_hardware" => false}
             }

      # Capabilities that are not a map are dropped too.
      assert response(post_info.(%{"appType" => "WebOS", "capabilities" => "all"}), 204)
      assert Castmill.Devices.get_device(device.id).info == %{"appType" => "WebOS"}
    end
  end

  describe "timer acknowledgements" do
    test "direct alarms replace an empty schedule until an explicit clear", %{
      conn: conn,
      organization: org
    } do
      device = device_fixture(%{organization_id: org.id})
      path = "/dashboard/devices/#{device.id}"
      {:ok, _} = Castmill.Devices.set_device_schedule(device.id, [])
      alarms = %{"on" => [], "off" => [%{"hours" => 18, "minutes" => 15, "weekDays" => ["ALL"]}]}

      response =
        run_request_with_device_response(fn -> post(conn, path <> "/timers", alarms) end, %{
          success: true
        })

      assert %{"success" => true} = json_response(response, 200)
      assert 400 == post(conn, path <> "/timers", %{"on" => [%{}], "off" => []}).status

      assert %{"direct_timers" => true, "timers" => ^alarms} =
               get(conn, path <> "/schedule") |> json_response(200)

      {:ok, _} = Castmill.Devices.set_device_schedule(device.id, [])

      assert %{"direct_timers" => false, "timers" => %{"on" => [], "off" => []}} =
               get(conn, path <> "/schedule") |> json_response(200)
    end

    test "saving the schedule is not confirmation that the device applied it", %{
      conn: conn,
      organization: org
    } do
      device = device_fixture(%{organization_id: org.id})
      path = "/dashboard/devices/#{device.id}/schedule"

      for success <- [false, true] do
        response =
          run_request_with_device_response(
            fn -> put(conn, path, %{"entries" => []}) end,
            %{success: success}
          )

        assert %{"success" => true, "timers_sent" => ^success, "timers_pending" => false} =
                 json_response(response, 200)
      end
    end

    test "both timer endpoints wait for the actual result after receipt", %{
      conn: conn,
      organization: org
    } do
      device = device_fixture(%{organization_id: org.id})
      Phoenix.PubSub.subscribe(Castmill.PubSub, "devices:#{device.id}")
      path = "/dashboard/devices/#{device.id}"
      schedule = Task.async(fn -> put(conn, path <> "/schedule", %{"entries" => []}) end)
      direct = Task.async(fn -> post(conn, path <> "/timers", %{"on" => [], "off" => []}) end)

      for _ <- 1..2 do
        assert_receive %{set: "timers", payload: %{opts: %{ack_receipt: true, ref: ref}}}, 2_000
        pid = ref |> Base.url_decode64!() |> :erlang.binary_to_term([:safe])
        send(pid, :timers_received)
        Process.send_after(pid, {:device_response, %{success: false}}, 5_100)
      end

      assert %{"timers_sent" => false, "timers_pending" => false} =
               schedule |> Task.await(8_000) |> json_response(200)

      assert %{"success" => false} = direct |> Task.await(8_000) |> json_response(200)
    end
  end

  describe "schedule as device" do
    test "returns authoritative empty timers for an always-on schedule", %{
      organization: organization
    } do
      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "schedule-hw-id", pincode: "sched123"})

      {:ok, {device, token}} =
        Castmill.Devices.register_device(organization.id, devices_registration.pincode, %{
          name: "Schedule Device"
        })

      {:ok, _device} = Castmill.Devices.set_device_schedule(device.id, [])

      conn =
        build_conn()
        |> put_req_header("accept", "application/json")
        |> put_req_header("authorization", Enum.join(["Bearer", token], " "))
        |> get("/devices/#{device.id}/schedule")

      assert %{
               "entries" => [],
               "timers" => %{"on" => [], "off" => []}
             } = json_response(conn, 200)
    end
  end

  describe "get_channels as admin" do
    @describetag device_controller: true

    test "admin can get device channels", %{
      conn: conn,
      organization: organization
    } do
      # Create a device registration and register a device
      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "test-hw-id", pincode: "123456"})

      {:ok, {device, _token}} =
        Castmill.Devices.register_device(organization.id, devices_registration.pincode, %{
          name: "Test Device"
        })

      # Create a channel and add it to the device
      channel = channel_fixture(%{organization_id: organization.id, timezone: "UTC"})
      Castmill.Devices.add_channel(device.id, channel.id)

      # Make request to get device channels
      conn = get(conn, "/dashboard/devices/#{device.id}/channels")

      # Should return 200 OK for admin
      assert json_response(conn, 200)
      response = json_response(conn, 200)
      assert Map.has_key?(response, "data")
      assert is_list(response["data"])
      assert length(response["data"]) == 1

      # The dashboard also gets what the channel plays and who uses it.
      assert [%{"device_count" => 1, "scheduled" => false} = listed] = response["data"]
      assert Map.has_key?(listed, "current_playlist_name")
      assert Map.has_key?(listed, "default_playlist_name")
    end
  end

  describe "add_channel as admin" do
    @describetag device_controller: true

    test "admin can add channel to device", %{
      conn: conn,
      organization: organization
    } do
      # Create a device
      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "test-hw-id-2", pincode: "123457"})

      {:ok, {device, _token}} =
        Castmill.Devices.register_device(organization.id, devices_registration.pincode, %{
          name: "Test Device 2"
        })

      # Create a channel
      channel = channel_fixture(%{organization_id: organization.id, timezone: "UTC"})

      # Make request to add channel to device
      conn =
        post(conn, "/dashboard/devices/#{device.id}/channels", %{
          "channel_id" => channel.id
        })

      # Should return 200 OK for admin
      assert response(conn, 200)
    end
  end

  describe "remove_channel as admin" do
    @describetag device_controller: true

    test "admin can remove channel from device", %{
      conn: conn,
      organization: organization
    } do
      # Create a device
      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "test-hw-id-3", pincode: "123458"})

      {:ok, {device, _token}} =
        Castmill.Devices.register_device(organization.id, devices_registration.pincode, %{
          name: "Test Device 3"
        })

      # Create two channels and add them to the device (need at least 2 to be able to remove one)
      channel1 = channel_fixture(%{organization_id: organization.id, timezone: "UTC"})

      channel2 =
        channel_fixture(%{organization_id: organization.id, timezone: "America/New_York"})

      Castmill.Devices.add_channel(device.id, channel1.id)
      Castmill.Devices.add_channel(device.id, channel2.id)

      # Make request to remove channel from device
      conn = delete(conn, "/dashboard/devices/#{device.id}/channels/#{channel1.id}")

      # Should return 200 OK for admin
      assert json_response(conn, 200)
    end
  end

  describe "manager role authorization" do
    @describetag device_controller: true

    test "manager can view and manage device channels", %{organization: organization} do
      # Create a manager user
      manager_user = user_fixture(%{organization_id: organization.id, email: "manager@test.com"})
      {:ok, _} = Organizations.set_user_role(organization.id, manager_user.id, :manager)

      # Create access token for manager
      manager_token =
        access_token_fixture(%{
          secret: "manager:testpass",
          user_id: manager_user.id,
          is_root: false
        })

      # Build authenticated conn for manager
      manager_conn =
        build_conn()
        |> put_req_header("accept", "application/json")
        |> put_req_header("authorization", "Bearer #{manager_token.secret}")

      # Create a device
      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "test-hw-id-mgr-1", pincode: "123461"})

      {:ok, {device, _token}} =
        Castmill.Devices.register_device(organization.id, devices_registration.pincode, %{
          name: "Test Device Manager"
        })

      # Create channels
      channel1 = channel_fixture(%{organization_id: organization.id, timezone: "UTC"})
      channel2 = channel_fixture(%{organization_id: organization.id, timezone: "Europe/London"})
      Castmill.Devices.add_channel(device.id, channel1.id)

      # Manager should be able to view channels (show permission)
      conn = get(manager_conn, "/dashboard/devices/#{device.id}/channels")
      assert json_response(conn, 200)

      # Manager should be able to add channels (update permission)
      conn =
        post(manager_conn, "/dashboard/devices/#{device.id}/channels", %{
          "channel_id" => channel2.id
        })

      assert response(conn, 200)

      # Manager should be able to remove channels (update permission)
      conn = delete(manager_conn, "/dashboard/devices/#{device.id}/channels/#{channel1.id}")
      assert json_response(conn, 200)
    end
  end

  describe "member role authorization" do
    @describetag device_controller: true

    test "member can view and manage device channels", %{organization: organization} do
      # Create a member user
      member_user = user_fixture(%{organization_id: organization.id, email: "member@test.com"})
      {:ok, _} = Organizations.set_user_role(organization.id, member_user.id, :member)

      # Create access token for member
      member_token =
        access_token_fixture(%{
          secret: "member:testpass",
          user_id: member_user.id,
          is_root: false
        })

      # Build authenticated conn for member
      member_conn =
        build_conn()
        |> put_req_header("accept", "application/json")
        |> put_req_header("authorization", "Bearer #{member_token.secret}")

      # Create a device
      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "test-hw-id-4", pincode: "123459"})

      {:ok, {device, _token}} =
        Castmill.Devices.register_device(organization.id, devices_registration.pincode, %{
          name: "Test Device 4"
        })

      # Create channels
      channel1 = channel_fixture(%{organization_id: organization.id, timezone: "UTC"})
      channel2 = channel_fixture(%{organization_id: organization.id, timezone: "Europe/London"})
      Castmill.Devices.add_channel(device.id, channel1.id)

      # Member should be able to view channels (show permission)
      conn = get(member_conn, "/dashboard/devices/#{device.id}/channels")
      assert json_response(conn, 200)

      # Member should be able to add channels (update permission)
      conn =
        post(member_conn, "/dashboard/devices/#{device.id}/channels", %{
          "channel_id" => channel2.id
        })

      assert response(conn, 200)

      # Member should be able to remove channels (update permission)
      conn = delete(member_conn, "/dashboard/devices/#{device.id}/channels/#{channel1.id}")
      assert json_response(conn, 200)
    end
  end

  describe "device_manager role authorization" do
    @describetag device_controller: true

    test "device_manager can view and manage device channels", %{organization: organization} do
      # Create a device_manager user
      device_mgr_user =
        user_fixture(%{organization_id: organization.id, email: "device_mgr@test.com"})

      {:ok, _} =
        Organizations.set_user_role(organization.id, device_mgr_user.id, :device_manager)

      # Create access token for device_manager
      device_mgr_token =
        access_token_fixture(%{
          secret: "device_mgr:testpass",
          user_id: device_mgr_user.id,
          is_root: false
        })

      # Build authenticated conn for device_manager
      device_mgr_conn =
        build_conn()
        |> put_req_header("accept", "application/json")
        |> put_req_header("authorization", "Bearer #{device_mgr_token.secret}")

      # Create a device
      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "test-hw-id-dm-1", pincode: "123462"})

      {:ok, {device, _token}} =
        Castmill.Devices.register_device(organization.id, devices_registration.pincode, %{
          name: "Test Device DM"
        })

      # Create channels
      channel1 = channel_fixture(%{organization_id: organization.id, timezone: "UTC"})
      channel2 = channel_fixture(%{organization_id: organization.id, timezone: "Europe/London"})
      Castmill.Devices.add_channel(device.id, channel1.id)

      # Device Manager should be able to view channels (show permission)
      conn = get(device_mgr_conn, "/dashboard/devices/#{device.id}/channels")
      assert json_response(conn, 200)

      # Device Manager should be able to add channels (update permission)
      conn =
        post(device_mgr_conn, "/dashboard/devices/#{device.id}/channels", %{
          "channel_id" => channel2.id
        })

      assert response(conn, 200)

      # Device Manager should be able to remove channels (update permission)
      conn = delete(device_mgr_conn, "/dashboard/devices/#{device.id}/channels/#{channel1.id}")
      assert json_response(conn, 200)
    end
  end

  describe "editor role authorization" do
    @describetag device_controller: true

    test "editor can view but not modify device channels", %{organization: organization} do
      # Create an editor user
      editor_user = user_fixture(%{organization_id: organization.id, email: "editor@test.com"})
      {:ok, _} = Organizations.set_user_role(organization.id, editor_user.id, :editor)

      # Create access token for editor
      editor_token =
        access_token_fixture(%{
          secret: "editor:testpass",
          user_id: editor_user.id,
          is_root: false
        })

      # Build authenticated conn for editor
      editor_conn =
        build_conn()
        |> put_req_header("accept", "application/json")
        |> put_req_header("authorization", "Bearer #{editor_token.secret}")

      # Create a device
      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "test-hw-id-editor-1", pincode: "123463"})

      {:ok, {device, _token}} =
        Castmill.Devices.register_device(organization.id, devices_registration.pincode, %{
          name: "Test Device Editor"
        })

      # Create channels
      channel1 = channel_fixture(%{organization_id: organization.id, timezone: "UTC"})
      channel2 = channel_fixture(%{organization_id: organization.id, timezone: "Europe/London"})
      Castmill.Devices.add_channel(device.id, channel1.id)
      Castmill.Devices.add_channel(device.id, channel2.id)

      # Editor should be able to view channels (show permission)
      conn = get(editor_conn, "/dashboard/devices/#{device.id}/channels")
      assert json_response(conn, 200)

      # Editor should NOT be able to add channels (no update permission)
      channel3 = channel_fixture(%{organization_id: organization.id, timezone: "Asia/Tokyo"})

      conn =
        post(editor_conn, "/dashboard/devices/#{device.id}/channels", %{
          "channel_id" => channel3.id
        })

      assert json_response(conn, 403)

      # Editor should NOT be able to remove channels (no update permission)
      conn = delete(editor_conn, "/dashboard/devices/#{device.id}/channels/#{channel1.id}")
      assert json_response(conn, 403)
    end
  end

  describe "publisher role authorization" do
    @describetag device_controller: true

    test "publisher can view but not modify device channels", %{organization: organization} do
      # Create a publisher user
      publisher_user =
        user_fixture(%{organization_id: organization.id, email: "publisher@test.com"})

      {:ok, _} = Organizations.set_user_role(organization.id, publisher_user.id, :publisher)

      # Create access token for publisher
      publisher_token =
        access_token_fixture(%{
          secret: "publisher:testpass:#{System.unique_integer([:positive])}",
          user_id: publisher_user.id,
          is_root: false
        })

      # Build authenticated conn for publisher
      publisher_conn =
        build_conn()
        |> put_req_header("accept", "application/json")
        |> put_req_header("authorization", "Bearer #{publisher_token.secret}")

      # Create a device
      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "test-hw-id-pub-1", pincode: "123464"})

      {:ok, {device, _token}} =
        Castmill.Devices.register_device(organization.id, devices_registration.pincode, %{
          name: "Test Device Publisher"
        })

      # Create channels
      channel1 = channel_fixture(%{organization_id: organization.id, timezone: "UTC"})
      channel2 = channel_fixture(%{organization_id: organization.id, timezone: "Europe/London"})
      Castmill.Devices.add_channel(device.id, channel1.id)
      Castmill.Devices.add_channel(device.id, channel2.id)

      # Publisher should be able to view channels (show permission)
      conn = get(publisher_conn, "/dashboard/devices/#{device.id}/channels")
      assert json_response(conn, 200)

      # Publisher should NOT be able to add channels (no update permission)
      channel3 = channel_fixture(%{organization_id: organization.id, timezone: "Asia/Tokyo"})

      conn =
        post(publisher_conn, "/dashboard/devices/#{device.id}/channels", %{
          "channel_id" => channel3.id
        })

      assert json_response(conn, 403)

      # Publisher should NOT be able to remove channels (no update permission)
      conn = delete(publisher_conn, "/dashboard/devices/#{device.id}/channels/#{channel1.id}")
      assert json_response(conn, 403)
    end
  end

  describe "guest role authorization" do
    @describetag device_controller: true

    test "guest can view but not modify device channels", %{organization: organization} do
      # Create a guest user
      guest_user = user_fixture(%{organization_id: organization.id, email: "guest@test.com"})
      {:ok, _} = Organizations.set_user_role(organization.id, guest_user.id, :guest)

      # Create access token for guest
      guest_token =
        access_token_fixture(%{
          secret: "guest:testpass",
          user_id: guest_user.id,
          is_root: false
        })

      # Build authenticated conn for guest
      guest_conn =
        build_conn()
        |> put_req_header("accept", "application/json")
        |> put_req_header("authorization", "Bearer #{guest_token.secret}")

      # Create a device
      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "test-hw-id-5", pincode: "123460"})

      {:ok, {device, _token}} =
        Castmill.Devices.register_device(organization.id, devices_registration.pincode, %{
          name: "Test Device 5"
        })

      # Create channels
      channel1 = channel_fixture(%{organization_id: organization.id, timezone: "UTC"})
      channel2 = channel_fixture(%{organization_id: organization.id, timezone: "Europe/London"})
      Castmill.Devices.add_channel(device.id, channel1.id)
      Castmill.Devices.add_channel(device.id, channel2.id)

      # Guest should be able to view channels (show permission)
      conn = get(guest_conn, "/dashboard/devices/#{device.id}/channels")
      assert json_response(conn, 200)

      # Guest should NOT be able to add channels (no update permission)
      channel3 = channel_fixture(%{organization_id: organization.id, timezone: "Asia/Tokyo"})

      conn =
        post(guest_conn, "/dashboard/devices/#{device.id}/channels", %{
          "channel_id" => channel3.id
        })

      assert json_response(conn, 403)

      # Guest should NOT be able to remove channels (no update permission)
      conn = delete(guest_conn, "/dashboard/devices/#{device.id}/channels/#{channel1.id}")
      assert json_response(conn, 403)
    end
  end

  describe "get_playlist authorization (device preview)" do
    @describetag device_controller: true

    test "admin can get playlist assigned to device via channel entry", %{
      conn: conn,
      organization: organization
    } do
      # Create a device
      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "preview-hw-1", pincode: "preview1"})

      {:ok, {device, _token}} =
        Castmill.Devices.register_device(organization.id, devices_registration.pincode, %{
          name: "Preview Test Device"
        })

      # Create a playlist and channel
      playlist = playlist_fixture(%{organization_id: organization.id, name: "Test Playlist"})
      channel = channel_fixture(%{organization_id: organization.id, timezone: "UTC"})

      # Add playlist to channel via channel entry
      entry_attrs = %{
        "name" => "scheduled entry",
        "start" => DateTime.to_unix(~U[2025-01-01 10:00:00Z]),
        "end" => DateTime.to_unix(~U[2025-12-31 23:59:59Z]),
        "playlist_id" => playlist.id
      }

      {:ok, _entry} = Castmill.Resources.add_channel_entry(channel.id, entry_attrs)

      # Assign channel to device
      Castmill.Devices.add_channel(device.id, channel.id)

      # Admin should be able to get the playlist
      conn = get(conn, "/dashboard/devices/#{device.id}/playlists/#{playlist.id}")
      assert json_response(conn, 200)
      response = json_response(conn, 200)
      assert response["name"] == "Test Playlist"
    end

    test "admin can get default playlist assigned to device", %{
      conn: conn,
      organization: organization
    } do
      # Create a device
      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "preview-hw-2", pincode: "preview2"})

      {:ok, {device, _token}} =
        Castmill.Devices.register_device(organization.id, devices_registration.pincode, %{
          name: "Preview Test Device 2"
        })

      # Create a playlist
      playlist = playlist_fixture(%{organization_id: organization.id, name: "Default Playlist"})

      # Create a channel with default playlist
      channel =
        channel_fixture(%{
          organization_id: organization.id,
          timezone: "UTC",
          default_playlist_id: playlist.id
        })

      # Assign channel to device
      Castmill.Devices.add_channel(device.id, channel.id)

      # Admin should be able to get the default playlist
      conn = get(conn, "/dashboard/devices/#{device.id}/playlists/#{playlist.id}")
      assert json_response(conn, 200)
      response = json_response(conn, 200)
      assert response["name"] == "Default Playlist"
    end

    test "admin cannot get playlist not assigned to device", %{
      conn: conn,
      organization: organization
    } do
      # Create a device
      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "preview-hw-3", pincode: "preview3"})

      {:ok, {device, _token}} =
        Castmill.Devices.register_device(organization.id, devices_registration.pincode, %{
          name: "Preview Test Device 3"
        })

      # Create a playlist but DON'T assign it to any channel on the device
      unassigned_playlist =
        playlist_fixture(%{organization_id: organization.id, name: "Unassigned Playlist"})

      # Create a channel without the playlist and assign to device
      channel = channel_fixture(%{organization_id: organization.id, timezone: "UTC"})
      Castmill.Devices.add_channel(device.id, channel.id)

      # Admin should NOT be able to get unassigned playlist (security check)
      conn = get(conn, "/dashboard/devices/#{device.id}/playlists/#{unassigned_playlist.id}")
      assert json_response(conn, 403)
    end

    test "member can get playlist assigned to device for preview", %{organization: organization} do
      # Create a member user
      member_user =
        user_fixture(%{organization_id: organization.id, email: "member_preview@test.com"})

      {:ok, _} = Organizations.set_user_role(organization.id, member_user.id, :member)

      # Create access token for member
      member_token =
        access_token_fixture(%{
          secret: "member_preview:testpass",
          user_id: member_user.id,
          is_root: false
        })

      member_conn =
        build_conn()
        |> put_req_header("accept", "application/json")
        |> put_req_header("authorization", "Bearer #{member_token.secret}")

      # Create a device
      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "preview-hw-4", pincode: "preview4"})

      {:ok, {device, _token}} =
        Castmill.Devices.register_device(organization.id, devices_registration.pincode, %{
          name: "Preview Test Device 4"
        })

      # Create playlist and channel
      playlist =
        playlist_fixture(%{organization_id: organization.id, name: "Member Preview Playlist"})

      channel =
        channel_fixture(%{
          organization_id: organization.id,
          timezone: "UTC",
          default_playlist_id: playlist.id
        })

      Castmill.Devices.add_channel(device.id, channel.id)

      # Member should be able to get the playlist for preview
      conn = get(member_conn, "/dashboard/devices/#{device.id}/playlists/#{playlist.id}")
      assert json_response(conn, 200)
    end

    test "guest can get playlist assigned to device for preview", %{organization: organization} do
      # Create a guest user
      guest_user =
        user_fixture(%{organization_id: organization.id, email: "guest_preview@test.com"})

      {:ok, _} = Organizations.set_user_role(organization.id, guest_user.id, :guest)

      # Create access token for guest
      guest_token =
        access_token_fixture(%{
          secret: "guest_preview:testpass",
          user_id: guest_user.id,
          is_root: false
        })

      guest_conn =
        build_conn()
        |> put_req_header("accept", "application/json")
        |> put_req_header("authorization", "Bearer #{guest_token.secret}")

      # Create a device
      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "preview-hw-5", pincode: "preview5"})

      {:ok, {device, _token}} =
        Castmill.Devices.register_device(organization.id, devices_registration.pincode, %{
          name: "Preview Test Device 5"
        })

      # Create playlist and channel
      playlist =
        playlist_fixture(%{organization_id: organization.id, name: "Guest Preview Playlist"})

      channel =
        channel_fixture(%{
          organization_id: organization.id,
          timezone: "UTC",
          default_playlist_id: playlist.id
        })

      Castmill.Devices.add_channel(device.id, channel.id)

      # Guest should be able to get the playlist for preview (since they can view devices)
      conn = get(guest_conn, "/dashboard/devices/#{device.id}/playlists/#{playlist.id}")
      assert json_response(conn, 200)
    end

    test "returns 404 for non-existent playlist", %{
      conn: conn,
      organization: organization
    } do
      # Create a device
      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "preview-hw-6", pincode: "preview6"})

      {:ok, {device, _token}} =
        Castmill.Devices.register_device(organization.id, devices_registration.pincode, %{
          name: "Preview Test Device 6"
        })

      # Try to get a non-existent playlist
      # This will actually fail at auth check because playlist doesn't exist in device's channels
      conn = get(conn, "/dashboard/devices/#{device.id}/playlists/99999999")
      # Returns 403 because the auth check fails (playlist not assigned to device)
      assert json_response(conn, 403)
    end

    test "user from different organization cannot access device playlist", %{} do
      # Create first organization setup
      network1 = network_fixture(%{name: "Network 1"})
      organization1 = organization_fixture(%{network_id: network1.id, name: "Org 1"})

      # Create second organization with user
      network2 = network_fixture(%{name: "Network 2"})
      organization2 = organization_fixture(%{network_id: network2.id, name: "Org 2"})
      other_user = user_fixture(%{organization_id: organization2.id, email: "other@test.com"})
      {:ok, _} = Organizations.set_user_role(organization2.id, other_user.id, :admin)

      other_token =
        access_token_fixture(%{
          secret: "other:testpass",
          user_id: other_user.id,
          is_root: false
        })

      other_conn =
        build_conn()
        |> put_req_header("accept", "application/json")
        |> put_req_header("authorization", "Bearer #{other_token.secret}")

      # Create device in first organization
      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "preview-hw-7", pincode: "preview7"})

      {:ok, {device, _token}} =
        Castmill.Devices.register_device(organization1.id, devices_registration.pincode, %{
          name: "Org1 Device"
        })

      # Create playlist in first organization
      playlist = playlist_fixture(%{organization_id: organization1.id, name: "Org1 Playlist"})

      channel =
        channel_fixture(%{
          organization_id: organization1.id,
          timezone: "UTC",
          default_playlist_id: playlist.id
        })

      Castmill.Devices.add_channel(device.id, channel.id)

      # User from other organization should NOT be able to access
      conn = get(other_conn, "/dashboard/devices/#{device.id}/playlists/#{playlist.id}")
      assert json_response(conn, 403)
    end
  end

  describe "get_cache param validation" do
    @describetag device_controller: true

    test "accepts a valid cache type without a validation error", %{
      conn: conn,
      organization: organization
    } do
      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "cache-hw-valid", pincode: "cache01"})

      {:ok, {device, _token}} =
        Castmill.Devices.register_device(organization.id, devices_registration.pincode, %{
          name: "Cache Device Valid"
        })

      conn =
        run_request_with_device_response(
          fn ->
            get(
              conn,
              "/dashboard/devices/#{device.id}/cache?type=data&page=1&page_size=10"
            )
          end,
          %{data: [], count: 0}
        )

      response = json_response(conn, 200)
      assert response["data"] == []
      assert response["count"] == 0
    end

    test "accepts table sorting parameters", %{conn: conn, organization: organization} do
      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "cache-hw-sort", pincode: "cache06"})

      {:ok, {device, _token}} =
        Castmill.Devices.register_device(organization.id, devices_registration.pincode, %{
          name: "Cache Device Sort"
        })

      conn =
        run_request_with_device_response(
          fn ->
            get(
              conn,
              "/dashboard/devices/#{device.id}/cache?type=data&page=1&page_size=10&key=name&direction=ascending"
            )
          end,
          %{data: [], count: 0}
        )

      assert json_response(conn, 200) == %{"data" => [], "count" => 0}
    end

    test "adds resource names to cached entries of the device organization", %{
      conn: conn,
      organization: organization
    } do
      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "cache-hw-names", pincode: "cache07"})

      {:ok, {device, _token}} =
        Castmill.Devices.register_device(organization.id, devices_registration.pincode, %{
          name: "Cache Device Names"
        })

      media =
        Castmill.MediasFixtures.media_fixture(%{
          organization_id: organization.id,
          name: "Summer campaign"
        })

      {:ok, file} =
        Castmill.FilesFixtures.file_fixture(%{
          organization_id: organization.id,
          name: "summer.mp4",
          uri: "http://localhost:4000/medias/#{organization.id}/#{media.id}/summer.mp4"
        })

      {:ok, _} = Castmill.Files.add_file_to_media(file.id, media.id, "default")

      {:ok, orphan_file} =
        Castmill.FilesFixtures.file_fixture(%{
          organization_id: organization.id,
          name: "orphan.png",
          uri: "http://localhost:4000/medias/#{organization.id}/orphan.png"
        })

      {:ok, external_file} =
        Castmill.FilesFixtures.file_fixture(%{
          organization_id: organization.id,
          name: "external.png",
          uri: "https://images.example.com/external.png"
        })

      other_organization = organization_fixture(%{name: "Other cache org"})

      {:ok, _} =
        Castmill.FilesFixtures.file_fixture(%{
          organization_id: other_organization.id,
          name: "secret.png",
          uri: "http://localhost:4000/medias/#{other_organization.id}/secret.png"
        })

      playlist = playlist_fixture(%{organization_id: organization.id, name: "Lobby loop"})

      other_playlist =
        playlist_fixture(%{organization_id: other_organization.id, name: "Hidden"})

      media_url = "https://cdn.example.com/#{organization.id}/#{media.id}/summer.mp4?v=1"
      orphan_url = "https://cdn.example.com/medias/#{organization.id}/orphan.png"
      external_url = external_file.uri
      secret_url = "https://cdn.example.com/#{other_organization.id}/secret.png"
      playlist_url = "https://api.example.com/devices/#{device.id}/playlists/#{playlist.id}"

      other_playlist_url =
        "https://api.example.com/devices/#{device.id}/playlists/#{other_playlist.id}"

      unknown_url = "https://example.com/unknown.js"

      entries =
        Enum.map(
          [
            media_url,
            orphan_url,
            external_url,
            secret_url,
            playlist_url,
            other_playlist_url,
            unknown_url
          ],
          &%{"url" => &1, "size" => 10}
        )

      conn =
        run_request_with_device_response(
          fn ->
            get(conn, "/dashboard/devices/#{device.id}/cache?type=media&page=1&page_size=10")
          end,
          %{"data" => entries, "count" => 7}
        )

      response = json_response(conn, 200)
      assert response["count"] == 7
      names = Map.new(response["data"], &{&1["url"], &1["name"]})

      assert names[media_url] == "Summer campaign"
      assert names[orphan_url] == orphan_file.name
      assert names[external_url] == external_file.name
      assert names[playlist_url] == "Lobby loop"
      assert names[secret_url] == nil
      assert names[other_playlist_url] == nil
      assert names[unknown_url] == nil
      assert Enum.all?(response["data"], &(&1["size"] == 10))

      assert Castmill.Devices.name_cache_entries(organization.id, [%{"url" => external_url}]) ==
               [%{"url" => external_url, "name" => external_file.name}]
    end

    test "rejects an invalid cache type with a proper inclusion error", %{
      conn: conn,
      organization: organization
    } do
      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "cache-hw-invalid", pincode: "cache02"})

      {:ok, {device, _token}} =
        Castmill.Devices.register_device(organization.id, devices_registration.pincode, %{
          name: "Cache Device Invalid"
        })

      conn =
        get(
          conn,
          "/dashboard/devices/#{device.id}/cache?type=bogus&page=1&page_size=10"
        )

      response = json_response(conn, 400)
      assert Map.has_key?(response, "errors")
      assert Map.has_key?(response["errors"], "type")
      refute response["errors"]["type"] == ["validate_allowed is not supported"]
    end
  end

  describe "delete_cache param validation" do
    @describetag device_controller: true

    test "accepts a valid cache type without a validation error", %{
      conn: conn,
      organization: organization
    } do
      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "cache-delete-valid", pincode: "cache03"})

      {:ok, {device, _token}} =
        Castmill.Devices.register_device(organization.id, devices_registration.pincode, %{
          name: "Cache Delete Valid"
        })

      conn =
        run_request_with_device_response(
          fn ->
            delete(conn, "/dashboard/devices/#{device.id}/cache", %{
              "type" => "all",
              "urls" => []
            })
          end,
          %{success: true, deleted: 0}
        )

      response = json_response(conn, 200)
      assert response["success"] == true
      assert response["deleted"] == 0
    end

    test "rejects an invalid cache type with a proper inclusion error", %{
      conn: conn,
      organization: organization
    } do
      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "cache-delete-invalid", pincode: "cache04"})

      {:ok, {device, _token}} =
        Castmill.Devices.register_device(organization.id, devices_registration.pincode, %{
          name: "Cache Delete Invalid"
        })

      conn =
        delete(conn, "/dashboard/devices/#{device.id}/cache", %{
          "type" => "bogus",
          "urls" => []
        })

      response = json_response(conn, 400)
      assert Map.has_key?(response, "errors")
      assert Map.has_key?(response["errors"], "type")
      refute response["errors"]["type"] == ["validate_allowed is not supported"]
    end

    test "rejects an empty URL list for a cache category", %{
      conn: conn,
      organization: organization
    } do
      {:ok, devices_registration} =
        device_registration_fixture(%{
          hardware_id: "cache-delete-empty-category",
          pincode: "cache05"
        })

      {:ok, {device, _token}} =
        Castmill.Devices.register_device(organization.id, devices_registration.pincode, %{
          name: "Cache Delete Empty Category"
        })

      conn =
        delete(conn, "/dashboard/devices/#{device.id}/cache", %{
          "type" => "media",
          "urls" => []
        })

      response = json_response(conn, 400)
      assert response["errors"]["urls"] == ["must contain at least one URL unless type is all"]
    end
  end
end

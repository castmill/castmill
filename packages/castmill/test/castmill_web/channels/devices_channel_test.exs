defmodule CastmillWeb.DevicesChannelTest do
  use CastmillWeb.ChannelCase, async: true

  alias CastmillWeb.DevicesChannel

  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.DevicesFixtures

  setup do
    # Create network, organization, and device
    network = network_fixture()
    organization = organization_fixture(%{network_id: network.id})

    # Register a device
    {:ok, devices_registration} = device_registration_fixture()

    {:ok, {device, token}} =
      Castmill.Devices.register_device(organization.id, devices_registration.pincode, %{
        name: "Test Device"
      })

    # The address DeviceSocket resolved at connect. verified_device_id is
    # what a join assigns, for the tests that call the callbacks directly.
    socket =
      CastmillWeb.DeviceSocket
      |> socket("device_id", %{
        device_ip: "127.0.0.1",
        verified_device_id: device.id,
        verified_token_hash: Castmill.Devices.get_device(device.id).token_hash
      })

    %{
      socket: socket,
      device: device,
      token: token,
      registration: devices_registration,
      organization: organization
    }
  end

  describe "join/3 - authentication" do
    test "returns unauthorized for a stale token so the player can recover", %{
      socket: socket,
      device: device,
      registration: registration
    } do
      assert {:error, :unauthorized} =
               subscribe_and_join(socket, DevicesChannel, "devices:#{device.id}", %{
                 "token" => "stale-token"
               })

      # Failed authentication must not consume the requester's claim.
      assert {:ok, _} =
               Castmill.Devices.reissue_claimed_registration(
                 {:pincode, registration.hardware_id, registration.pincode}
               )
    end

    test "returns unauthorized for a malformed token", %{socket: socket, device: device} do
      assert {:error, :unauthorized} =
               subscribe_and_join(socket, DevicesChannel, "devices:#{device.id}", %{
                 "token" => nil
               })
    end

    test "preserves invalid_device for a removed device", %{socket: socket, token: token} do
      assert {:error, :invalid_device} =
               subscribe_and_join(socket, DevicesChannel, "devices:#{Ecto.UUID.generate()}", %{
                 "token" => token
               })
    end

    test "a successful join retires the handoff claim", %{
      socket: socket,
      device: device,
      token: token,
      registration: registration
    } do
      assert {:ok, _, _socket} =
               subscribe_and_join(socket, DevicesChannel, "devices:#{device.id}", %{
                 "token" => token
               })

      assert :error =
               Castmill.Devices.reissue_claimed_registration(
                 {:pincode, registration.hardware_id, registration.pincode}
               )
    end
  end

  describe "handle_info/2 - channel_updated" do
    test "advertises and acknowledges device heartbeats, restoring presence", %{
      socket: socket,
      device: device,
      token: token
    } do
      {:ok, %{heartbeat_ack: true}, socket} =
        subscribe_and_join(socket, DevicesChannel, "devices:#{device.id}", %{"token" => token})

      Phoenix.PubSub.subscribe(Castmill.PubSub, "device_updates:#{device.id}")
      DevicesChannel.handle_info(:check_heartbeat, socket)
      assert_receive %{online: false}

      ref = push(socket, "heartbeat", %{})
      assert_reply ref, :ok
      assert_receive %{online: true}
    end

    test "broadcasts the server last-online timestamp on status changes", %{
      socket: socket,
      device: device,
      token: token
    } do
      Phoenix.PubSub.subscribe(Castmill.PubSub, "device_updates:#{device.id}")

      {:ok, _, socket} =
        subscribe_and_join(socket, DevicesChannel, "devices:#{device.id}", %{"token" => token})

      assert_receive %{online: true, last_online: %DateTime{}}

      DevicesChannel.handle_info(:check_heartbeat, socket)
      assert_receive %{online: false, last_online: %DateTime{}}
    end

    test "synchronizes orientation on join and forwards live changes", %{
      socket: socket,
      device: device,
      token: token
    } do
      {:ok, _} = Castmill.Devices.update_device(device, %{orientation: 270})

      {:ok, %{orientation: 270}, socket} =
        subscribe_and_join(socket, DevicesChannel, "devices:#{device.id}", %{"token" => token})

      DevicesChannel.handle_info(%{event: "orientation_updated", orientation: 90}, socket)
      assert_push "orientation_updated", %{orientation: 90}
    end

    test "validates reports and ignores obsolete acknowledgements", %{
      socket: socket,
      device: device,
      token: token
    } do
      {:ok, _, socket} =
        subscribe_and_join(socket, DevicesChannel, "devices:#{device.id}", %{"token" => token})

      Phoenix.PubSub.subscribe(Castmill.PubSub, "device_updates:#{device.id}")

      assert {:reply, :ok, _} =
               DevicesChannel.handle_in(
                 "orientation:report",
                 %{"orientation" => 0, "status" => "applied", "mode" => "css"},
                 socket
               )

      assert_receive %{orientation_status: %{orientation: 0, status: "applied"}}

      assert {:reply, :ok, _} =
               DevicesChannel.handle_in(
                 "orientation:report",
                 %{"orientation" => 0, "status" => "error", "mode" => "unknown"},
                 socket
               )

      assert_receive %{orientation_status: %{orientation: 0, status: "error", mode: "unknown"}}

      assert {:reply, {:error, %{reason: "invalid_orientation_report"}}, _} =
               DevicesChannel.handle_in(
                 "orientation:report",
                 %{"orientation" => 0, "status" => "applied", "mode" => "unknown"},
                 socket
               )

      DevicesChannel.handle_in(
        "orientation:report",
        %{"orientation" => 90, "status" => "applied", "mode" => "css"},
        socket
      )

      refute_receive %{orientation_status: _}

      assert {:reply, {:error, %{reason: "invalid_orientation_report"}}, _} =
               DevicesChannel.handle_in(
                 "orientation:report",
                 %{"orientation" => 45, "status" => "applied", "mode" => "css"},
                 socket
               )
    end

    test "pushes channel_updated event to client", %{socket: socket, device: device, token: token} do
      # Join the channel first
      {:ok, _reply, socket} =
        subscribe_and_join(socket, DevicesChannel, "devices:#{device.id}", %{"token" => token})

      # Send the channel_updated message
      message = %{
        event: "channel_updated",
        channel_id: 123,
        default_playlist_id: 456
      }

      DevicesChannel.handle_info(message, socket)

      # Verify the message is pushed to the client
      assert_push "channel_updated", %{
        event: "channel_updated",
        channel_id: 123,
        default_playlist_id: 456
      }
    end

    test "pushes channel_updated event with nil default_playlist_id", %{
      socket: socket,
      device: device,
      token: token
    } do
      # Join the channel first
      {:ok, _reply, socket} =
        subscribe_and_join(socket, DevicesChannel, "devices:#{device.id}", %{"token" => token})

      # Send the channel_updated message with nil default_playlist_id
      message = %{
        event: "channel_updated",
        channel_id: 123,
        default_playlist_id: nil
      }

      DevicesChannel.handle_info(message, socket)

      # Verify the message is pushed to the client
      assert_push "channel_updated", %{
        event: "channel_updated",
        channel_id: 123,
        default_playlist_id: nil
      }
    end
  end

  describe "handle_info/2 - channel_added" do
    test "pushes channel_added event to client", %{socket: socket, device: device, token: token} do
      # Join the channel first
      {:ok, _reply, socket} =
        subscribe_and_join(socket, DevicesChannel, "devices:#{device.id}", %{"token" => token})

      # Send the channel_added message
      message = %{
        event: "channel_added",
        channel: %{
          id: 123,
          name: "Test Channel",
          timezone: "Europe/Amsterdam",
          default_playlist_id: 456,
          entries: []
        }
      }

      DevicesChannel.handle_info(message, socket)

      # Verify the message is pushed to the client
      assert_push "channel_added", %{
        event: "channel_added",
        channel: %{
          id: 123,
          name: "Test Channel",
          timezone: "Europe/Amsterdam",
          default_playlist_id: 456,
          entries: []
        }
      }
    end
  end

  describe "handle_info/2 - channel_removed" do
    test "pushes channel_removed event to client", %{socket: socket, device: device, token: token} do
      # Join the channel first
      {:ok, _reply, socket} =
        subscribe_and_join(socket, DevicesChannel, "devices:#{device.id}", %{"token" => token})

      # Send the channel_removed message
      message = %{
        event: "channel_removed",
        channel_id: 123
      }

      DevicesChannel.handle_info(message, socket)

      # Verify the message is pushed to the client
      assert_push "channel_removed", %{
        event: "channel_removed",
        channel_id: 123
      }
    end
  end

  describe "handle_info/2 - playlist_updated" do
    test "pushes playlist_updated event to client", %{
      socket: socket,
      device: device,
      token: token
    } do
      {:ok, _reply, socket} =
        subscribe_and_join(socket, DevicesChannel, "devices:#{device.id}", %{"token" => token})

      message = %{event: "playlist_updated", playlist_id: 123}

      DevicesChannel.handle_info(message, socket)

      assert_push "playlist_updated", %{event: "playlist_updated", playlist_id: 123}
    end
  end

  describe "handle_in/3 - res:delete" do
    test "forwards the response and acknowledges the device", %{socket: socket} do
      ref =
        self()
        |> :erlang.term_to_binary()
        |> Base.url_encode64()

      result = %{success: true, deleted: 3}

      assert {:reply, :ok, ^socket} =
               DevicesChannel.handle_in(
                 "res:delete",
                 %{"ref" => ref, "result" => result},
                 socket
               )

      assert_receive {:device_response, ^result}
    end
  end

  describe "handle_in/3 - errors:report" do
    test "aggregates valid reports for the authenticated device", %{
      socket: socket,
      device: device,
      token: token
    } do
      {:ok, _reply, socket} =
        subscribe_and_join(socket, DevicesChannel, "devices:#{device.id}", %{"token" => token})

      now = DateTime.utc_now() |> DateTime.to_iso8601()

      payload = %{
        "reports" => [
          %{
            "report_id" => "report-1",
            "fingerprint" => "media-load-1",
            "category" => "media-load",
            "message" => "Unable to load media",
            "count" => 3,
            "first_occurred_at" => now,
            "last_occurred_at" => now
          }
        ],
        "dropped_count" => 0
      }

      assert {:reply, {:ok, %{accepted_report_ids: ["report-1"]}}, _socket} =
               DevicesChannel.handle_in("errors:report", payload, socket)

      events =
        Castmill.Devices.list_devices_events(%{
          device_id: device.id,
          page: 1,
          page_size: 10,
          key: "timestamp",
          direction: "descending"
        })

      event = Enum.find(events, &(&1.type == "e"))

      assert event.type == "e"
      assert event.occurrence_count == 3
      assert event.category == "media-load"

      assert {:reply, {:ok, %{accepted_report_ids: ["report-1"]}}, _socket} =
               DevicesChannel.handle_in("errors:report", payload, socket)

      event =
        Castmill.Devices.list_devices_events(%{
          device_id: device.id,
          page: 1,
          page_size: 10,
          key: "timestamp",
          direction: "descending"
        })
        |> Enum.find(&(&1.type == "e"))

      assert event.occurrence_count == 3
    end

    test "rejects malformed reports", %{socket: socket} do
      assert {:reply, {:error, %{reason: "invalid_error_report_id"}}, ^socket} =
               DevicesChannel.handle_in(
                 "errors:report",
                 %{
                   "reports" => [%{"message" => "missing required fields"}],
                   "dropped_count" => 0
                 },
                 socket
               )
    end

    test "rejects valid batches that exceed the device error-report rate limit", %{
      socket: socket,
      device: device
    } do
      now = DateTime.utc_now() |> DateTime.to_iso8601()

      reports =
        for index <- 1..20 do
          %{
            "report_id" => "rate-limit-#{index}",
            "fingerprint" => "rate-limit-#{index}",
            "category" => "runtime",
            "message" => "Rate limit test",
            "count" => 1,
            "first_occurred_at" => now,
            "last_occurred_at" => now
          }
        end

      payload = %{"reports" => reports, "dropped_count" => 0}

      for _ <- 1..6 do
        assert {:reply, {:ok, _}, _socket} =
                 DevicesChannel.handle_in("errors:report", payload, socket)
      end

      assert {:reply, {:error, %{reason: "error_report_rate_limited"}}, ^socket} =
               DevicesChannel.handle_in("errors:report", payload, socket)

      event_count =
        Castmill.Devices.list_devices_events(%{
          device_id: device.id,
          page: 1,
          page_size: 100,
          key: "timestamp",
          direction: "descending"
        })
        |> Enum.count(&(&1.type == "e"))

      assert event_count <= 100
    end

    test "deduplicates retried overflow reports using their client report ID", %{
      socket: socket,
      device: device
    } do
      payload = %{
        "reports" => [],
        "dropped_count" => 3,
        "dropped_report_id" => "overflow-report-1"
      }

      assert {:reply, {:ok, %{accepted_report_ids: []}}, _socket} =
               DevicesChannel.handle_in("errors:report", payload, socket)

      assert {:reply, {:ok, %{accepted_report_ids: []}}, _socket} =
               DevicesChannel.handle_in("errors:report", payload, socket)

      event =
        Castmill.Devices.list_devices_events(%{
          device_id: device.id,
          page: 1,
          page_size: 10,
          key: "timestamp",
          direction: "descending"
        })
        |> Enum.find(&(&1.category == "overflow"))

      assert event.occurrence_count == 3
    end

    test "accepts and truncates oversized legacy UTF-8 fields", %{
      socket: socket,
      device: device
    } do
      now = DateTime.utc_now() |> DateTime.to_iso8601()

      payload = %{
        "reports" => [
          %{
            "report_id" => "legacy-report",
            "fingerprint" => "legacy-runtime",
            "category" => "runtime",
            "message" => String.duplicate("bäckasiner ", 150),
            "stack" => String.duplicate("bäckasiner ", 600),
            "count" => 2,
            "first_occurred_at" => now,
            "last_occurred_at" => now
          }
        ],
        "dropped_count" => 0
      }

      assert {:reply, {:ok, %{accepted_report_ids: ["legacy-report"]}}, _socket} =
               DevicesChannel.handle_in("errors:report", payload, socket)

      event =
        Castmill.Devices.list_devices_events(%{
          device_id: device.id,
          page: 1,
          page_size: 10
        })
        |> Enum.find(&(&1.fingerprint == "legacy-runtime"))

      assert byte_size(event.msg) <= 1024
      assert byte_size(event.stack) <= 4096
      assert String.ends_with?(event.msg, "…")
      assert String.ends_with?(event.stack, "…")
      assert event.occurrence_count == 2
    end

    test "stores diagnostic markup as bounded text", %{socket: socket, device: device} do
      now = DateTime.utc_now() |> DateTime.to_iso8601()

      message =
        "<script>alert('device-controlled diagnostic')</script>" <> String.duplicate("x", 2_000)

      payload = %{
        "reports" => [
          %{
            "report_id" => "markup-report",
            "fingerprint" => "markup-runtime",
            "category" => "runtime",
            "message" => message,
            "count" => 1,
            "first_occurred_at" => now,
            "last_occurred_at" => now
          }
        ],
        "dropped_count" => 0
      }

      assert {:reply, {:ok, %{accepted_report_ids: ["markup-report"]}}, _socket} =
               DevicesChannel.handle_in("errors:report", payload, socket)

      event =
        Castmill.Devices.list_devices_events(%{
          device_id: device.id,
          page: 1,
          page_size: 10
        })
        |> Enum.find(&(&1.fingerprint == "markup-runtime"))

      assert String.starts_with?(
               event.msg,
               "<script>alert('device-controlled diagnostic')</script>"
             )

      assert byte_size(event.msg) <= 1024
    end
  end

  describe "Castmill OS updates" do
    test "a status report stores the status and pushes the device its target", %{
      socket: socket,
      device: device,
      token: token,
      organization: organization
    } do
      {:ok, _} =
        Castmill.OsUpdates.import_manifest(%{
          "version" => "0.3.0",
          "published_at" => "2026-12-01T10:00:00Z",
          "artifacts" => %{
            "castmill-os-genericx86-64" => %{
              "url" =>
                "https://github.com/castmill/castmill-os/releases/download/v0.3.0/x86.raucb",
              "sha256" => String.duplicate("c", 64),
              "size" => 10
            }
          }
        })

      {:ok, _} = Castmill.OsUpdates.set_policy(organization.id, %{"mode" => "latest"})

      {:ok, _, socket} =
        subscribe_and_join(socket, DevicesChannel, "devices:#{device.id}", %{"token" => token})

      ref =
        push(socket, "os_update:report", %{
          "compatible" => "castmill-os-genericx86-64",
          "current_version" => "0.2.0",
          "state" => "idle"
        })

      assert_reply ref, :ok
      assert_push "os_update", %{version: "0.3.0", activate: "window", override: false}
      assert Castmill.Devices.get_device(device.id).os_status["current_version"] == "0.2.0"

      ref = push(socket, "os_update:report", %{"state" => "idle"})
      assert_reply ref, :error, %{reason: _}
    end
  end

  describe "Castmill OS video walls" do
    test "a device reports its PC's outputs and gets the layout", %{organization: organization} do
      host = String.duplicate("9a", 16)

      {:ok, registration} =
        device_registration_fixture(%{hardware_id: "#{host}-HDMI-A-1", pincode: "wall1234"})

      {:ok, {device, token}} =
        Castmill.Devices.register_device(organization.id, registration.pincode, %{name: "Wall"})

      socket =
        CastmillWeb.DeviceSocket
        |> socket("device_id", %{device_ip: "127.0.0.1"})

      {:ok, _, socket} =
        subscribe_and_join(socket, DevicesChannel, "devices:#{device.id}", %{"token" => token})

      report = %{
        "host" => host,
        "revision" => 0,
        "outputs" => [
          %{
            "name" => "HDMI-A-1",
            "connected" => true,
            "mode" => "1920x1080@60",
            "device" => true
          },
          %{"name" => "HDMI-A-2", "connected" => true, "mode" => "1920x1080@60", "device" => true}
        ]
      }

      assert_reply push(socket, "displays:report", report), :ok
      device = Castmill.Devices.get_device(device.id)
      assert length(device.displays_report["outputs"]) == 2

      # Another PC's ID: refused.
      other = %{report | "host" => String.duplicate("00", 16)}
      assert_reply push(socket, "displays:report", other), :error, %{reason: _}

      wall = %{"grid" => "2x1", "outputs" => ["HDMI-A-1", "HDMI-A-2"]}
      assert {:ok, _} = Castmill.OsDisplays.set_wall(device, wall)
      assert_push "displays", %{host: ^host, revision: 1, walls: [%{"grid" => "2x1"}]}

      # A report that still has the old revision: the layout is sent again.
      assert_reply push(socket, "displays:report", Map.put(report, "errors", ["x"])), :ok
      assert_push "displays", %{revision: 1}
      # Once the PC runs it, a report gets nothing back.
      running =
        report |> Map.put("revision", 1) |> Map.put("walls", [Map.put(wall, "bezel", [0, 0])])

      assert_reply push(socket, "displays:report", running), :ok
      refute_push "displays", %{}, 50

      # The PC refused the layout: shown in the Screens section.
      refused = %{"revision" => 1, "error" => "wall 1 not used"}
      assert_reply push(socket, "displays:error", refused), :ok
      assert Castmill.OsDisplays.view(device).errors == ["wall 1 not used"]
      assert_reply push(socket, "displays:error", %{"revision" => "x"}), :error, %{reason: _}

      assert :ok = Castmill.OsDisplays.identify(device)
      assert_push "identify", %{outputs: %{"HDMI-A-1" => 1, "HDMI-A-2" => 2}}
    end
  end

  describe "Castmill OS updates: device identity" do
    test "a report goes to the device whose token joined, not the one in the connect params",
         %{device: device, token: token, organization: organization} do
      {:ok, registration} =
        device_registration_fixture(%{hardware_id: "victim-hw", pincode: "vict1234"})

      {:ok, {victim, _}} =
        Castmill.Devices.register_device(organization.id, registration.pincode, %{name: "Victim"})

      # The attacker's socket claims the victim's ID in its connect params,
      # but joins its own topic with its own token.
      socket =
        CastmillWeb.DeviceSocket
        |> socket("device_id", %{
          device: %{device_id: victim.id, hardware_id: "test"},
          device_ip: "127.0.0.1"
        })

      {:ok, _, socket} =
        subscribe_and_join(socket, DevicesChannel, "devices:#{device.id}", %{"token" => token})

      ref =
        push(socket, "os_update:report", %{
          "compatible" => "castmill-os-raspberrypi5",
          "state" => "idle"
        })

      assert_reply ref, :ok

      assert Castmill.Devices.get_device(device.id).os_status["compatible"] ==
               "castmill-os-raspberrypi5"

      assert Castmill.Devices.get_device(victim.id).os_status == nil
    end
  end

  describe "device identity and address" do
    setup %{organization: organization} do
      {:ok, registration} = device_registration_fixture(%{hardware_id: "other-hw"})

      {:ok, {other, _}} =
        Castmill.Devices.register_device(organization.id, registration.pincode, %{name: "Other"})

      Castmill.Devices.mark_offline(other.id, Castmill.Devices.get_device(other.id).token_hash)
      %{other: other}
    end

    test "acts only on the device whose token joined, whatever the connect params say", %{
      device: device,
      token: token,
      other: other
    } do
      Castmill.Devices.mark_offline(device.id, Castmill.Devices.get_device(device.id).token_hash)

      # A socket that claims another device in its connect params.
      {:ok, _, socket} =
        CastmillWeb.DeviceSocket
        |> socket("device_id", %{device: %{device_id: other.id}, device_ip: "10.1.2.3"})
        |> subscribe_and_join(DevicesChannel, "devices:#{device.id}", %{"token" => token})

      assert socket.assigns.verified_device_id == device.id
      own = Castmill.Devices.get_device(device.id)
      assert own.online
      assert own.last_ip == "10.1.2.3"

      now = DateTime.utc_now() |> DateTime.to_iso8601()

      report = %{
        "reports" => [
          %{
            "report_id" => "r-1",
            "fingerprint" => "fp",
            "category" => "runtime",
            "message" => "boom",
            "count" => 1,
            "first_occurred_at" => now,
            "last_occurred_at" => now
          }
        ],
        "dropped_count" => 0
      }

      assert_reply push(socket, "errors:report", report), :ok
      assert_reply push(socket, "heartbeat", %{}), :ok

      untouched = Castmill.Devices.get_device(other.id)
      refute untouched.online
      assert untouched.last_ip != "10.1.2.3"

      assert Castmill.Devices.list_devices_events(%{
               device_id: other.id,
               page: 1,
               page_size: 50,
               key: "timestamp",
               direction: "descending"
             })
             |> Enum.filter(&(&1.type in ["o", "e"])) == []
    end

    test "records an IPv6 address", %{device: device, token: token} do
      {:ok, _, _socket} =
        CastmillWeb.DeviceSocket
        |> socket("device_id", %{device_ip: "2001:db8::1"})
        |> subscribe_and_join(DevicesChannel, "devices:#{device.id}", %{"token" => token})

      assert Castmill.Devices.get_device(device.id).last_ip == "2001:db8::1"
    end

    test "refuses a malformed device id", %{socket: socket, token: token} do
      assert {:error, :invalid_device} =
               subscribe_and_join(socket, DevicesChannel, "devices:not-a-uuid", %{
                 "token" => token
               })
    end

    test "a revoked channel cannot mark a recovered device offline", %{
      socket: stale,
      device: device
    } do
      {:ok, _} = Castmill.Devices.open_recovery_window(device, user_fixture(), 60)
      {:ok, _} = Castmill.Devices.recover_device(device.hardware_id, ip: "1.2.3.4")
      {:ok, _} = Castmill.Devices.mark_online(device.id, "1.2.3.4")
      Phoenix.PubSub.subscribe(Castmill.PubSub, "device_updates:#{device.id}")

      assert {:noreply, _} = DevicesChannel.handle_info(:check_heartbeat, stale)
      assert :ok = DevicesChannel.terminate(:normal, stale)
      assert Castmill.Devices.get_device(device.id).online
      refute_receive %{online: false}
    end

    test "the recovered player's join closes the window without a second notification", %{
      socket: socket,
      device: device,
      organization: organization
    } do
      user = user_fixture()
      {:ok, _} = Castmill.Devices.open_recovery_window(device, user, 60)
      {:ok, recovered} = Castmill.Devices.recover_device(device.hardware_id, ip: "1.2.3.4")
      assert Castmill.Devices.get_device(device.id).autorecover_until

      {:ok, _, _socket} =
        subscribe_and_join(socket, DevicesChannel, "devices:#{device.id}", %{
          "token" => recovered.token
        })

      assert Castmill.Devices.get_device(device.id).autorecover_until == nil

      assert [_] =
               Castmill.Notifications.list_organization_notifications(organization.id)
               |> Enum.filter(&(&1.type == "device_recovered"))
    end

    test "a socket closes when its token was replaced by a recovery", %{
      socket: socket,
      device: device,
      token: token
    } do
      {:ok, _, socket} =
        subscribe_and_join(socket, DevicesChannel, "devices:#{device.id}", %{"token" => token})

      Process.unlink(socket.channel_pid)
      ref = Process.monitor(socket.channel_pid)

      # A revocation for another token generation is ignored.
      Phoenix.PubSub.broadcast(
        Castmill.PubSub,
        Castmill.Devices.credentials_revocation_topic(device.id),
        %{
          event: "credentials_revoked",
          token_hash: "another-generation"
        }
      )

      refute_receive {:DOWN, ^ref, _, _, _}, 50

      Phoenix.PubSub.broadcast(
        Castmill.PubSub,
        Castmill.Devices.credentials_revocation_topic(device.id),
        %{
          event: "credentials_revoked",
          token_hash: socket.assigns.verified_token_hash
        }
      )

      assert_receive {:DOWN, ^ref, _, _, {:shutdown, :credentials_revoked}}
    end
  end

  describe "DeviceSocket.connect/3" do
    # No trusted proxies are configured in tests: X-Forwarded-For is ignored.
    test "keeps only the client's address" do
      connect_info = %{
        peer_data: %{address: {127, 0, 0, 1}, port: 1, ssl_cert: nil},
        x_headers: [{"x-forwarded-for", "203.0.113.7"}]
      }

      assert {:ok, socket} =
               CastmillWeb.DeviceSocket.connect(
                 %{"device_id" => Ecto.UUID.generate(), "hardware_id" => "x"},
                 %Phoenix.Socket{},
                 connect_info
               )

      assert socket.assigns == %{device_ip: "127.0.0.1"}
    end
  end
end

defmodule CastmillWeb.PlayerUpdatesTest do
  # The update host is global configuration.
  use CastmillWeb.ConnCase, async: false

  import Phoenix.ChannelTest, except: [push: 3]
  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.DevicesFixtures

  alias Castmill.Organizations
  alias Castmill.PlayerUpdates

  @url "https://update.example.com"
  @keys [
    "android/app/1.3.0/castmill-player-1.3.0.apk",
    "android/app/1.3.0/manifest.json",
    "webos/firmware/SM3C/04.74.90.epk"
  ]

  setup %{conn: conn} do
    previous = Application.get_env(:castmill, PlayerUpdates)

    Application.put_env(:castmill, PlayerUpdates,
      update_url: @url,
      bucket: "updates",
      list_keys: fn _config -> {:ok, @keys} end
    )

    on_exit(fn ->
      if previous,
        do: Application.put_env(:castmill, PlayerUpdates, previous),
        else: Application.delete_env(:castmill, PlayerUpdates)
    end)

    network = network_fixture()
    organization = organization_fixture(%{network_id: network.id})

    device =
      device_fixture(%{
        organization_id: organization.id,
        info: %{"appType" => "android", "appVersion" => "1.2.0"}
      })

    admin = user_fixture(%{network_id: network.id})
    {:ok, _} = Organizations.set_user_role(organization.id, admin.id, :admin)

    %{
      conn: put_req_header(conn, "accept", "application/json"),
      network: network,
      organization: organization,
      device: device,
      admin: admin
    }
  end

  test "the dashboard sees the installed and newest versions", %{
    conn: conn,
    device: device,
    admin: admin
  } do
    assert %{
             "configured" => true,
             "app" => %{"current" => "1.2.0", "latest" => "1.3.0", "available" => true},
             "firmware" => nil
           } =
             conn
             |> assign(:current_user, admin)
             |> get("/dashboard/devices/#{device.id}/updates")
             |> json_response(200)
  end

  test "only users of the device's organization", %{conn: conn, device: device} do
    outsider = user_fixture(%{network_id: network_fixture().id})

    conn
    |> assign(:current_user, outsider)
    |> get("/dashboard/devices/#{device.id}/updates")
    |> response(403)
  end

  test "update commands carry the newest version", %{
    conn: conn,
    device: device,
    admin: admin
  } do
    CastmillWeb.Endpoint.subscribe("devices:#{device.id}")

    conn
    |> assign(:current_user, admin)
    |> post("/dashboard/devices/#{device.id}/commands", %{"command" => "update_app"})
    |> response(200)

    assert_receive %{
      command: "update_app",
      target: %{version: "1.3.0", url: "#{@url}/android/app/1.3.0/manifest.json"}
    }

    build_conn()
    |> assign(:current_user, admin)
    |> post("/dashboard/devices/#{device.id}/commands", %{"command" => "update_firmware"})
    |> response(200)

    assert_receive %{command: "update_firmware"} = message
    refute Map.has_key?(message, :target)
  end

  test "the player's own menu asks for the version to install", %{organization: organization} do
    {:ok, registration} = device_registration_fixture()

    {:ok, {device, token}} =
      Castmill.Devices.register_device(organization.id, registration.pincode, %{name: "LG"})

    {:ok, _} =
      Castmill.Devices.update_device(device, %{
        info: %{
          "appType" => "LG WebOS",
          "hardware" => "43SM3C-BF",
          "environmentVersion" => "04.74.00"
        }
      })

    {:ok, _, socket} =
      CastmillWeb.DeviceSocket
      |> socket("device_id", %{
        device: %{device_id: device.id, hardware_id: "test", device_ip: {127, 0, 0, 1}}
      })
      |> subscribe_and_join(CastmillWeb.DevicesChannel, "devices:#{device.id}", %{
        "token" => token
      })

    ref = Phoenix.ChannelTest.push(socket, "update:target", %{"command" => "update_firmware"})

    assert_reply ref, :ok, %{
      target: %{version: "04.74.90", url: "#{@url}/webos/firmware/SM3C/04.74.90.epk"}
    }

    ref = Phoenix.ChannelTest.push(socket, "update:target", %{"command" => "update_app"})
    assert_reply ref, :ok, %{target: nil}
  end
end

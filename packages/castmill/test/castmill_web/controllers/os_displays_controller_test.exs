defmodule CastmillWeb.OsDisplaysControllerTest do
  use CastmillWeb.ConnCase, async: true

  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.DevicesFixtures

  alias Castmill.Organizations
  alias Castmill.OsDisplays

  @host String.duplicate("ef", 16)

  setup %{conn: conn} do
    network = network_fixture()
    organization = organization_fixture(%{network_id: network.id})
    {:ok, registration} = device_registration_fixture(%{hardware_id: "#{@host}-HDMI-A-1"})

    {:ok, {device, _}} =
      Castmill.Devices.register_device(organization.id, registration.pincode, %{name: "Left"})

    {:ok, device} =
      OsDisplays.record_report(device.id, %{
        "host" => @host,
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
      })

    users =
      for role <- [:admin, :guest] do
        user = user_fixture(%{network_id: network.id})
        {:ok, _} = Organizations.set_user_role(organization.id, user.id, role)
        {role, user}
      end
      |> Map.new()

    %{
      conn: put_req_header(conn, "accept", "application/json"),
      organization: organization,
      device: device,
      users: users
    }
  end

  defp as(conn, user), do: assign(conn, :current_user, user)

  @wall %{"grid" => "2x1", "outputs" => ["HDMI-A-1", "HDMI-A-2"], "bezel" => [20, 0]}

  test "admins see the screens, set a wall and identify", %{
    conn: conn,
    device: device,
    users: users
  } do
    conn = as(conn, users.admin)

    assert %{"displays" => %{"host" => @host, "outputs" => [%{"number" => 1}, %{"number" => 2}]}} =
             conn |> get("/dashboard/devices/#{device.id}/displays") |> json_response(200)

    assert %{"displays" => %{"revision" => 1, "pending" => true, "walls" => [@wall]}} =
             conn
             |> put("/dashboard/devices/#{device.id}/displays", %{"wall" => @wall})
             |> json_response(200)

    Phoenix.PubSub.subscribe(Castmill.PubSub, "devices:#{device.id}")
    assert conn |> post("/dashboard/devices/#{device.id}/displays/identify") |> json_response(200)
    assert_receive %{event: "identify", payload: %{outputs: %{"HDMI-A-1" => 1, "HDMI-A-2" => 2}}}

    # No wall named in the request: refused, the wall stays.
    assert %{"errors" => %{"detail" => "invalid"}} =
             conn |> put("/dashboard/devices/#{device.id}/displays", %{}) |> json_response(422)

    assert %{"displays" => %{"walls" => [_]}} =
             conn |> get("/dashboard/devices/#{device.id}/displays") |> json_response(200)

    assert %{"errors" => %{"detail" => "output_not_available"}} =
             conn
             |> put("/dashboard/devices/#{device.id}/displays", %{
               "wall" => %{@wall | "outputs" => ["HDMI-A-1", "DP-9"]}
             })
             |> json_response(422)
  end

  test "guests can look but not change", %{conn: conn, device: device, users: users} do
    conn = as(conn, users.guest)
    assert conn |> get("/dashboard/devices/#{device.id}/displays") |> json_response(200)

    assert conn
           |> put("/dashboard/devices/#{device.id}/displays", %{"wall" => @wall})
           |> response(403)

    assert conn |> post("/dashboard/devices/#{device.id}/displays/identify") |> response(403)
  end

  test "a device that isn't a Castmill OS device has no screens",
       %{conn: conn, users: users, organization: organization} do
    plain = device_fixture(%{organization_id: organization.id})
    conn = as(conn, users.admin)

    assert %{"displays" => nil} =
             conn |> get("/dashboard/devices/#{plain.id}/displays") |> json_response(200)

    assert conn
           |> put("/dashboard/devices/#{plain.id}/displays", %{"wall" => nil})
           |> response(404)
  end
end

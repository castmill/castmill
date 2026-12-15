defmodule CastmillWeb.DeviceRecoveryControllerTest do
  use CastmillWeb.ConnCase, async: true

  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.DevicesFixtures

  alias Castmill.Devices
  alias Castmill.Organizations

  @roles [:admin, :manager, :member, :editor, :publisher, :device_manager, :guest]

  setup %{conn: conn} do
    network = network_fixture()
    organization = organization_fixture(%{network_id: network.id})
    device = device_fixture(%{organization_id: organization.id})

    users =
      for role <- @roles, into: %{} do
        user = user_fixture(%{network_id: network.id})
        {:ok, _} = Organizations.set_user_role(organization.id, user.id, role)
        {role, user}
      end

    %{conn: put_req_header(conn, "accept", "application/json"), device: device, users: users}
  end

  defp as(conn, user), do: assign(conn, :current_user, user)
  defp path(device), do: "/dashboard/devices/#{device.id}/recovery"

  defp codes(device) do
    Devices.list_devices_events(%{
      device_id: device.id,
      page: 1,
      page_size: 50,
      key: "timestamp",
      direction: "descending"
    })
    |> Enum.map(& &1.code)
  end

  for role <- [:admin, :device_manager] do
    test "#{role} opens and closes a recovery window", %{conn: conn, device: device, users: users} do
      user = users[unquote(role)]

      assert %{"autorecover_until" => until} =
               conn |> as(user) |> put(path(device), %{"minutes" => 60}) |> json_response(200)

      {:ok, until, _} = DateTime.from_iso8601(until)
      assert_in_delta DateTime.diff(until, DateTime.utc_now()), 3600, 5
      assert Devices.get_device(device.id).autorecover_until == until

      assert %{"autorecover_until" => nil} =
               conn |> as(user) |> delete(path(device)) |> json_response(200)

      assert Devices.get_device(device.id).autorecover_until == nil
      assert "recovery_window_opened" in codes(device)
      assert "recovery_window_closed" in codes(device)
    end
  end

  for role <- [:manager, :member, :editor, :publisher, :guest] do
    test "#{role} may not open or close a recovery window", %{
      conn: conn,
      device: device,
      users: users
    } do
      user = users[unquote(role)]
      assert conn |> as(user) |> put(path(device), %{"minutes" => 60}) |> json_response(403)
      assert conn |> as(user) |> delete(path(device)) |> json_response(403)
      assert Devices.get_device(device.id).autorecover_until == nil
    end
  end

  test "an admin of another organization may not", %{conn: conn, device: device} do
    network = network_fixture()
    other = organization_fixture(%{network_id: network.id})
    admin = user_fixture(%{network_id: network.id})
    {:ok, _} = Organizations.set_user_role(other.id, admin.id, :admin)

    assert conn |> as(admin) |> put(path(device), %{"minutes" => 60}) |> json_response(403)
  end

  test "windows are 1 minute to 24 hours", %{conn: conn, device: device, users: users} do
    admin = users[:admin]

    for minutes <- [0, 1441, "60", nil, 9_999_999] do
      assert %{"errors" => %{"minutes" => [_]}} =
               conn
               |> as(admin)
               |> put(path(device), %{"minutes" => minutes})
               |> json_response(422)
    end

    assert conn |> as(admin) |> put(path(device), %{"minutes" => 1440}) |> json_response(200)
  end

  test "an unknown or malformed device id", %{conn: conn, users: users} do
    admin = users[:admin]

    assert conn
           |> as(admin)
           |> put("/dashboard/devices/#{Ecto.UUID.generate()}/recovery", %{"minutes" => 60})
           |> json_response(403)

    assert conn
           |> as(admin)
           |> put("/dashboard/devices/not-a-uuid/recovery", %{"minutes" => 60})
           |> json_response(403)
  end
end

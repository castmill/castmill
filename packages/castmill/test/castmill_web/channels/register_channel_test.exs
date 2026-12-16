defmodule CastmillWeb.RegisterChannelTest do
  use CastmillWeb.ChannelCase

  import Ecto.Query
  import Castmill.DevicesFixtures
  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures

  alias Castmill.Devices
  alias Castmill.Devices.DevicesRegistrations
  alias Castmill.Repo

  setup do
    {:ok, registration} = device_registration_fixture()
    %{registration: registration}
  end

  defp join_register(registration, pincode \\ nil, params \\ %{}) do
    CastmillWeb.DeviceSocket
    |> socket(nil, %{})
    |> subscribe_and_join(
      CastmillWeb.RegisterChannel,
      "register:#{registration.hardware_id}",
      Map.put(params, "pincode", pincode || registration.pincode)
    )
  end

  defp set_registration(registration, fields) do
    DevicesRegistrations
    |> where([d], d.hardware_id == ^registration.hardware_id)
    |> Repo.update_all(set: fields)
  end

  defp expires_at(registration) do
    Devices.get_devices_registration(registration.hardware_id, registration.pincode).expires_at
  end

  defp seconds_ago(seconds),
    do: DateTime.utc_now() |> DateTime.add(-seconds) |> DateTime.truncate(:second)

  # Waits until the channel has handled the messages sent to it so far.
  defp sync(socket), do: :sys.get_state(socket.channel_pid)

  test "joins with the device's pincode and keeps it valid", %{registration: registration} do
    set_registration(registration, expires_at: seconds_ago(-60))

    assert {:ok, _, socket} = join_register(registration)
    sync(socket)

    assert DateTime.diff(expires_at(registration), DateTime.utc_now()) > 59 * 60
  end

  test "refuses another pincode", %{registration: registration} do
    assert {:error, %{reason: "unauthorized"}} = join_register(registration, "WRONGCODE1")
  end

  test "a rejoin revives an expired pincode", %{registration: registration} do
    network = network_fixture()
    organization = organization_fixture(%{network_id: network.id})
    set_registration(registration, expires_at: seconds_ago(60))

    assert {:ok, _, socket} = join_register(registration)
    sync(socket)

    assert {:ok, _} =
             Devices.register_device(organization.id, registration.pincode, %{name: "d"})
  end

  test "keeps extending while the device listens", %{registration: registration} do
    assert {:ok, _, socket} = join_register(registration)
    sync(socket)
    set_registration(registration, expires_at: seconds_ago(60))

    send(socket.channel_pid, :extend_registration)
    sync(socket)

    assert DateTime.compare(expires_at(registration), DateTime.utc_now()) == :gt
  end

  test "tells a device that renews to ask for a new pincode when it is too old",
       %{registration: registration} do
    set_registration(registration,
      inserted_at: seconds_ago(DevicesRegistrations.max_age_seconds() + 60),
      expires_at: seconds_ago(60)
    )

    assert {:ok, _, _socket} = join_register(registration, nil, %{"renews" => true})

    assert_push "registration:expired", %{}
  end

  test "keeps an old pincode valid for players that cannot renew it",
       %{registration: registration} do
    set_registration(registration,
      inserted_at: seconds_ago(DevicesRegistrations.max_age_seconds() + 60),
      expires_at: seconds_ago(60)
    )

    assert {:ok, _, socket} = join_register(registration)
    sync(socket)

    refute_push "registration:expired", %{}
    assert DateTime.compare(expires_at(registration), DateTime.utc_now()) == :gt
  end

  test "tells the device when its pincode was replaced", %{registration: registration} do
    assert {:ok, _, socket} = join_register(registration, nil, %{"renews" => true})
    sync(socket)

    set_registration(registration, pincode: "REPLACED01")
    send(socket.channel_pid, :extend_registration)

    assert_push "registration:expired", %{}
  end

  test "the device still hears that it was registered", %{registration: registration} do
    network = network_fixture()
    organization = organization_fixture(%{network_id: network.id})

    assert {:ok, _, socket} = join_register(registration, nil, %{"renews" => true})
    sync(socket)

    assert {:ok, {device, token}} =
             Devices.register_device(organization.id, registration.pincode, %{name: "Lobby"})

    assert_push "device:registered", %{device: %{id: id, token: ^token}}
    assert id == device.id

    # Claimed: the channel stops extending but stays joined.
    send(socket.channel_pid, :extend_registration)
    sync(socket)
    assert Process.alive?(socket.channel_pid)
    refute_push "registration:expired", %{}
  end
end

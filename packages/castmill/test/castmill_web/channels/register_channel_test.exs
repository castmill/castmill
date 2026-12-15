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

  defp join_registration(registration, secret \\ nil, params \\ %{}) do
    CastmillWeb.DeviceSocket
    |> socket(nil, %{})
    |> subscribe_and_join(
      CastmillWeb.RegisterChannel,
      "registration:#{registration.id}",
      Map.put(params, "secret", secret || registration.secret)
    )
  end

  defp claim(registration) do
    network = network_fixture()
    organization = organization_fixture(%{network_id: network.id})
    Devices.register_device(organization.id, registration.pincode, %{name: "Lobby"})
  end

  test "rechecks a claim missed between lookup and subscription for both proofs" do
    for kind <- [:secret, :pincode] do
      {:ok, registration} = device_registration_fixture()
      socket = socket(CastmillWeb.DeviceSocket, nil, %{})

      {topic, params, proof} =
        case kind do
          :secret ->
            {"registration:#{registration.id}", %{"secret" => registration.secret},
             {:secret, registration.id, registration.secret}}

          :pincode ->
            {"register:#{registration.hardware_id}", %{"pincode" => registration.pincode},
             {:pincode, registration.hardware_id, registration.pincode}}
        end

      assert {:ok, joined} = CastmillWeb.RegisterChannel.join(topic, params, socket)
      assert_receive {:check_claim, ^proof}
      assert {:ok, {device, original_token}} = claim(registration)

      assert {:noreply, joined} =
               CastmillWeb.RegisterChannel.handle_info({:check_claim, proof}, joined)

      assert_push "device:registered", %{device: %{id: id, token: token}}
      assert id == device.id
      assert token != original_token
      assert {:ok, _} = Devices.verify_device_token(device.id, token)

      payload =
        Devices.registered_payload(device, original_token)
        |> Map.put(:__pincode, registration.pincode)

      assert {:noreply, _} =
               CastmillWeb.RegisterChannel.handle_out("device:registered", payload, joined)

      refute_push "device:registered", _
    end
  end

  test "live delivery before the recheck does not reissue credentials",
       %{registration: registration} do
    socket = socket(CastmillWeb.DeviceSocket, nil, %{})

    assert {:ok, joined} =
             CastmillWeb.RegisterChannel.join(
               "registration:#{registration.id}",
               %{"secret" => registration.secret},
               socket
             )

    assert_receive {:check_claim, proof}
    assert {:ok, {device, token}} = claim(registration)
    payload = Devices.registered_payload(device, token)

    assert {:noreply, joined} =
             CastmillWeb.RegisterChannel.handle_out("device:registered", payload, joined)

    assert_push "device:registered", %{device: %{token: ^token}}
    assert {:noreply, _} = CastmillWeb.RegisterChannel.handle_info({:check_claim, proof}, joined)
    refute_push "device:registered", _
    assert {:ok, _} = Devices.verify_device_token(device.id, token)
  end

  describe "registration:<id>" do
    test "joins with the secret, binds the registration and gets the token",
         %{registration: registration} do
      assert {:ok, _, socket} = join_registration(registration, nil, %{"renews" => true})
      sync(socket)

      assert Repo.get_by(DevicesRegistrations, id: registration.id).secret_bound_at
      assert DateTime.diff(expires_at(registration), DateTime.utc_now()) > 59 * 60

      assert {:ok, {device, token}} = claim(registration)
      assert_push "device:registered", %{device: %{id: id, token: ^token}}
      assert id == device.id
    end

    test "refuses a wrong secret or id", %{registration: registration} do
      assert {:error, %{reason: "unauthorized"}} = join_registration(registration, "wrong")

      assert {:error, %{reason: "unauthorized"}} =
               join_registration(%{registration | id: Ecto.UUID.generate()})

      assert {:error, %{reason: "unauthorized"}} =
               join_registration(%{registration | id: "not-a-uuid"})

      refute Repo.get_by(DevicesRegistrations, id: registration.id).secret_bound_at
    end

    test "keeps extending by id after the pincode was renewed", %{registration: registration} do
      assert {:ok, _, socket} = join_registration(registration, nil, %{"renews" => true})
      sync(socket)

      opts = [registration_id: registration.id, registration_secret: registration.secret]

      attrs = %{
        hardware_id: registration.hardware_id,
        device_ip: "1.2.3.4",
        user_agent: "ua",
        version: "1",
        timezone: "UTC"
      }

      assert {:ok, renewed} = Devices.create_device_registration(attrs, opts)
      set_registration(registration, expires_at: seconds_ago(60))

      send(socket.channel_pid, :extend_registration)
      sync(socket)
      refute_push "registration:expired", %{}

      assert DateTime.compare(
               Repo.get_by(DevicesRegistrations, id: registration.id).expires_at,
               DateTime.utc_now()
             ) == :gt

      assert {:ok, {_device, token}} = claim(renewed)
      assert_push "device:registered", %{device: %{token: ^token}}
    end

    test "its maximum age applies even when the player says it doesn't renew",
         %{registration: registration} do
      set_registration(registration,
        inserted_at: seconds_ago(DevicesRegistrations.max_age_seconds() + 60)
      )

      assert {:ok, _, _socket} = join_registration(registration, nil, %{"renews" => false})
      assert_push "registration:expired", %{}
    end

    test "a player that rejoins after missing the claim gets new credentials, once",
         %{registration: registration} do
      assert {:ok, {device, claim_token}} = claim(registration)

      assert {:ok, _, _socket} = join_registration(registration)
      assert_push "device:registered", %{device: %{id: id, token: token}}
      assert id == device.id
      assert token != claim_token
      assert {:ok, _} = Devices.verify_device_token(device.id, token)
      assert {:error, _} = Devices.verify_device_token(device.id, claim_token)

      assert {:error, %{reason: "unauthorized"}} = join_registration(registration)
      assert {:error, %{reason: "unauthorized"}} = join_registration(registration, "wrong")
    end

    test "the claim's credentials are not handed out after the handoff time",
         %{registration: registration} do
      assert {:ok, _} = claim(registration)

      Castmill.Devices.DevicesRegistrationClaim
      |> Repo.update_all(
        set: [
          claimed_at: seconds_ago(Castmill.Devices.DevicesRegistrationClaim.handoff_seconds() + 1)
        ]
      )

      assert {:error, %{reason: "unauthorized"}} = join_registration(registration)
    end

    test "a closed socket leaves a short grace", %{registration: registration} do
      assert {:ok, _, socket} = join_registration(registration)
      sync(socket)

      Process.unlink(socket.channel_pid)
      ref = leave(socket)
      assert_reply ref, :ok
      wait_down(socket.channel_pid)

      remaining = DateTime.diff(expires_at(registration), DateTime.utc_now())
      assert remaining <= DevicesRegistrations.grace_seconds()
    end
  end

  describe "register:<hardware_id> (older players)" do
    test "is refused once the registration is bound to its secret",
         %{registration: registration} do
      assert {:ok, _, _} = join_registration(registration)
      assert {:error, %{reason: "unauthorized"}} = join_register(registration)
    end

    test "a socket that joined with an older pincode doesn't get the token",
         %{registration: registration} do
      # A stranger joined with the pincode of an earlier registration of this
      # hardware id...
      assert {:ok, _, stale} = join_register(registration)
      sync(stale)

      # ...which lapsed and was replaced by the device's own.
      set_registration(registration, expires_at: seconds_ago(1))

      {:ok, current} =
        device_registration_fixture(%{hardware_id: registration.hardware_id})

      assert {:ok, _, fresh} = join_register(current)
      sync(fresh)

      assert {:ok, {_device, token}} = claim(current)

      # One push only: the fresh socket's. Both sockets share this test
      # process, so count the pushes.
      assert_push "device:registered", %{device: %{token: ^token}} = payload
      refute Map.has_key?(payload, :__pincode)
      refute_push "device:registered", %{}
    end

    test "a player that rejoins with the claimed pincode gets new credentials, once",
         %{registration: registration} do
      assert {:ok, {device, claim_token}} = claim(registration)

      assert {:ok, _, _socket} = join_register(registration)
      assert_push "device:registered", %{device: %{id: id, token: token}}
      assert id == device.id
      assert token != claim_token

      assert {:error, %{reason: "unauthorized"}} = join_register(registration)
    end

    test "a claimed registration bound to its secret is not handed out by pincode",
         %{registration: registration} do
      assert {:ok, _, socket} = join_registration(registration)
      sync(socket)
      assert {:ok, {_device, token}} = claim(registration)
      assert_push "device:registered", %{device: %{token: ^token}}

      assert {:error, %{reason: "unauthorized"}} = join_register(registration)
    end

    test "the pincode may be typed in lowercase", %{registration: registration} do
      assert {:ok, _, socket} = join_register(registration, String.downcase(registration.pincode))
      sync(socket)
      assert {:ok, {_device, token}} = claim(registration)
      assert_push "device:registered", %{device: %{token: ^token}}
    end

    test "a closed socket leaves a short grace", %{registration: registration} do
      assert {:ok, _, socket} = join_register(registration)
      sync(socket)

      Process.unlink(socket.channel_pid)
      ref = leave(socket)
      assert_reply ref, :ok
      wait_down(socket.channel_pid)

      remaining = DateTime.diff(expires_at(registration), DateTime.utc_now())
      assert remaining <= DevicesRegistrations.grace_seconds()
    end

    test "no longer relays shouts", %{registration: registration} do
      assert {:ok, _, socket} = join_register(registration)
      push(socket, "shout", %{"device" => %{"token" => "forged"}})
      refute_broadcast "shout", %{}
    end
  end

  defp wait_down(pid) do
    ref = Process.monitor(pid)
    assert_receive {:DOWN, ^ref, _, _, _}
  end
end

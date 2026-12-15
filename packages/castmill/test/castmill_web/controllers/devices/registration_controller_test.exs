defmodule CastmillWeb.RegistrationControllerTest do
  # Not async: the rate limiter and the trusted proxies are global.
  use CastmillWeb.ConnCase, async: false

  import Castmill.DevicesFixtures
  import Ecto.Query
  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures

  alias Castmill.Devices
  alias Castmill.Devices.DevicesRegistrations
  alias Castmill.Repo

  setup do
    Castmill.RateLimiter.clear()
    previous = Application.get_env(:castmill, :trusted_proxies, [])
    on_exit(fn -> Application.put_env(:castmill, :trusted_proxies, previous) end)
    :ok
  end

  defp register(conn \\ build_conn(), params) do
    conn
    |> put_req_header("accept", "application/json")
    |> put_req_header("user-agent", "some user agent")
    |> post("/registrations", Map.merge(%{"timezone" => "Europe/Stockholm"}, params))
  end

  defp from_ip(ip), do: %{build_conn() | remote_ip: ip}

  test "returns a pincode with the registration's id and secret" do
    conn = register(%{"hardware_id" => "reg-hw-1"})

    assert %{
             "data" => %{
               "hardware_id" => "reg-hw-1",
               "pincode" => pincode,
               "registration_id" => id,
               "registration_secret" => secret
             }
           } = json_response(conn, 201)

    assert byte_size(pincode) == 10
    assert Devices.get_device_registration_by_secret(id, secret)
  end

  test "a live registration is not replaced, and its pincode is never returned, without its secret" do
    %{"data" => first} = register(%{"hardware_id" => "reg-hw-2"}) |> json_response(201)

    conn = register(%{"hardware_id" => "reg-hw-2"})
    body = json_response(conn, 409)
    assert %{"error_code" => "registration_in_use", "retry_after" => retry_after} = body
    refute Map.has_key?(body, "data")
    refute inspect(body) =~ first["pincode"]
    assert retry_after in 1..120
    assert get_resp_header(conn, "retry-after") == [Integer.to_string(retry_after)]

    # The requester renews it with its secret: same id, new pincode.
    conn =
      register(%{
        "hardware_id" => "reg-hw-2",
        "registration_id" => first["registration_id"],
        "registration_secret" => first["registration_secret"]
      })

    assert %{"data" => renewed} = json_response(conn, 201)
    assert renewed["registration_id"] == first["registration_id"]
    assert renewed["pincode"] != first["pincode"]
  end

  test "a registration that is no longer live can be replaced" do
    %{"data" => first} = register(%{"hardware_id" => "reg-hw-3"}) |> json_response(201)

    from(r in DevicesRegistrations, where: r.hardware_id == "reg-hw-3")
    |> Repo.update_all(set: [expires_at: DateTime.add(DateTime.utc_now(), -1, :second)])

    assert %{"data" => second} = register(%{"hardware_id" => "reg-hw-3"}) |> json_response(201)
    assert second["registration_id"] != first["registration_id"]
  end

  test "rejects requests without a hardware id, or with an overlong one" do
    assert json_response(register(%{"hardware_id" => nil}), 400)
    assert json_response(register(%{"hardware_id" => String.duplicate("a", 256)}), 422)
  end

  test "is rate-limited per client address" do
    for n <- 1..120 do
      assert register(from_ip({10, 77, 0, 1}), %{"hardware_id" => "rl-#{n}"}).status == 201
    end

    conn = register(from_ip({10, 77, 0, 1}), %{"hardware_id" => "rl-121"})
    assert %{"error_code" => "rate_limited"} = json_response(conn, 429)
    assert get_resp_header(conn, "retry-after") == ["60"]

    # Another address is not affected.
    assert register(from_ip({10, 77, 0, 2}), %{"hardware_id" => "rl-other"}).status == 201
  end

  test "records the client address from X-Forwarded-For only behind a trusted proxy" do
    forwarded = fn hardware_id ->
      {127, 0, 0, 1}
      |> from_ip()
      |> put_req_header("x-forwarded-for", "203.0.113.9")
      |> register(%{"hardware_id" => hardware_id})
    end

    Application.put_env(:castmill, :trusted_proxies, [])
    assert forwarded.("xff-1").status == 201
    assert Repo.get(DevicesRegistrations, "xff-1").device_ip == "127.0.0.1"

    Application.put_env(:castmill, :trusted_proxies, ["127.0.0.1"])
    assert forwarded.("xff-2").status == 201
    assert Repo.get(DevicesRegistrations, "xff-2").device_ip == "203.0.113.9"

    # The device keeps it as its address when claimed.
    network = network_fixture()
    organization = organization_fixture(%{network_id: network.id})
    pincode = Repo.get(DevicesRegistrations, "xff-2").pincode
    {:ok, {device, _}} = Devices.register_device(organization.id, pincode, %{name: "d"})
    assert device.last_ip == "203.0.113.9"
  end

  test "records an IPv6 client address" do
    assert register(from_ip({0x2001, 0xDB8, 0, 0, 0, 0, 0, 1}), %{"hardware_id" => "v6"}).status ==
             201

    assert Repo.get(DevicesRegistrations, "v6").device_ip == "2001:db8::1"
  end

  describe "recovery" do
    setup do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      user = user_fixture()
      {:ok, registration} = device_registration_fixture(%{hardware_id: "recover-hw"})

      {:ok, {device, token}} =
        Devices.register_device(organization.id, registration.pincode, %{name: "Lobby"})

      %{device: device, token: token, user: user}
    end

    test "is blocked while the owner hasn't allowed it, even from the device's address", %{
      device: device
    } do
      [a, b, c, d] = device.last_ip |> String.split(".") |> Enum.map(&String.to_integer/1)
      conn = register(from_ip({a, b, c, d}), %{"hardware_id" => "recover-hw"})

      assert %{"error_code" => "recovery_blocked"} = json_response(conn, 403)
    end

    test "works once while allowed: the window closes when the player connects", %{
      device: device,
      user: user
    } do
      {:ok, _} = Devices.open_recovery_window(device, user, 60)

      assert %{"data" => %{"id" => id}} =
               register(%{"hardware_id" => "recover-hw"}) |> json_response(200)

      # A lost response: the player asks again.
      assert %{"data" => %{"id" => ^id, "token" => token}} =
               register(%{"hardware_id" => "recover-hw"}) |> json_response(200)

      assert id == device.id
      assert {:ok, joined} = Devices.verify_device_token(device.id, token)
      :ok = Devices.complete_recovery(joined)

      assert %{"error_code" => "recovery_blocked"} =
               register(%{"hardware_id" => "recover-hw"}) |> json_response(403)
    end
  end

  test "the requester of a claimed registration gets its credentials, once" do
    %{"data" => grant} = register(%{"hardware_id" => "claimed-hw"}) |> json_response(201)
    organization = organization_fixture(%{network_id: network_fixture().id})

    {:ok, {device, _token}} =
      Devices.register_device(organization.id, grant["pincode"], %{name: "Lobby"})

    proof = %{
      "hardware_id" => "claimed-hw",
      "registration_id" => grant["registration_id"],
      "registration_secret" => grant["registration_secret"]
    }

    # Without the secret it is an ordinary recovery request.
    assert %{"error_code" => "recovery_blocked"} =
             register(%{"hardware_id" => "claimed-hw"}) |> json_response(403)

    assert %{"data" => %{"id" => id, "token" => token}} = register(proof) |> json_response(200)
    assert id == device.id
    assert {:ok, _} = Devices.verify_device_token(device.id, token)

    assert %{"error_code" => "recovery_blocked"} = register(proof) |> json_response(403)
  end

  test "logs no hardware id" do
    # Production logs at :info (Ecto's queries, at :debug, carry parameters).
    # Not async: the level is global.
    level = Logger.level()
    Logger.configure(level: :info)
    on_exit(fn -> Logger.configure(level: level) end)

    log =
      ExUnit.CaptureLog.capture_log([level: :info], fn ->
        assert register(%{"hardware_id" => "secret-hardware-id-42"}).status == 201
        assert register(%{"hardware_id" => "secret-hardware-id-42"}).status == 409
      end)

    assert log =~ "Registration pincode issued"
    refute log =~ "secret-hardware-id-42"
  end
end

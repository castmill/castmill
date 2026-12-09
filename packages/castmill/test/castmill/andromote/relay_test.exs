defmodule Castmill.Andromote.RelayTest do
  use Castmill.DataCase, async: false

  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.DevicesFixtures

  alias Castmill.Andromote
  alias Castmill.Andromote.{Bridge, Event, Relay, Session}
  alias Castmill.Repo

  setup do
    network = network_fixture()
    organization = organization_fixture(%{network_id: network.id})
    user = user_fixture(%{organization_id: organization.id})
    {:ok, _} = Castmill.Organizations.add_user(organization.id, user.id, :admin)
    token = "device-token-#{System.unique_integer([:positive])}"
    device = device_fixture(%{organization_id: organization.id, token: token})

    {:active, _, _} =
      Andromote.enroll(
        %{
          "hardware_id" => device.hardware_id,
          "enrollment_secret" => String.duplicate("s", 32),
          "device_id" => device.id,
          "device_token" => token
        },
        nil
      )

    {:ok, session} = Andromote.create_session(device.id, user.id)

    on_exit(fn ->
      for {_, pid, _, _} <- DynamicSupervisor.which_children(Castmill.Andromote.RelaySupervisor) do
        DynamicSupervisor.terminate_child(Castmill.Andromote.RelaySupervisor, pid)
      end
    end)

    %{session: session, device: device, user: user}
  end

  # A peer process that forwards relay messages to the test process.
  defp peer(tag) do
    test = self()

    spawn_link(fn ->
      loop = fn loop ->
        receive do
          {:andromote_relay, kind, frame} ->
            send(test, {tag, kind, IO.iodata_to_binary(frame)})
            loop.(loop)

          {:send, relay, role, frame} ->
            send(relay, {:peer_in, role, self(), frame})
            loop.(loop)

          :block ->
            receive do
              :unblock -> loop.(loop)
            end
        end
      end

      loop.(loop)
    end)
  end

  defp json(<<_type, json::binary>>), do: Jason.decode!(json)
  defp json(iodata), do: iodata |> IO.iodata_to_binary() |> json()

  defp flush_viewer_deltas do
    receive do
      {:viewer, :frame, <<0x02, 0, _::binary>>} -> flush_viewer_deltas()
    after
      50 -> :ok
    end
  end

  defp frame(flags, data \\ "x"), do: <<0x02, flags, 1::64, data::binary>>

  defp join_relay(session, role, pid, meta \\ %{}) do
    {:ok, relay} = Relay.join(session, role, pid, meta)
    relay
  end

  test "device join activates the session and frames flow both ways", %{session: session} do
    device = peer(:device)
    viewer = peer(:viewer)
    relay = join_relay(session, "device", device)
    assert Repo.get!(Session, session.id).status == "active"

    join_relay(session, "viewer", viewer, %{user_id: session.user_id, ip: "9.9.9.9"})
    assert_receive {:device, :frame, <<0x40, _::binary>> = peer_msg}
    assert json(peer_msg) == %{"t" => "peer", "role" => "viewer", "state" => "connected"}
    assert_receive {:device, :frame, <<0x10, _::binary>> = keyframe}
    assert json(keyframe) == %{"t" => "keyframe"}

    send(device, {:send, relay, "device", <<0x01, ~s({"codec":"h264"})>>})
    assert_receive {:viewer, :frame, <<0x01, _::binary>>}

    send(viewer, {:send, relay, "viewer", <<0x10, ~s({"t":"touch","x":0.5})>>})
    assert_receive {:device, :frame, <<0x10, ~s({"t":"touch","x":0.5})>>}

    send(device, {:send, relay, "device", <<0x20, 7::32, 0::64, "abc">>})
    assert_receive {:viewer, :frame, <<0x20, 7::32, 0::64, "abc">>}

    # Device-only frame types sent by the viewer are dropped.
    send(viewer, {:send, relay, "viewer", <<0x02, 1, 0::64>>})
    refute_receive {:device, :frame, <<0x02, _::binary>>}, 50
  end

  test "a late viewer gets the cached hello and configs and a fresh key frame", %{
    session: session
  } do
    device = peer(:device)
    relay = join_relay(session, "device", device)

    hello = <<0x11, ~s({"sdk_int":19,"t":"hello"})>>
    config = <<0x01, ~s({"codec":"h264","width":1280})>>
    csd = frame(2, "csd")
    key = frame(1, "key")

    for f <- [hello, config, csd, key, frame(0, "delta")],
        do: send(device, {:send, relay, "device", f})

    :sys.get_state(relay)
    viewer = peer(:viewer)
    join_relay(session, "viewer", viewer)

    assert_receive {:viewer, :frame, ^hello}
    assert_receive {:viewer, :frame, ^config}
    assert_receive {:viewer, :frame, ^csd}
    # Cached key frames are stale (and large): a fresh one is requested instead.
    refute_receive {:viewer, :frame, ^key}, 50
    refute_receive {:viewer, :frame, <<0x02, 0, _::binary>>}, 50
    assert_receive {:device, :frame, <<0x10, ~s({"t":"keyframe"})>>}
  end

  test "a congested viewer gets no video until it drains, then a fresh key frame", %{
    session: session
  } do
    device = peer(:device)
    viewer = peer(:viewer)
    relay = join_relay(session, "device", device)
    join_relay(session, "viewer", viewer)
    assert_receive {:device, :frame, <<0x10, _::binary>>}

    send(viewer, :block)
    for _ <- 1..12, do: send(relay, {:peer_in, "device", device, frame(0)})
    assert :sys.get_state(relay).dropping
    # Rate-limited: one congestion signal for the whole burst.
    assert_receive {:device, :frame, <<0x10, ~s({"t":"congestion"})>>}
    refute_receive {:device, :frame, <<0x10, ~s({"t":"congestion"})>>}, 50
    # Dropped frames are acknowledged for the viewer so the device's flow window advances.
    assert_receive {:device, :frame, <<0x10, _::binary>> = ack}
    assert json(ack) == %{"t" => "ack", "pts" => 1}

    # Key frames are also held back while the link is congested.
    send(relay, {:peer_in, "device", device, frame(1, "key")})
    assert :sys.get_state(relay).dropping

    send(viewer, :unblock)
    assert_receive {:viewer, :frame, <<0x02, 0, _::binary>>}
    flush_viewer_deltas()
    refute_receive {:viewer, :frame, <<0x02, 1, _::64, "key">>}, 50

    send(relay, {:peer_in, "device", device, frame(0)})
    assert_receive {:device, :frame, <<0x10, ~s({"t":"keyframe"})>>}
    send(relay, {:peer_in, "device", device, frame(1, "key")})
    assert_receive {:viewer, :frame, <<0x02, 1, _::64, "key">>}
    refute :sys.get_state(relay).dropping
  end

  test "a second peer of the same role replaces the first", %{session: session} do
    first = peer(:first)
    second = peer(:second)
    join_relay(session, "viewer", first)
    join_relay(session, "viewer", second)
    assert_receive {:first, :close, close}
    assert json(close) == %{"t" => "replaced"}
  end

  test "ending the session closes both peers", %{session: session} do
    device = peer(:device)
    viewer = peer(:viewer)
    relay = join_relay(session, "device", device)
    join_relay(session, "viewer", viewer)
    ref = Process.monitor(relay)

    Andromote.end_session(session.id, "stopped")
    assert_receive {:device, :close, close}
    assert json(close) == %{"t" => "ended", "reason" => "stopped"}
    assert_receive {:viewer, :close, _}
    assert_receive {:DOWN, ^ref, :process, _, :normal}
  end

  test "audits file and clipboard controls without contents", %{session: session, device: device} do
    device_peer = peer(:device)
    viewer = peer(:viewer)
    relay = join_relay(session, "device", device_peer)
    join_relay(session, "viewer", viewer, %{user_id: session.user_id, ip: "9.9.9.9"})

    for msg <- [
          %{t: "fs_download", req: 1, transfer: 1, path: "/sdcard/a.log"},
          %{t: "fs_upload", req: 2, transfer: 2, path: "/sdcard/b.apk", size: 10},
          %{t: "fs_rename", req: 3, from: "/a", to: "/b"},
          %{t: "fs_list", req: 4, path: "/"},
          %{t: "clipboard_set", text: "secret text"}
        ] do
      send(relay, {:peer_in, "viewer", viewer, <<0x10, Jason.encode!(msg)::binary>>})
    end

    send(relay, {:peer_in, "device", device_peer, <<0x11, ~s({"t":"clipboard","text":"x"})>>})
    :sys.get_state(relay)
    Andromote.end_session(session.id, "stopped")
    ref = Process.monitor(relay)
    assert_receive {:DOWN, ^ref, _, _, _}

    events =
      Repo.all(
        from(e in Event,
          where:
            e.device_id == ^device.id and
              e.event_type not in [
                "enrolled",
                "session_requested",
                "session_started",
                "session_ended"
              ],
          order_by: e.inserted_at
        )
      )

    assert Enum.map(events, &{&1.event_type, &1.metadata}) == [
             {"file_download", %{"path" => "/sdcard/a.log"}},
             {"file_upload", %{"path" => "/sdcard/b.apk", "size" => 10}},
             {"file_rename", %{"from" => "/a", "to" => "/b"}},
             {"clipboard_to_device", %{"length" => 11}},
             {"clipboard_from_device", %{"count" => 1}}
           ]

    assert Enum.at(events, 0).ip == "9.9.9.9"
    refute inspect(events) =~ "secret text"
  end

  test "ends the session when the device does not join in time", %{session: session} do
    viewer = peer(:viewer)
    {:ok, relay} = Relay.ensure_started(session)
    :ok = GenServer.call(relay, {:join, "viewer", viewer, %{}})
    send(relay, {:grace_expired, "device"})
    assert_receive {:viewer, :close, close}
    assert json(close) == %{"t" => "ended", "reason" => "device_unreachable"}
  end

  test "peer disconnects are announced to the other peer", %{session: session} do
    device = peer(:device)
    relay = join_relay(session, "device", device)
    viewer = spawn(fn -> Process.sleep(:infinity) end)
    join_relay(session, "viewer", viewer)
    Process.exit(viewer, :kill)
    assert_receive {:device, :frame, <<0x40, _::binary>> = connected}
    assert json(connected)["state"] == "connected"
    assert_receive {:device, :frame, <<0x40, _::binary>> = disconnected}
    assert json(disconnected) == %{"t" => "peer", "role" => "viewer", "state" => "disconnected"}
    assert Map.has_key?(:sys.get_state(relay).timers, "viewer")
  end

  describe "relay socket transport" do
    alias CastmillWeb.AndromoteRelaySocket, as: Socket

    test "rejects invalid tokens" do
      assert :error = Socket.connect(%{params: %{"token" => "nope"}, connect_info: %{}})
    end

    test "attaches, forwards early and later frames and closes on end", %{session: session} do
      device = peer(:device)
      join_relay(session, "device", device)

      token = Andromote.sign_relay_token(session.id, "viewer", session.user_id)

      {:ok, state} =
        Socket.connect(%{
          params: %{"token" => token},
          connect_info: %{peer_data: %{address: {127, 0, 0, 1}, port: 1, ssl_cert: nil}}
        })

      assert state.ip == "127.0.0.1"
      {:ok, state} = Socket.init(state)
      {:ok, state} = Socket.handle_in({<<0x10, ~s({"t":"ping"})>>, opcode: :binary}, state)
      {:ok, state} = Socket.handle_in({"text", opcode: :text}, state)
      assert_receive :attach
      {:ok, state} = Socket.handle_info(:attach, state)
      assert is_pid(state.handle)
      assert_receive {:device, :frame, <<0x10, ~s({"t":"ping"})>>}

      {:ok, state} = Socket.handle_in({<<0x10, ~s({"t":"keyframe"})>>, opcode: :binary}, state)
      assert_receive {:device, :frame, <<0x10, ~s({"t":"keyframe"})>>}

      assert {:push, {:binary, "abc"}, ^state} =
               Socket.handle_info({:andromote_relay, :frame, "abc"}, state)

      assert {:push, {:binary, "bye"}, _} =
               Socket.handle_info({:andromote_relay, :close, "bye"}, state)

      assert_receive :stop
    end

    test "closes with error when the relay is on another node without a bridge", %{
      session: session
    } do
      Repo.get!(Session, session.id)
      |> Ecto.Changeset.change(
        relay_node: "local:other",
        relay_seen_at: DateTime.truncate(DateTime.utc_now(), :second)
      )
      |> Repo.update!()

      token = Andromote.sign_relay_token(session.id, "device")
      {:ok, state} = Socket.connect(%{params: %{"token" => token}, connect_info: %{}})
      {:push, {:binary, frame}, _} = Socket.handle_info(:attach, state)
      assert json(frame) == %{"t" => "ended", "reason" => "error"}
    end
  end

  describe "bridge" do
    setup do
      previous = Application.get_env(:castmill, Bridge)
      {:ok, listener} = Bridge.Listener.start_link(port: 0)
      port = Bridge.Listener.port(listener)
      Application.put_env(:castmill, Bridge, port: port, host: "127.0.0.1", secret: "test-secret")

      on_exit(fn ->
        if previous,
          do: Application.put_env(:castmill, Bridge, previous),
          else: Application.delete_env(:castmill, Bridge)
      end)

      %{port: port}
    end

    test "handshake MACs are verified" do
      signed =
        Bridge.sign_handshake(%{"session" => "s", "role" => "viewer", "user" => nil, "ip" => nil})

      assert {:ok, _} = Bridge.verify_handshake(signed)
      assert {:error, :bad_mac} = Bridge.verify_handshake(%{signed | "role" => "device"})

      old =
        Bridge.sign_handshake(
          %{"session" => "s", "role" => "viewer"},
          System.system_time(:second) - 120
        )

      assert {:error, :expired} = Bridge.verify_handshake(old)
      assert {:error, :bad_handshake} = Bridge.verify_handshake(%{})
    end

    test "a peer on another node reaches the home node's relay", %{session: session, port: port} do
      home = "127.0.0.1:#{port}"
      assert Bridge.node_id() == home

      device = peer(:device)
      {:ok, _relay} = Bridge.attach(session, "device", device, %{})
      assert Repo.get!(Session, session.id).relay_node == home

      viewer = peer(:viewer)

      {:ok, client} =
        Bridge.Client.start_link(viewer, home, session.id, "viewer", %{user_id: session.user_id})

      assert_receive {:device, :frame, <<0x40, _::binary>>}, 1_000
      assert_receive {:device, :frame, <<0x10, ~s({"t":"keyframe"})>>}, 1_000

      send(client, {:peer_in, "viewer", viewer, <<0x10, ~s({"t":"nav","action":"home"})>>})
      assert_receive {:device, :frame, <<0x10, ~s({"t":"nav","action":"home"})>>}, 1_000

      relay = Relay.whereis(session.id)
      send(relay, {:peer_in, "device", device, <<0x01, ~s({"codec":"jpeg"})>>})
      assert_receive {:viewer, :frame, <<0x01, ~s({"codec":"jpeg"})>>}, 1_000

      ref = Process.monitor(client)
      Andromote.end_session(session.id, "stopped")
      assert_receive {:viewer, :close, close}, 1_000
      assert json(close)["reason"] == "stopped"
      assert_receive {:DOWN, ^ref, :process, _, _}, 1_000
    end

    test "a bad handshake is refused", %{port: port} do
      {:ok, sock} = :gen_tcp.connect(~c"127.0.0.1", port, Bridge.tcp_opts(), 1_000)
      :ok = :gen_tcp.send(sock, Jason.encode!(%{"session" => "x", "mac" => "bad", "ts" => 0}))
      assert {:ok, <<1, frame::binary>>} = :gen_tcp.recv(sock, 0, 1_000)
      assert json(frame)["reason"] == "error"
    end
  end
end

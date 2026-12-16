defmodule Castmill.AndromoteTest do
  use Castmill.DataCase, async: false

  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.DevicesFixtures

  alias Castmill.Andromote
  alias Castmill.Andromote.{Installation, Session, Event, Notifier}
  alias Castmill.Repo

  @secret "0123456789abcdef0123456789abcdef"

  setup do
    network = network_fixture()
    organization = organization_fixture(%{network_id: network.id})
    user = user_fixture(%{organization_id: organization.id})
    token = "device-token-#{System.unique_integer([:positive])}"
    device = device_fixture(%{organization_id: organization.id, token: token})
    %{device: device, device_token: token, user: user, organization: organization}
  end

  defp enroll(device, extra \\ %{}) do
    Andromote.enroll(
      Map.merge(
        %{"hardware_id" => device.hardware_id, "enrollment_secret" => @secret, "sdk_int" => 30},
        extra
      ),
      "10.0.0.1"
    )
  end

  defp activate(device, token) do
    {:active, inst, raw} =
      enroll(device, %{"device_id" => device.id, "device_token" => token})

    {inst, raw}
  end

  defp event_types(device_id) do
    Repo.all(
      from(e in Event,
        where: e.device_id == ^device_id,
        order_by: e.inserted_at,
        select: e.event_type
      )
    )
  end

  describe "enroll/2" do
    test "rejects missing or short secrets", %{device: device} do
      assert {:error, :invalid} = Andromote.enroll(%{"hardware_id" => device.hardware_id}, nil)

      assert {:error, :invalid} =
               Andromote.enroll(
                 %{"hardware_id" => device.hardware_id, "enrollment_secret" => "short"},
                 nil
               )
    end

    test "unknown hardware id" do
      assert {:error, :unknown_device} =
               Andromote.enroll(%{"hardware_id" => "nope", "enrollment_secret" => @secret}, nil)
    end

    test "zero-touch with the player's token issues an active token", %{
      device: device,
      device_token: token
    } do
      {inst, raw} = activate(device, token)

      assert inst.status == "active"
      assert inst.enrollment_method == "player_token"
      assert inst.sdk_int == 30
      assert inst.token_hash == Andromote.hash_secret(raw)
      refute inst.token_hash == raw
      assert Andromote.authenticate_token(raw).id == inst.id
      assert event_types(device.id) == ["enrolled"]
    end

    test "zero-touch requires the token's device to have the same hardware id", %{
      device: device,
      device_token: token,
      organization: organization
    } do
      other = device_fixture(%{organization_id: organization.id})

      assert {:pending, inst} =
               enroll(other, %{"device_id" => device.id, "device_token" => token})

      assert inst.device_id == other.id
    end

    test "a wrong player token falls back to approval", %{device: device} do
      assert {:pending, inst} =
               enroll(device, %{"device_id" => device.id, "device_token" => "wrong"})

      assert inst.status == "pending"
      assert inst.enrollment_method == "approval"
      assert is_nil(inst.token_hash)
      assert event_types(device.id) == ["enrollment_pending"]
    end

    test "approval flow: pending, approve, enroll with the same secret", %{
      device: device,
      user: user
    } do
      assert {:pending, _} = enroll(device)
      assert {:ok, inst} = Andromote.approve(device.id, user.id)
      assert inst.status == "active"
      assert inst.approved_by_user_id == user.id
      # Not reachable until the agent has fetched its token.
      refute Andromote.online?(inst)

      assert {:pending, _} = enroll(device, %{"enrollment_secret" => String.duplicate("x", 32)})
      assert {:active, inst, raw} = enroll(device)
      assert Andromote.online?(inst)
      assert Andromote.authenticate_token(raw)
      assert {:error, :invalid_state} = Andromote.approve(device.id, user.id)
    end

    test "every successful enroll rotates the token", %{device: device, device_token: token} do
      {_inst, first} = activate(device, token)
      assert {:active, _, second} = enroll(device)
      refute first == second
      refute Andromote.authenticate_token(first)
      assert Andromote.authenticate_token(second)
    end

    test "revoked installations stay revoked until re-approved", %{
      device: device,
      device_token: token,
      user: user
    } do
      {_inst, raw} = activate(device, token)
      assert {:ok, %Installation{status: "revoked"}} = Andromote.revoke(device.id, user.id)
      refute Andromote.authenticate_token(raw)

      assert {:error, :revoked} =
               enroll(device, %{"device_id" => device.id, "device_token" => token})

      assert {:ok, _} = Andromote.approve(device.id, user.id)
      assert {:active, _, _} = enroll(device)
    end

    test "unauthenticated enrolls cannot replace a pending or revoked installation's secret", %{
      device: device,
      device_token: token,
      user: user
    } do
      other = %{"enrollment_secret" => String.duplicate("x", 32), "model" => "Attacker"}

      {:pending, _} = enroll(device, %{"model" => "Original"})
      assert {:pending, inst} = enroll(device, other)
      assert inst.model == "Original"
      assert {:ok, _} = Andromote.approve(device.id, user.id)
      assert {:pending, _} = enroll(device, other)
      assert {:active, _, _} = enroll(device)

      {:ok, _} = Andromote.revoke(device.id, user.id)
      assert {:error, :revoked} = enroll(device, other)
      assert Andromote.get_installation(device.id).model == "Original"
      assert {:ok, _} = Andromote.approve(device.id, user.id)
      assert {:pending, _} = enroll(device, other)
      assert {:active, _, _} = enroll(device)

      # The player's token still proves ownership after a reinstall.
      assert {:active, _, _} =
               enroll(
                 device,
                 Map.merge(other, %{"device_id" => device.id, "device_token" => token})
               )
    end

    test "revoking a revoked installation removes it so a reinstalled agent can enroll again", %{
      device: device,
      device_token: token,
      user: user
    } do
      activate(device, token)
      {:ok, %Installation{status: "revoked"}} = Andromote.revoke(device.id, user.id)
      assert {:ok, nil} = Andromote.revoke(device.id, user.id)
      refute Andromote.get_installation(device.id)

      assert {:pending, _} = enroll(device, %{"enrollment_secret" => String.duplicate("y", 32)})
    end

    test "revoking a pending installation removes it", %{device: device, user: user} do
      {:pending, _} = enroll(device)
      assert {:ok, nil} = Andromote.revoke(device.id, user.id)
      refute Andromote.get_installation(device.id)
      assert {:error, :not_found} = Andromote.revoke(device.id, user.id)
    end
  end

  describe "heartbeat/3 and status/1" do
    test "updates metadata, drops unknown keys and computes online", %{
      device: device,
      device_token: token
    } do
      {inst, _} = activate(device, token)
      stale = DateTime.add(DateTime.utc_now(), -120, :second) |> DateTime.truncate(:second)
      inst = inst |> Ecto.Changeset.change(last_seen_at: stale) |> Repo.update!()
      refute Andromote.online?(inst)

      Phoenix.PubSub.subscribe(Castmill.PubSub, "device_updates:#{device.id}")

      inst =
        Andromote.heartbeat(inst, %{
          "agent_version" => "1.2.3",
          "root_mode" => "su",
          "capabilities" => %{"h264" => true, "evil" => true, "files" => "yes"},
          "screen" => %{"width" => 1920, "height" => 1080, "bogus" => 1}
        })

      assert inst.agent_version == "1.2.3"
      assert inst.capabilities == %{"h264" => true}
      assert inst.screen == %{"width" => 1920, "height" => 1080}
      assert Andromote.online?(inst)

      assert_receive %{
        andromote: %{installation: %{online: true, agent_version: "1.2.3"}, session: nil}
      }
    end

    test "status without an installation", %{device: device} do
      assert Andromote.status(device.id) == %{installation: nil, session: nil}
    end
  end

  describe "sessions" do
    setup %{device: device, device_token: token} do
      {inst, raw} = activate(device, token)
      %{installation: inst, andromote_token: raw}
    end

    test "requires an active installation", %{organization: organization, user: user} do
      other = device_fixture(%{organization_id: organization.id})
      assert {:error, :not_enrolled} = Andromote.create_session(other.id, user.id)
    end

    test "create notifies the device and replaces the previous session", %{
      device: device,
      user: user
    } do
      Notifier.subscribe(Andromote.installation_topic(Andromote.get_installation(device.id).id))

      {:ok, first} =
        Andromote.create_session(device.id, user.id,
          ip: "1.2.3.4",
          video: %{"fps" => 15, "codec" => "vp9"}
        )

      assert first.status == "requested"

      assert first.video == %{
               "codec" => "h264",
               "max_size" => 1280,
               "bitrate" => 2_000_000,
               "fps" => 15
             }

      first_id = first.id
      assert_receive {:andromote, "session_requested", %{"session_id" => ^first_id}}

      Notifier.subscribe("andromote:session:#{first.id}")
      {:ok, second} = Andromote.create_session(device.id, user.id)
      assert_receive {:andromote, "ended", %{"reason" => "replaced"}}
      assert Repo.get!(Session, first.id).end_reason == "replaced"
      assert Andromote.get_open_session(device.id).id == second.id
    end

    test "activate and end record duration and audit events", %{device: device, user: user} do
      {:ok, session} = Andromote.create_session(device.id, user.id)
      assert :ok = Andromote.activate_session(session.id)
      assert Repo.get!(Session, session.id).status == "active"

      assert {:ok, _} = Andromote.end_session(session.id, "stopped")
      assert {:error, :already_ended} = Andromote.end_session(session.id, "stopped")

      ended = Repo.get!(Session, session.id)
      assert ended.status == "ended"
      assert ended.end_reason == "stopped"

      assert event_types(device.id) == [
               "enrolled",
               "session_requested",
               "session_started",
               "session_ended"
             ]

      assert %{
               data: [%{event_type: "session_ended", metadata: %{"reason" => "stopped"}} | _],
               count: 4
             } =
               Andromote.list_events(device.id, 1, 2)

      # Sessions that never reached the device are not connections.
      {:ok, _} = Andromote.create_session(device.id, user.id)
      session_id = session.id
      user_id = user.id

      assert [
               %{
                 id: ^session_id,
                 status: "ended",
                 end_reason: "stopped",
                 user_id: ^user_id,
                 started_at: %DateTime{},
                 ended_at: %DateTime{}
               }
             ] = Andromote.list_connections(device.id)
    end

    test "unknown end reasons are stored as error", %{device: device, user: user} do
      {:ok, session} = Andromote.create_session(device.id, user.id)
      {:ok, _} = Andromote.end_session(session, "bogus")
      assert Repo.get!(Session, session.id).end_reason == "error"
    end

    test "revoking ends the open session", %{device: device, user: user} do
      {:ok, session} = Andromote.create_session(device.id, user.id)
      {:ok, _} = Andromote.revoke(device.id, user.id)
      assert Repo.get!(Session, session.id).end_reason == "revoked"
    end

    test "reap ends unreachable and overlong sessions", %{device: device, user: user} do
      {:ok, requested} = Andromote.create_session(device.id, user.id)

      old =
        NaiveDateTime.add(NaiveDateTime.utc_now(), -100, :second)
        |> NaiveDateTime.truncate(:second)

      requested |> Ecto.Changeset.change(inserted_at: old) |> Repo.update!()
      assert Andromote.reap() == 1
      assert Repo.get!(Session, requested.id).end_reason == "device_unreachable"

      {:ok, long} = Andromote.create_session(device.id, user.id)
      Andromote.activate_session(long.id)
      started = DateTime.add(DateTime.utc_now(), -5 * 3600, :second) |> DateTime.truncate(:second)

      Repo.get!(Session, long.id)
      |> Ecto.Changeset.change(started_at: started, relay_seen_at: started)
      |> Repo.update!()

      assert Andromote.reap() == 1
      assert Repo.get!(Session, long.id).end_reason == "max_duration"
    end

    test "reap ends active sessions whose relay went away", %{device: device, user: user} do
      {:ok, session} = Andromote.create_session(device.id, user.id)
      Andromote.activate_session(session.id)
      assert Andromote.reap() == 1
      assert Repo.get!(Session, session.id).end_reason == "error"
    end

    test "claim_relay is exclusive until the claim is stale", %{device: device, user: user} do
      {:ok, session} = Andromote.create_session(device.id, user.id)
      assert :local = Andromote.claim_relay(session.id, "a:1")
      assert :local = Andromote.claim_relay(session.id, "a:1")
      assert {:remote, "a:1"} = Andromote.claim_relay(session.id, "b:1")

      stale = DateTime.add(DateTime.utc_now(), -200, :second) |> DateTime.truncate(:second)

      Repo.get!(Session, session.id)
      |> Ecto.Changeset.change(relay_seen_at: stale)
      |> Repo.update!()

      assert :local = Andromote.claim_relay(session.id, "b:1")

      Andromote.end_session(session, "stopped")
      assert {:error, :ended} = Andromote.claim_relay(session.id, "b:1")
    end

    test "relay tokens are bound to open sessions", %{device: device, user: user} do
      {:ok, session} = Andromote.create_session(device.id, user.id)
      token = Andromote.sign_relay_token(session.id, "viewer", user.id)
      user_id = user.id
      assert {:ok, %Session{}, "viewer", ^user_id} = Andromote.verify_relay_token(token)
      assert {:error, :invalid_token} = Andromote.verify_relay_token("garbage")
      assert {:error, :invalid_token} = Andromote.verify_relay_token(nil)

      payload = Andromote.device_session_payload(session)
      assert {:ok, _, "device", nil} = Andromote.verify_relay_token(payload.token)
      assert payload.relay_path == "/andromote/relay/websocket"

      Andromote.end_session(session, "stopped")
      assert {:error, :invalid_token} = Andromote.verify_relay_token(token)
    end

    test "viewer relay closes when a temporary membership in a child organization ends", %{
      device: device,
      user: user,
      organization: org
    } do
      child =
        Castmill.OrganizationsFixtures.organization_fixture(%{
          network_id: org.network_id,
          organization_id: org.id,
          name: "Child"
        })

      expires_at = DateTime.utc_now() |> DateTime.add(60) |> DateTime.truncate(:second)
      {:ok, membership} = Castmill.Organizations.add_user(child.id, user.id, :member)
      membership = membership |> Ecto.Changeset.change(expires_at: expires_at) |> Repo.update!()
      Castmill.Organizations.give_access(child.id, user.id, "devices", "remote_access")

      {:ok, session} = Andromote.create_session(device.id, user.id)
      token = Andromote.sign_relay_token(session.id, "viewer", user.id)
      params = %{params: %{"token" => token}, connect_info: %{}}

      assert {:ok, state} = CastmillWeb.AndromoteRelaySocket.connect(params)
      assert state.membership_expires_at == expires_at

      expired = DateTime.utc_now() |> DateTime.add(-60) |> DateTime.truncate(:second)
      membership |> Ecto.Changeset.change(expires_at: expired) |> Repo.update!()
      assert :error = CastmillWeb.AndromoteRelaySocket.connect(params)
    end

    test "a membership that ended long ago elsewhere does not keep a permanent admin out", %{
      device: device,
      user: user,
      organization: org
    } do
      child =
        Castmill.OrganizationsFixtures.organization_fixture(%{
          network_id: org.network_id,
          organization_id: org.id,
          name: "Child"
        })

      {:ok, _} = Castmill.Organizations.add_user(org.id, user.id, :admin)
      {:ok, membership} = Castmill.Organizations.add_user(child.id, user.id, :member)
      expired = DateTime.utc_now() |> DateTime.add(-3600) |> DateTime.truncate(:second)
      membership |> Ecto.Changeset.change(expires_at: expired) |> Repo.update!()

      {:ok, session} = Andromote.create_session(device.id, user.id)
      token = Andromote.sign_relay_token(session.id, "viewer", user.id)

      assert {:ok, %{membership_expires_at: nil}} =
               CastmillWeb.AndromoteRelaySocket.connect(%{
                 params: %{"token" => token},
                 connect_info: %{}
               })
    end

    test "viewer relay closes at membership expiry and rejects a previously issued token", %{
      device: device,
      user: user,
      organization: org
    } do
      {:ok, membership} = Castmill.Organizations.add_user(org.id, user.id, :admin)
      expires_at = DateTime.utc_now() |> DateTime.add(60) |> DateTime.truncate(:second)
      membership = membership |> Ecto.Changeset.change(expires_at: expires_at) |> Repo.update!()
      {:ok, session} = Andromote.create_session(device.id, user.id)
      token = Andromote.sign_relay_token(session.id, "viewer", user.id)
      params = %{params: %{"token" => token}, connect_info: %{}}
      assert {:ok, state} = CastmillWeb.AndromoteRelaySocket.connect(params)
      assert state.membership_expires_at == expires_at

      assert {:stop, :normal, _} =
               CastmillWeb.AndromoteRelaySocket.handle_info(
                 {:membership_expired, expires_at},
                 state
               )

      session = session |> Ecto.Changeset.change(device_id: nil) |> Repo.update!()
      assert {:ok, _} = CastmillWeb.AndromoteRelaySocket.connect(params)
      session = session |> Ecto.Changeset.change(device_id: device.id) |> Repo.update!()

      expired = DateTime.utc_now() |> DateTime.add(-60) |> DateTime.truncate(:second)
      membership |> Ecto.Changeset.change(expires_at: expired) |> Repo.update!()
      assert :error = CastmillWeb.AndromoteRelaySocket.connect(params)

      passed = System.monotonic_time(:millisecond)

      assert {:stop, :normal, _} =
               CastmillWeb.AndromoteRelaySocket.handle_in({<<1>>, [opcode: :binary]}, %{
                 state
                 | membership_deadline: passed
               })

      assert {:stop, :normal, _} =
               CastmillWeb.AndromoteRelaySocket.handle_info({:andromote_relay, :frame, <<1>>}, %{
                 state
                 | membership_deadline: passed
               })

      {:ok, invitation} =
        Castmill.Organizations.create_organizations_invitation(%{
          organization_id: org.id,
          email: user.email,
          role: :guest
        })

      assert {:ok, _} = Castmill.Organizations.accept_invitation(invitation.token, user.id)

      assert %{role: :guest, expires_at: nil} =
               Castmill.Organizations.get_organizations_user(org.id, user.id)

      assert :error = CastmillWeb.AndromoteRelaySocket.connect(params)

      session |> Ecto.Changeset.change(device_id: nil) |> Repo.update!()
      assert :error = CastmillWeb.AndromoteRelaySocket.connect(params)

      device_token = Andromote.sign_relay_token(session.id, "device")

      assert {:ok, %{role: "device"}} =
               CastmillWeb.AndromoteRelaySocket.connect(%{
                 params: %{"token" => device_token},
                 connect_info: %{}
               })
    end

    # The deadline is measured on the database clock, which judged the
    # membership, and enforced on this node's monotonic clock, so a node whose
    # wall clock is ahead of or behind the database neither ends access early
    # nor extends it.
    test "viewer relay expiry follows the database clock, not the node's wall clock", %{
      device: device,
      user: user,
      organization: org
    } do
      {:ok, membership} = Castmill.Organizations.add_user(org.id, user.id, :admin)
      expires_at = Repo.db_now() |> DateTime.add(60)
      membership |> Ecto.Changeset.change(expires_at: expires_at) |> Repo.update!()
      {:ok, session} = Andromote.create_session(device.id, user.id)
      token = Andromote.sign_relay_token(session.id, "viewer", user.id)

      before = System.monotonic_time(:millisecond)

      assert {:ok, state} =
               CastmillWeb.AndromoteRelaySocket.connect(%{
                 params: %{"token" => token},
                 connect_info: %{}
               })

      remaining = state.membership_deadline - before
      assert remaining > 55_000 and remaining <= 60_000

      # The deadline has passed by the database clock while, to a node clock
      # 120 s behind it (shifting the expiry stands in for shifting that
      # clock), the membership still has time.
      slow_node_view = DateTime.add(expires_at, 120)
      passed = System.monotonic_time(:millisecond)
      expired = %{state | membership_expires_at: slow_node_view, membership_deadline: passed}

      assert {:stop, :normal, _} =
               CastmillWeb.AndromoteRelaySocket.handle_in({<<1>>, [opcode: :binary]}, expired)

      assert {:stop, :normal, _} =
               CastmillWeb.AndromoteRelaySocket.handle_info(
                 {:andromote_relay, :frame, <<1>>},
                 expired
               )

      # To a node clock 120 s ahead the membership has expired; by the
      # database clock it has not.
      fast_node_view = DateTime.add(expires_at, -120)
      live = %{state | membership_expires_at: fast_node_view}

      assert {:push, {:binary, <<1>>}, _} =
               CastmillWeb.AndromoteRelaySocket.handle_info(
                 {:andromote_relay, :frame, <<1>>},
                 live
               )
    end

    # The database samples the deadline lookup's clock when the statement
    # starts, so time spent before its reply arrives must not move the
    # deadline later.
    test "a slow deadline lookup does not extend viewer relay access", %{
      device: device,
      user: user,
      organization: org
    } do
      {:ok, membership} = Castmill.Organizations.add_user(org.id, user.id, :admin)
      expires_at = Repo.db_now() |> DateTime.add(60)
      membership |> Ecto.Changeset.change(expires_at: expires_at) |> Repo.update!()
      {:ok, session} = Andromote.create_session(device.id, user.id)
      token = Andromote.sign_relay_token(session.id, "viewer", user.id)

      # Telemetry runs in the querying process once the result has arrived.
      handler_id = {__MODULE__, make_ref()}

      :ok =
        :telemetry.attach(
          handler_id,
          [:castmill, :repo, :query],
          fn _event, _measurements, metadata, pid ->
            # The deadline lookup (`Repo.db_now/0` reads the clock alone).
            if self() == pid and metadata.query =~ ~r/min\(.*statement_timestamp\(\)/,
              do: Process.sleep(2_000)
          end,
          self()
        )

      on_exit(fn -> :telemetry.detach(handler_id) end)

      before = System.monotonic_time(:millisecond)

      assert {:ok, state} =
               CastmillWeb.AndromoteRelaySocket.connect(%{
                 params: %{"token" => token},
                 connect_info: %{}
               })

      assert System.monotonic_time(:millisecond) - before >= 2_000
      assert state.membership_deadline - before <= 60_000
    end

    # Connects a viewer and runs the socket's init in the test process, which
    # then receives what the socket process would.
    defp init_viewer!(session, user) do
      token = Andromote.sign_relay_token(session.id, "viewer", user.id)

      {:ok, state} =
        CastmillWeb.AndromoteRelaySocket.connect(%{
          params: %{"token" => token},
          connect_info: %{}
        })

      {:ok, state} = CastmillWeb.AndromoteRelaySocket.init(state)
      assert_receive :reauthorize
      assert {:ok, state} = CastmillWeb.AndromoteRelaySocket.handle_info(:reauthorize, state)
      assert_receive :attach
      state
    end

    test "viewer relay closes when support access is revoked before it expires", %{
      device: device,
      organization: org
    } do
      manager = user_fixture(%{network_id: org.network_id, network_role: :manager})
      {:ok, grant} = Castmill.SupportAccess.grant(org, manager, actor_id: manager.id)
      {:ok, session} = Andromote.create_session(device.id, manager.id)
      state = init_viewer!(session, manager)
      assert state.membership_expires_at

      {:ok, _} = Castmill.SupportAccess.end_grant(grant, :revoked, manager.id)

      org_id = org.id
      assert_receive {:membership_ended, ^org_id} = message

      assert {:push, {:binary, frame}, _} =
               CastmillWeb.AndromoteRelaySocket.handle_info(message, state)

      assert IO.iodata_to_binary(frame) =~ ~s("reason":"revoked")
      assert_receive :stop
    end

    test "converting support access to a role without remote access closes the viewer relay",
         %{device: device, organization: org} do
      manager = user_fixture(%{network_id: org.network_id, network_role: :manager})
      {:ok, grant} = Castmill.SupportAccess.grant(org, manager, actor_id: manager.id)
      {:ok, session} = Andromote.create_session(device.id, manager.id)
      state = init_viewer!(session, manager)

      {:ok, _} = Castmill.SupportAccess.convert(grant, "guest", manager.id)

      org_id = org.id
      assert_receive {:membership_changed, ^org_id} = message

      assert {:push, {:binary, frame}, _} =
               CastmillWeb.AndromoteRelaySocket.handle_info(message, state)

      assert IO.iodata_to_binary(frame) =~ ~s("reason":"revoked")
    end

    test "extending support access moves the viewer relay's deadline", %{
      device: device,
      organization: org
    } do
      manager = user_fixture(%{network_id: org.network_id, network_role: :manager})
      {:ok, grant} = Castmill.SupportAccess.grant(org, manager, actor_id: manager.id)
      {:ok, session} = Andromote.create_session(device.id, manager.id)
      state = init_viewer!(session, manager)

      {:ok, extended} = Castmill.SupportAccess.extend(grant, 1, manager.id)
      assert DateTime.compare(extended.expires_at, state.membership_expires_at) == :gt

      assert_receive {:membership_changed, _} = message
      expires_at = extended.expires_at

      assert {:ok, %{membership_expires_at: ^expires_at}} =
               CastmillWeb.AndromoteRelaySocket.handle_info(message, state)
    end

    test "support access granted to a viewer with an explicit grant limits the viewer relay",
         %{device: device, organization: org} do
      manager = user_fixture(%{network_id: org.network_id, network_role: :manager})
      Castmill.Organizations.give_access(org.id, manager.id, "devices", "remote_access")
      {:ok, session} = Andromote.create_session(device.id, manager.id)
      state = init_viewer!(session, manager)
      assert is_nil(state.membership_expires_at)

      {:ok, grant} = Castmill.SupportAccess.grant(org, manager, actor_id: manager.id)

      org_id = org.id
      assert_receive {:membership_started, ^org_id} = message
      expires_at = grant.expires_at

      assert {:ok, %{membership_expires_at: ^expires_at, membership_deadline: deadline}} =
               CastmillWeb.AndromoteRelaySocket.handle_info(message, state)

      assert is_integer(deadline)
    end

    test "blocking the viewer's account closes the viewer relay", %{
      device: device,
      user: user,
      organization: org
    } do
      {:ok, _} = Castmill.Organizations.add_user(org.id, user.id, :manager)
      {:ok, session} = Andromote.create_session(device.id, user.id)
      state = init_viewer!(session, user)

      user
      |> Castmill.Accounts.User.block_changeset(%{blocked_at: DateTime.utc_now()})
      |> Repo.update!()

      CastmillWeb.SessionUtils.disconnect_user(user.id)
      assert_receive :access_revoked = message

      assert {:push, {:binary, frame}, _} =
               CastmillWeb.AndromoteRelaySocket.handle_info(message, state)

      assert IO.iodata_to_binary(frame) =~ ~s("reason":"revoked")

      # A relay token issued before the block connects no more.
      token = Andromote.sign_relay_token(session.id, "viewer", user.id)

      assert :error =
               CastmillWeb.AndromoteRelaySocket.connect(%{
                 params: %{"token" => token},
                 connect_info: %{}
               })
    end

    test "changing a member's role to one without remote access closes the viewer relay", %{
      device: device,
      user: user,
      organization: org
    } do
      {:ok, _} = Castmill.Organizations.add_user(org.id, user.id, :manager)
      {:ok, session} = Andromote.create_session(device.id, user.id)
      state = init_viewer!(session, user)

      {:ok, _} = Castmill.Organizations.update_role(org.id, user.id, :guest)
      assert_receive {:membership_changed, _} = message

      assert {:push, {:binary, _}, _} =
               CastmillWeb.AndromoteRelaySocket.handle_info(message, state)
    end

    test "viewer relay stays open when access remains after a membership ends", %{
      device: device,
      user: user,
      organization: org
    } do
      {:ok, _} = Castmill.Organizations.add_user(org.id, user.id, :admin)

      child =
        Castmill.OrganizationsFixtures.organization_fixture(%{
          network_id: org.network_id,
          organization_id: org.id,
          name: "Child"
        })

      {:ok, _} = Castmill.Organizations.add_user(child.id, user.id, :member)
      {:ok, session} = Andromote.create_session(device.id, user.id)
      state = init_viewer!(session, user)

      Castmill.Organizations.delete_membership(child.id, user.id)
      Castmill.Organizations.broadcast_membership_ended(user.id, child.id)
      assert_receive {:membership_ended, _} = message
      assert {:ok, ^state} = CastmillWeb.AndromoteRelaySocket.handle_info(message, state)
    end

    test "a stale expiry timer does not close a viewer whose deadline moved", %{
      device: device,
      user: user,
      organization: org
    } do
      {:ok, membership} = Castmill.Organizations.add_user(org.id, user.id, :admin)
      expires_at = DateTime.utc_now() |> DateTime.add(2) |> DateTime.truncate(:second)
      membership = membership |> Ecto.Changeset.change(expires_at: expires_at) |> Repo.update!()
      {:ok, session} = Andromote.create_session(device.id, user.id)
      state = init_viewer!(session, user)
      assert state.membership_expires_at == expires_at

      # The membership is extended to no expiry; the timer for the old deadline
      # still fires and must not close the relay.
      membership |> Ecto.Changeset.change(expires_at: nil) |> Repo.update!()

      assert {:ok, %{membership_expires_at: nil} = state} =
               CastmillWeb.AndromoteRelaySocket.handle_info(:reauthorize, state)

      assert_receive message, 3_000
      assert {:ok, ^state} = CastmillWeb.AndromoteRelaySocket.handle_info(message, state)
    end

    test "a membership that ends between connect and init closes the viewer relay", %{
      device: device,
      user: user,
      organization: org
    } do
      {:ok, _} = Castmill.Organizations.add_user(org.id, user.id, :admin)
      {:ok, session} = Andromote.create_session(device.id, user.id)
      token = Andromote.sign_relay_token(session.id, "viewer", user.id)

      {:ok, state} =
        CastmillWeb.AndromoteRelaySocket.connect(%{
          params: %{"token" => token},
          connect_info: %{}
        })

      Castmill.Organizations.delete_membership(org.id, user.id)
      {:ok, state} = CastmillWeb.AndromoteRelaySocket.init(state)
      assert_receive :reauthorize

      assert {:push, {:binary, _}, _} =
               CastmillWeb.AndromoteRelaySocket.handle_info(:reauthorize, state)
    end
  end

  describe "self-update" do
    @update_url "https://update.example.com"

    setup %{device: device, device_token: token} do
      previous = Application.get_env(:castmill, Castmill.PlayerUpdates)

      Application.put_env(:castmill, Castmill.PlayerUpdates,
        update_url: @update_url,
        bucket: "updates",
        list_keys: fn _ ->
          {:ok,
           [
             "android/andromote/1.2.0/andromote-1.2.0.apk",
             "android/andromote/1.2.0/manifest.json"
           ]}
        end
      )

      on_exit(fn ->
        if previous,
          do: Application.put_env(:castmill, Castmill.PlayerUpdates, previous),
          else: Application.delete_env(:castmill, Castmill.PlayerUpdates)
      end)

      {inst, raw} = activate(device, token)

      inst =
        Andromote.heartbeat(inst, %{
          "app_version" => "1.1.0",
          "agent_version" => "1.1.0",
          "capabilities" => %{"h264" => true, "self_update" => true}
        })

      %{installation: inst, andromote_token: raw}
    end

    defp report(inst, state, extra \\ %{}) do
      inst = Repo.reload!(inst)

      Andromote.heartbeat(
        inst,
        Map.merge(%{"update_status" => %{"id" => inst.app_update["id"], "state" => state}}, extra)
      )
    end

    test "the dashboard sees the newest version", %{device: device} do
      assert %{
               installation: %{
                 update: %{current: "1.1.0", latest: "1.2.0", available: true},
                 app_update: nil
               }
             } =
               Andromote.status(device.id)
    end

    test "a request is handed to the agent and progress is reported", %{
      device: device,
      user: user,
      installation: inst
    } do
      Notifier.subscribe(Andromote.installation_topic(inst.id))
      assert {:ok, inst} = Andromote.request_update(device.id, user.id)
      assert_receive {:andromote, "update_requested", _}
      assert Andromote.update_waiting?(inst)

      assert %{
               version: "1.2.0",
               manifest_url: "#{@update_url}/android/andromote/1.2.0/manifest.json"
             } =
               Andromote.device_update_payload(inst)

      assert {:error, :updating} = Andromote.request_update(device.id, user.id)
      assert {:error, :updating} = Andromote.create_session(device.id, user.id)

      inst = report(inst, "downloading")
      refute Andromote.update_waiting?(inst)
      assert Andromote.updating?(inst)
      inst = report(inst, "probation")
      inst = report(inst, "succeeded", %{"app_version" => "1.2.0", "agent_version" => "1.2.0"})

      refute Andromote.updating?(inst)
      assert Andromote.device_update_payload(inst) == nil

      assert %{
               installation: %{
                 app_update: %{state: "succeeded", version: "1.2.0", from_version: "1.1.0"},
                 update: %{available: false}
               }
             } =
               Andromote.status(device.id)

      assert event_types(device.id) == [
               "enrolled",
               "update_requested",
               "update_started",
               "update_succeeded"
             ]

      assert {:ok, _} = Andromote.create_session(device.id, user.id)
    end

    test "failures and rollbacks are recorded with their reason", %{device: device, user: user} do
      {:ok, inst} = Andromote.request_update(device.id, user.id)

      inst =
        report(inst, "rolled_back", %{
          "update_status" => %{
            "id" => inst.app_update["id"],
            "state" => "rolled_back",
            "error" => "no_poll"
          }
        })

      assert %{"state" => "rolled_back", "error" => "no_poll"} = inst.app_update

      assert %Event{metadata: %{"error" => "no_poll", "to" => "1.2.0"}} =
               Repo.get_by!(Event, device_id: device.id, event_type: "update_rolled_back")
    end

    test "status reports for another request are ignored", %{device: device, user: user} do
      {:ok, inst} = Andromote.request_update(device.id, user.id)

      inst =
        Andromote.heartbeat(inst, %{
          "update_status" => %{"id" => Ecto.UUID.generate(), "state" => "failed"}
        })

      assert inst.app_update["state"] == "requested"
    end

    test "an update without progress times out", %{device: device, user: user} do
      {:ok, inst} = Andromote.request_update(device.id, user.id)
      old = DateTime.utc_now() |> DateTime.add(-31 * 60) |> DateTime.to_iso8601()

      inst =
        inst
        |> Ecto.Changeset.change(app_update: Map.put(inst.app_update, "updated_at", old))
        |> Repo.update!()

      refute Andromote.updating?(inst)

      assert %{installation: %{app_update: %{state: "failed", error: "timeout"}}} =
               Andromote.status(device.id)

      inst = Andromote.heartbeat(inst, %{})
      assert %{"state" => "failed", "error" => "timeout"} = inst.app_update
      assert "update_failed" in event_types(device.id)
    end

    test "a poll that read an expired update does not overwrite a retried request", %{
      device: device,
      user: user
    } do
      {:ok, inst} = Andromote.request_update(device.id, user.id)
      old = DateTime.utc_now() |> DateTime.add(-31 * 60) |> DateTime.to_iso8601()

      stale =
        inst
        |> Ecto.Changeset.change(app_update: Map.put(inst.app_update, "updated_at", old))
        |> Repo.update!()

      {:ok, retried} = Andromote.request_update(device.id, user.id)
      inst = Andromote.heartbeat(stale, %{})

      assert inst.app_update["id"] == retried.app_update["id"]
      assert inst.app_update["state"] == "requested"
      refute "update_failed" in event_types(device.id)
    end

    test "a manual install completes a waiting request", %{device: device, user: user} do
      {:ok, inst} = Andromote.request_update(device.id, user.id)
      inst = Andromote.heartbeat(inst, %{"app_version" => "1.2.0"})
      assert inst.app_update["state"] == "succeeded"
    end

    test "guards", %{device: device, user: user, installation: inst} do
      Andromote.heartbeat(inst, %{"app_version" => "1.2.0"})
      assert {:error, :up_to_date} = Andromote.request_update(device.id, user.id)

      Andromote.heartbeat(Repo.reload!(inst), %{
        "app_version" => "1.1.0",
        "capabilities" => %{"h264" => true}
      })

      assert {:error, :not_supported} = Andromote.request_update(device.id, user.id)

      Andromote.heartbeat(Repo.reload!(inst), %{"capabilities" => %{"self_update" => true}})
      {:ok, _session} = Andromote.create_session(device.id, user.id)
      assert {:error, :session_open} = Andromote.request_update(device.id, user.id)

      stale = DateTime.utc_now() |> DateTime.add(-300) |> DateTime.truncate(:second)
      Repo.reload!(inst) |> Ecto.Changeset.change(last_seen_at: stale) |> Repo.update!()
      assert {:error, :offline} = Andromote.request_update(device.id, user.id)

      other = device_fixture(%{organization_id: device.organization_id})
      assert {:error, :not_found} = Andromote.request_update(other.id, user.id)
    end
  end

  describe "Notifier.handle_notification/1" do
    test "re-broadcasts notifications from other nodes and ignores its own" do
      Notifier.subscribe("andromote:test")
      msg = %{"k" => "msg", "topic" => "andromote:test", "event" => "e", "payload" => %{"a" => 1}}

      Notifier.handle_notification(Jason.encode!(Map.put(msg, "o", Notifier.origin())))
      refute_receive {:andromote, "e", _}, 50

      Notifier.handle_notification(Jason.encode!(Map.put(msg, "o", "other-node")))
      assert_receive {:andromote, "e", %{"a" => 1}}

      assert :ok = Notifier.handle_notification("not json")
    end
  end

  describe "removed devices" do
    setup %{device: device, device_token: token, user: user} do
      {inst, raw} = activate(device, token)
      {:ok, session} = Andromote.create_session(device.id, user.id)
      {:ok, _} = Andromote.end_session(session.id, "stopped")
      %{installation: inst, agent_token: raw, session: session}
    end

    defp register_again(organization, hardware_id) do
      {:ok, registration} = device_registration_fixture(%{hardware_id: hardware_id})

      {:ok, {device, _token}} =
        Castmill.Devices.register_device(organization.id, registration.pincode, %{
          name: "Again"
        })

      device
    end

    test "keeps an active installation, its history and token", %{
      device: device,
      organization: organization,
      installation: inst,
      agent_token: raw,
      session: session,
      user: user
    } do
      assert {:ok, _} = Castmill.Devices.delete_device(device)

      unregistered = Repo.get!(Installation, inst.id)
      assert unregistered.device_id == nil
      assert unregistered.organization_id == organization.id
      assert unregistered.hardware_id == device.hardware_id
      assert unregistered.device_name == device.name
      assert unregistered.unregistered_at

      # The agent keeps polling with its token.
      assert Andromote.authenticate_token(raw).id == inst.id

      kept = Repo.get!(Session, session.id)
      assert kept.device_id == nil and kept.installation_id == inst.id

      types =
        Repo.all(
          from(e in Event,
            where: e.installation_id == ^inst.id,
            order_by: [e.inserted_at, e.id],
            select: e.event_type
          )
        )

      assert "session_ended" in types and "device_removed" in types

      assert [%{id: id, online: true, session: nil}] =
               Andromote.list_unregistered(organization.id)

      assert id == inst.id

      # Sessions can still be created and reach the agent.
      Notifier.subscribe(Andromote.installation_topic(inst.id))
      assert {:ok, new} = Andromote.create_installation_session(unregistered, user.id)
      assert new.device_id == nil and new.organization_id == organization.id
      assert_receive {:andromote, "session_requested", _}
      assert Andromote.open_session(inst.id).id == new.id
    end

    test "deletes pending installations", %{organization: organization} do
      other = device_fixture(%{organization_id: organization.id})
      {:pending, pending} = enroll(other)

      assert {:ok, _} = Castmill.Devices.delete_device(other)
      refute Repo.get(Installation, pending.id)
    end

    test "keeps the installation when called with an id-only struct", %{
      device: device,
      organization: organization,
      installation: inst
    } do
      # The admin LiveViews delete with `%Device{id: id}`.
      assert {:ok, _} = Castmill.Devices.delete_device(%Castmill.Devices.Device{id: device.id})

      unregistered = Repo.get!(Installation, inst.id)
      assert unregistered.organization_id == organization.id
      assert unregistered.hardware_id == device.hardware_id
      assert unregistered.device_name == device.name
    end

    test "agent with lost token re-enrolls with the same secret only", %{
      device: device,
      installation: inst
    } do
      {:ok, _} = Castmill.Devices.delete_device(device)

      assert {:error, :unknown_device} =
               Andromote.enroll(
                 %{
                   "hardware_id" => device.hardware_id,
                   "enrollment_secret" => String.duplicate("x", 32)
                 },
                 nil
               )

      assert {:active, %{id: id}, raw} = enroll(device)
      assert id == inst.id
      assert Andromote.authenticate_token(raw).id == inst.id
    end

    test "registering again in the same organization relinks history", %{
      device: device,
      organization: organization,
      installation: inst,
      session: session
    } do
      {:ok, _} = Castmill.Devices.delete_device(device)
      new_device = register_again(organization, device.hardware_id)

      linked = Repo.get!(Installation, inst.id)
      assert linked.device_id == new_device.id
      assert linked.unregistered_at == nil
      assert linked.device_name == "Again"
      assert Andromote.get_installation(new_device.id).id == inst.id
      assert Repo.get!(Session, session.id).device_id == new_device.id
      assert "device_reregistered" in event_types(new_device.id)
      assert "session_ended" in event_types(new_device.id)
      assert Andromote.list_unregistered(organization.id) == []
    end

    test "registering in another organization does not move the installation", %{
      device: device,
      organization: organization,
      installation: inst
    } do
      {:ok, _} = Castmill.Devices.delete_device(device)
      other_org = organization_fixture(%{network_id: organization.network_id, name: "Other org"})
      new_device = register_again(other_org, device.hardware_id)

      assert Repo.get!(Installation, inst.id).device_id == nil
      assert Andromote.get_installation(new_device.id) == nil
      assert [%{id: id}] = Andromote.list_unregistered(organization.id)
      assert id == inst.id
      assert Andromote.list_unregistered(other_org.id) == []
    end

    test "only admins and device managers have access", %{organization: organization} do
      for {role, allowed} <- [admin: true, device_manager: true, manager: false, member: false] do
        user = user_fixture(%{network_id: organization.network_id})
        {:ok, _} = Castmill.Organizations.set_user_role(organization.id, user.id, role)
        assert Andromote.can_access_unregistered?(organization.id, user.id) == allowed
      end

      outsider = user_fixture(%{network_id: organization.network_id})
      refute Andromote.can_access_unregistered?(organization.id, outsider.id)
    end
  end
end

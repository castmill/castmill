defmodule CastmillWeb.AndromoteControllerTest do
  use CastmillWeb.ConnCase, async: false

  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.DevicesFixtures

  alias Castmill.Andromote
  alias Castmill.Organizations

  @secret String.duplicate("k", 32)

  setup %{conn: conn} do
    network = network_fixture()
    organization = organization_fixture(%{network_id: network.id})
    token = "device-token-#{System.unique_integer([:positive])}"
    device = device_fixture(%{organization_id: organization.id, token: token})

    users =
      for role <- [:admin, :device_manager, :member] do
        user = user_fixture(%{network_id: network.id})
        {:ok, _} = Organizations.set_user_role(organization.id, user.id, role)
        {role, user}
      end
      |> Map.new()

    outsider = user_fixture(%{network_id: network.id})

    %{
      conn: put_req_header(conn, "accept", "application/json"),
      device: device,
      device_token: token,
      users: users,
      outsider: outsider
    }
  end

  defp as(conn, user), do: assign(conn, :current_user, user)
  defp apath(device, suffix \\ ""), do: "/dashboard/devices/#{device.id}/andromote#{suffix}"

  defp enroll_body(device, extra \\ %{}) do
    Map.merge(
      %{
        "hardware_id" => device.hardware_id,
        "enrollment_secret" => @secret,
        "app_version" => "1.0.0",
        "sdk_int" => 22
      },
      extra
    )
  end

  defp enroll_active(device, token) do
    build_conn()
    |> post(
      "/andromote/enroll",
      enroll_body(device, %{"device_id" => device.id, "device_token" => token})
    )
    |> json_response(200)
  end

  describe "device API" do
    test "enroll responses", %{device: device} do
      assert %{"status" => "unknown_device"} =
               build_conn()
               |> post("/andromote/enroll", %{
                 "hardware_id" => "x",
                 "enrollment_secret" => @secret
               })
               |> json_response(404)

      assert %{"status" => "invalid"} =
               build_conn() |> post("/andromote/enroll", %{}) |> json_response(400)

      device_id = device.id

      assert %{"status" => "pending", "device_id" => ^device_id} =
               build_conn()
               |> post("/andromote/enroll", enroll_body(device))
               |> json_response(202)
    end

    test "zero-touch enroll and poll", %{device: device, device_token: token, users: users} do
      assert %{"status" => "active", "token" => andromote_token} = enroll_active(device, token)

      assert build_conn() |> post("/andromote/poll", %{}) |> json_response(401)

      assert build_conn()
             |> put_req_header("authorization", "Bearer wrong-token-wrong-token")
             |> post("/andromote/poll", %{})
             |> json_response(401)

      poll = fn wait ->
        build_conn()
        |> put_req_header("authorization", "Bearer #{andromote_token}")
        |> post("/andromote/poll", %{
          "wait" => wait,
          "agent_version" => "2.0.0",
          "root_mode" => "su"
        })
        |> json_response(200)
      end

      assert %{"session" => nil, "poll_interval" => 1} = poll.(0)
      assert Andromote.get_installation(device.id).agent_version == "2.0.0"

      {:ok, session} = Andromote.create_session(device.id, users.admin.id)
      session_id = session.id

      assert %{
               "session" => %{
                 "id" => ^session_id,
                 "token" => relay_token,
                 "relay_path" => "/andromote/relay/websocket",
                 "video" => %{"codec" => "h264"}
               }
             } = poll.(0)

      assert {:ok, _, "device", nil} = Andromote.verify_relay_token(relay_token)
    end

    test "long poll returns as soon as a session is requested", %{
      device: device,
      device_token: token,
      users: users
    } do
      %{"token" => andromote_token} = enroll_active(device, token)
      parent = self()

      task =
        Task.async(fn ->
          Ecto.Adapters.SQL.Sandbox.allow(Castmill.Repo, parent, self())

          build_conn()
          |> put_req_header("authorization", "Bearer #{andromote_token}")
          |> post("/andromote/poll", %{"wait" => 10})
          |> json_response(200)
        end)

      Process.sleep(200)
      started = System.monotonic_time(:millisecond)
      {:ok, session} = Andromote.create_session(device.id, users.admin.id)
      session_id = session.id
      assert %{"session" => %{"id" => ^session_id}} = Task.await(task, 5_000)
      assert System.monotonic_time(:millisecond) - started < 3_000
    end

    test "long poll rejects a token rotated while waiting", %{
      device: device,
      device_token: token,
      users: users
    } do
      %{"token" => old_token} = enroll_active(device, token)
      parent = self()

      task =
        Task.async(fn ->
          Ecto.Adapters.SQL.Sandbox.allow(Castmill.Repo, parent, self())

          build_conn()
          |> put_req_header("authorization", "Bearer #{old_token}")
          |> post("/andromote/poll", %{"wait" => 10})
        end)

      Process.sleep(200)
      %{"token" => new_token} = enroll_active(device, token)
      assert new_token != old_token
      {:ok, _session} = Andromote.create_session(device.id, users.admin.id)

      assert %{"status" => "unauthorized"} = task |> Task.await(5_000) |> json_response(401)
    end
  end

  describe "dashboard API" do
    test "status and approval", %{conn: conn, device: device, users: users} do
      assert %{"installation" => nil, "session" => nil} =
               conn |> as(users.member) |> get(apath(device)) |> json_response(200)

      build_conn() |> post("/andromote/enroll", enroll_body(device)) |> json_response(202)

      assert %{"installation" => %{"status" => "pending", "online" => false, "sdk_int" => 22}} =
               build_conn() |> as(users.member) |> get(apath(device)) |> json_response(200)

      # Members can see the status but not approve.
      assert build_conn()
             |> as(users.member)
             |> post(apath(device, "/approve"))
             |> json_response(403)

      assert %{"installation" => %{"status" => "active"}} =
               build_conn()
               |> as(users.device_manager)
               |> post(apath(device, "/approve"))
               |> json_response(200)

      assert %{"error" => "invalid_state"} =
               build_conn()
               |> as(users.admin)
               |> post(apath(device, "/approve"))
               |> json_response(409)
    end

    test "users outside the organization have no access", %{
      conn: conn,
      device: device,
      outsider: outsider
    } do
      assert conn |> as(outsider) |> get(apath(device)) |> json_response(403)

      assert build_conn()
             |> as(outsider)
             |> post(apath(device, "/sessions"))
             |> json_response(403)

      assert build_conn()
             |> as(outsider)
             |> get("/dashboard/devices/not-a-uuid/andromote")
             |> json_response(403)
    end

    test "root-authenticated viewer tokens preserve the credential's root authority", %{
      device: device,
      device_token: token,
      outsider: outsider
    } do
      enroll_active(device, token)
      root_actor = Map.put(outsider, :is_root, true)

      %{"session" => %{"id" => id}, "token" => root_token} =
        build_conn()
        |> as(root_actor)
        |> post(apath(device, "/sessions"))
        |> json_response(201)

      assert {:ok, %{role: "viewer", membership_expires_at: nil}} =
               CastmillWeb.AndromoteRelaySocket.connect(%{
                 params: %{"token" => root_token},
                 connect_info: %{}
               })

      ordinary_token = Andromote.sign_relay_token(id, "viewer", outsider.id)

      assert :error =
               CastmillWeb.AndromoteRelaySocket.connect(%{
                 params: %{"token" => ordinary_token},
                 connect_info: %{}
               })

      %{"token" => renewed} =
        build_conn()
        |> as(root_actor)
        |> post(apath(device, "/sessions/#{id}/token"))
        |> json_response(200)

      assert {:ok, _} =
               CastmillWeb.AndromoteRelaySocket.connect(%{
                 params: %{"token" => renewed},
                 connect_info: %{}
               })
    end

    test "sessions: create, token, end and events", %{
      conn: conn,
      device: device,
      device_token: token,
      users: users
    } do
      assert %{"error" => "not_enrolled"} =
               conn |> as(users.admin) |> post(apath(device, "/sessions")) |> json_response(409)

      enroll_active(device, token)

      assert build_conn()
             |> as(users.member)
             |> post(apath(device, "/sessions"))
             |> json_response(403)

      assert %{
               "session" => %{"id" => id, "status" => "requested"},
               "token" => viewer_token,
               "relay_path" => _,
               "device_name" => device_name
             } =
               build_conn()
               |> as(users.admin)
               |> post(apath(device, "/sessions"), %{"video" => %{"fps" => 10}})
               |> json_response(201)

      assert device_name == device.name
      admin_id = users.admin.id

      assert {:ok, %{video: %{"fps" => 10}}, "viewer", ^admin_id} =
               Andromote.verify_relay_token(viewer_token)

      assert %{"token" => _} =
               build_conn()
               |> as(users.admin)
               |> post(apath(device, "/sessions/#{id}/token"))
               |> json_response(200)

      # Only the session owner gets viewer tokens.
      assert %{"error" => "not_session_owner"} =
               build_conn()
               |> as(users.device_manager)
               |> post(apath(device, "/sessions/#{id}/token"))
               |> json_response(403)

      admin_email = users.admin.email

      assert %{"session" => %{"id" => ^id, "user_email" => ^admin_email, "user_name" => _}} =
               build_conn() |> as(users.member) |> get(apath(device)) |> json_response(200)

      assert :ok = Andromote.activate_session(id)

      assert build_conn()
             |> as(users.device_manager)
             |> delete(apath(device, "/sessions/#{id}"))
             |> response(204)

      assert %{
               "data" => [%{"id" => ^id, "end_reason" => "stopped", "user_email" => ^admin_email}]
             } =
               build_conn()
               |> as(users.admin)
               |> get(apath(device, "/connections"))
               |> json_response(200)

      assert build_conn()
             |> as(users.member)
             |> get(apath(device, "/connections"))
             |> json_response(403)

      assert %{"error" => "ended", "reason" => "stopped"} =
               build_conn()
               |> as(users.admin)
               |> post(apath(device, "/sessions/#{id}/token"))
               |> json_response(410)

      assert build_conn()
             |> as(users.admin)
             |> delete(apath(device, "/sessions/#{Ecto.UUID.generate()}"))
             |> json_response(404)

      assert %{
               "count" => 4,
               "data" => [%{"event_type" => "session_ended", "user_id" => user_id} | _]
             } =
               build_conn()
               |> as(users.admin)
               |> get(apath(device, "/events?page=1&page_size=2"))
               |> json_response(200)

      assert user_id == users.device_manager.id

      assert build_conn()
             |> as(users.member)
             |> get(apath(device, "/events"))
             |> json_response(403)
    end

    test "revoke", %{conn: conn, device: device, device_token: token, users: users} do
      %{"token" => andromote_token} = enroll_active(device, token)

      assert %{"installation" => %{"status" => "revoked"}} =
               conn |> as(users.admin) |> delete(apath(device)) |> json_response(200)

      assert build_conn()
             |> put_req_header("authorization", "Bearer #{andromote_token}")
             |> post("/andromote/poll", %{})
             |> json_response(401)

      assert %{"status" => "revoked"} =
               build_conn()
               |> post("/andromote/enroll", enroll_body(device))
               |> json_response(403)
    end
  end

  describe "self-update" do
    setup %{device: device, device_token: token} do
      previous = Application.get_env(:castmill, Castmill.PlayerUpdates)

      Application.put_env(:castmill, Castmill.PlayerUpdates,
        update_url: "https://update.example.com",
        bucket: "updates",
        list_keys: fn _ -> {:ok, ["android/andromote/1.2.0/manifest.json"]} end
      )

      on_exit(fn ->
        if previous,
          do: Application.put_env(:castmill, Castmill.PlayerUpdates, previous),
          else: Application.delete_env(:castmill, Castmill.PlayerUpdates)
      end)

      %{"token" => andromote_token} = enroll_active(device, token)
      %{andromote_token: andromote_token}
    end

    defp device_poll(andromote_token, body) do
      build_conn()
      |> put_req_header("authorization", "Bearer #{andromote_token}")
      |> post("/andromote/poll", body)
      |> json_response(200)
    end

    test "request, hand-off in poll and progress", %{
      conn: conn,
      device: device,
      users: users,
      andromote_token: andromote_token
    } do
      device_poll(andromote_token, %{
        "wait" => 0,
        "app_version" => "1.1.0",
        "capabilities" => %{"self_update" => true}
      })

      assert %{"installation" => %{"update" => %{"available" => true, "latest" => "1.2.0"}}} =
               conn |> as(users.member) |> get(apath(device)) |> json_response(200)

      # Needs remote_access.
      assert build_conn()
             |> as(users.member)
             |> post(apath(device, "/update"))
             |> json_response(403)

      assert %{
               "installation" => %{
                 "app_update" => %{"state" => "requested", "version" => "1.2.0"}
               }
             } =
               build_conn()
               |> as(users.device_manager)
               |> post(apath(device, "/update"))
               |> json_response(200)

      assert %{"error" => "updating"} =
               build_conn()
               |> as(users.admin)
               |> post(apath(device, "/update"))
               |> json_response(409)

      assert %{"error" => "updating"} =
               build_conn()
               |> as(users.admin)
               |> post(apath(device, "/sessions"))
               |> json_response(409)

      # A waiting update is returned at once, even with a long wait.
      started = System.monotonic_time(:millisecond)

      assert %{
               "session" => nil,
               "update" => %{
                 "id" => id,
                 "version" => "1.2.0",
                 "manifest_url" =>
                   "https://update.example.com/android/andromote/1.2.0/manifest.json"
               }
             } = device_poll(andromote_token, %{"wait" => 10})

      assert System.monotonic_time(:millisecond) - started < 3_000

      device_poll(andromote_token, %{
        "wait" => 0,
        "update_status" => %{"id" => id, "state" => "downloading"}
      })

      assert %{"installation" => %{"app_update" => %{"state" => "downloading"}}} =
               build_conn() |> as(users.member) |> get(apath(device)) |> json_response(200)
    end

    test "a token rotated while waiting does not receive the update", %{
      device: device,
      device_token: token,
      users: users,
      andromote_token: old_token
    } do
      device_poll(old_token, %{
        "wait" => 0,
        "app_version" => "1.1.0",
        "capabilities" => %{"self_update" => true}
      })

      parent = self()

      task =
        Task.async(fn ->
          Ecto.Adapters.SQL.Sandbox.allow(Castmill.Repo, parent, self())

          build_conn()
          |> put_req_header("authorization", "Bearer #{old_token}")
          |> post("/andromote/poll", %{"wait" => 10})
        end)

      Process.sleep(200)
      %{"token" => new_token} = enroll_active(device, token)
      assert new_token != old_token
      assert {:ok, _} = Andromote.request_update(device.id, users.admin.id)

      assert %{"status" => "unauthorized"} = task |> Task.await(5_000) |> json_response(401)
    end

    test "agents without self-update", %{
      device: device,
      users: users,
      andromote_token: andromote_token
    } do
      device_poll(andromote_token, %{"wait" => 0, "app_version" => "1.1.0"})

      assert %{"error" => "not_supported"} =
               build_conn()
               |> as(users.admin)
               |> post(apath(device, "/update"))
               |> json_response(409)
    end

    test "ping checks the token without recording a poll", %{
      device: device,
      andromote_token: andromote_token
    } do
      before = Andromote.get_installation(device.id).last_seen_at

      assert %{"status" => "ok"} =
               build_conn()
               |> put_req_header("authorization", "Bearer #{andromote_token}")
               |> get("/andromote/ping")
               |> json_response(200)

      assert build_conn()
             |> put_req_header("authorization", "Bearer wrong-token-wrong-token")
             |> get("/andromote/ping")
             |> json_response(401)

      assert Andromote.get_installation(device.id).last_seen_at == before
    end
  end

  describe "unregistered devices API" do
    setup %{device: device, device_token: token} do
      %{"token" => agent_token} = enroll_active(device, token)
      inst = Andromote.get_installation(device.id)
      {:ok, _} = Castmill.Devices.delete_device(device)
      %{installation: inst, agent_token: agent_token, org_id: device.organization_id}
    end

    defp upath(org_id, suffix \\ ""),
      do: "/dashboard/organizations/#{org_id}/andromote/unregistered#{suffix}"

    test "admins and device managers list and connect", %{
      users: users,
      installation: inst,
      org_id: org_id,
      agent_token: agent_token
    } do
      for role <- [:admin, :device_manager] do
        assert %{"data" => [%{"id" => id, "online" => true, "session" => nil}]} =
                 build_conn() |> as(users[role]) |> get(upath(org_id)) |> json_response(200)

        assert id == inst.id
      end

      assert %{"session" => %{"id" => sid}, "token" => t, "device_name" => inst_name} =
               build_conn()
               |> as(users.device_manager)
               |> post(upath(org_id, "/#{inst.id}/sessions"))
               |> json_response(201)

      assert is_binary(t)
      assert inst_name == inst.device_name

      # The agent's poll still delivers the session.
      assert %{"session" => %{"id" => ^sid}} =
               build_conn()
               |> put_req_header("authorization", "Bearer #{agent_token}")
               |> post("/andromote/poll", %{"wait" => 0})
               |> json_response(200)

      # Only the owner may refresh its token.
      assert build_conn()
             |> as(users.admin)
             |> post(upath(org_id, "/#{inst.id}/sessions/#{sid}/token"))
             |> json_response(403)

      assert %{"token" => _} =
               build_conn()
               |> as(users.device_manager)
               |> post(upath(org_id, "/#{inst.id}/sessions/#{sid}/token"))
               |> json_response(200)

      assert build_conn()
             |> as(users.admin)
             |> delete(upath(org_id, "/#{inst.id}/sessions/#{sid}"))
             |> response(204)

      assert Andromote.get_session(sid).status == "ended"
    end

    test "other roles and organizations are denied", %{
      users: users,
      outsider: outsider,
      installation: inst,
      org_id: org_id
    } do
      manager = user_fixture()
      {:ok, _} = Organizations.set_user_role(org_id, manager.id, :manager)

      for user <- [users.member, manager, outsider] do
        assert build_conn() |> as(user) |> get(upath(org_id)) |> json_response(403)

        assert build_conn()
               |> as(user)
               |> post(upath(org_id, "/#{inst.id}/sessions"))
               |> json_response(403)
      end

      other_org =
        organization_fixture(%{network_id: network_fixture().id, name: "Other org"})

      {:ok, _} = Organizations.set_user_role(other_org.id, outsider.id, :admin)

      assert %{"data" => []} =
               build_conn() |> as(outsider) |> get(upath(other_org.id)) |> json_response(200)

      assert build_conn()
             |> as(outsider)
             |> post(upath(other_org.id, "/#{inst.id}/sessions"))
             |> json_response(404)
    end
  end
end

defmodule Castmill.Andromote do
  @moduledoc """
  Andromote: unattended remote management of Castmill Android devices.

  This context covers enrollment of the Andromote app, its heartbeat/long-poll
  bookkeeping, remote sessions, relay tokens and the audit log. See
  `agents/systems/ANDROMOTE.md` for the protocol.
  """
  import Ecto.Query, warn: false

  alias Castmill.Repo
  alias Castmill.Devices
  alias Castmill.Devices.Device
  alias Castmill.Andromote.{Installation, Session, Event, Notifier}

  require Logger

  # Poll cycle (50 s long poll + 1 s) plus slack for one slow request.
  @online_seconds 110
  @relay_token_salt "andromote relay"
  @relay_token_max_age 120
  @relay_path "/andromote/relay/websocket"
  @relay_stale_seconds 90
  @default_video %{"codec" => "h264", "max_size" => 1280, "bitrate" => 2_000_000, "fps" => 24}
  @video_codecs ~w(h264 jpeg)
  @root_modes ~w(su adb shell none)
  @capability_keys ~w(h264 jpeg input clipboard files auto_quality self_update)
  @screen_keys ~w(width height rotation density)
  # Self-update states the agent reports; the last three are final.
  @update_states ~w(requested downloading verifying preflight installing probation succeeded failed rolled_back)
  @update_final ~w(succeeded failed rolled_back)
  # An update that makes no progress for this long has failed.
  @update_timeout_seconds 30 * 60

  def relay_path, do: @relay_path

  @doc "Client IP of a conn as a string (honours `:trusted_proxies`)."
  def client_ip(%Plug.Conn{} = conn) do
    conn |> Utils.RemoteIp.client_ip() |> :inet.ntoa() |> to_string()
  end

  def online_seconds, do: @online_seconds

  # ---------------------------------------------------------------------------
  # Tokens
  # ---------------------------------------------------------------------------

  @doc false
  def generate_token, do: :crypto.strong_rand_bytes(32) |> Base.url_encode64(padding: false)

  @doc false
  def hash_secret(secret) when is_binary(secret),
    do: :crypto.hash(:sha256, secret) |> Base.encode16(case: :lower)

  defp secure_equal?(a, b) when is_binary(a) and is_binary(b) and byte_size(a) == byte_size(b),
    do: Plug.Crypto.secure_compare(a, b)

  defp secure_equal?(_, _), do: false

  # ---------------------------------------------------------------------------
  # Installations
  # ---------------------------------------------------------------------------

  def get_installation(device_id), do: Repo.get_by(Installation, device_id: device_id)

  def get_installation_by_id(id), do: Repo.get(Installation, id)

  @doc """
  Enrolls an Andromote installation.

  Returns `{:active, installation, token}`, `{:pending, installation}`,
  `{:error, :unknown_device}`, `{:error, :revoked}` or `{:error, :invalid}`.
  """
  def enroll(params, ip \\ nil) when is_map(params) do
    hardware_id = params["hardware_id"]
    secret = params["enrollment_secret"]

    cond do
      not valid_string?(hardware_id, 1, 255) or not valid_string?(secret, 16, 512) ->
        {:error, :invalid}

      true ->
        zero_touch_device = zero_touch_device(params, hardware_id)
        device = zero_touch_device || find_device_by_hardware_id(hardware_id)

        cond do
          device ->
            do_enroll(device, secret, not is_nil(zero_touch_device), params, ip)

          installation = unregistered_installation(hardware_id, secret) ->
            reenroll_unregistered(installation, params, ip)

          true ->
            {:error, :unknown_device}
        end
    end
  end

  defp zero_touch_device(params, hardware_id) do
    with device_id when is_binary(device_id) <- params["device_id"],
         token when is_binary(token) <- params["device_token"],
         {:ok, _} <- Ecto.UUID.cast(device_id),
         {:ok, %Device{hardware_id: ^hardware_id} = device} <-
           Devices.verify_device_token(device_id, token) do
      device
    else
      _ -> nil
    end
  end

  defp find_device_by_hardware_id(hardware_id) do
    from(d in Device,
      where: d.hardware_id == ^hardware_id,
      order_by: [desc: d.inserted_at],
      limit: 1
    )
    |> Repo.one()
  end

  # The agent of a removed device lost its token (e.g. its data was cleared):
  # only the agent that enrolled before (same secret) gets a new one.
  defp unregistered_installation(hardware_id, secret) do
    secret_hash = hash_secret(secret)

    from(i in Installation,
      where: is_nil(i.device_id) and i.hardware_id == ^hardware_id and i.status == "active",
      order_by: [desc: i.last_seen_at]
    )
    |> Repo.all()
    |> Enum.find(&secure_equal?(&1.enrollment_secret_hash, secret_hash))
  end

  defp reenroll_unregistered(installation, params, ip) do
    token = generate_token()

    attrs =
      params
      |> sanitize_metadata()
      |> Map.merge(%{last_ip: ip, last_seen_at: now(), token_hash: hash_secret(token)})

    {:ok, inst} = update_installation(installation, attrs)
    {:active, inst, token}
  end

  defp do_enroll(device, secret, zero_touch?, params, ip) do
    secret_hash = hash_secret(secret)
    metadata = sanitize_metadata(params)
    now = now()
    installation = get_installation(device.id) || relink_device(device)

    base =
      Map.merge(metadata, %{
        last_ip: ip,
        last_seen_at: now,
        organization_id: device.organization_id,
        hardware_id: device.hardware_id,
        device_name: device.name
      })

    result =
      cond do
        installation && installation.status == "revoked" ->
          # Re-approval goes to the agent that enrolled before; an unauthenticated
          # request must not swap in its own secret (or metadata) first.
          if secure_equal?(installation.enrollment_secret_hash, secret_hash),
            do: update_installation(installation, base)

          {:error, :revoked}

        zero_touch? ->
          token = generate_token()

          attrs =
            Map.merge(base, %{
              device_id: device.id,
              status: "active",
              enrollment_method: "player_token",
              enrollment_secret_hash: secret_hash,
              token_hash: hash_secret(token)
            })

          {:ok, inst} = upsert_installation(installation, attrs)

          if is_nil(installation) or installation.status != "active" do
            log_event(Map.merge(audit_ids(inst), %{event_type: "enrolled", ip: ip}))
          end

          {:active, inst, token}

        installation && installation.status == "active" ->
          if secure_equal?(installation.enrollment_secret_hash, secret_hash) do
            token = generate_token()

            {:ok, inst} =
              update_installation(installation, Map.put(base, :token_hash, hash_secret(token)))

            {:active, inst, token}
          else
            # Do not let an unauthenticated request take over an active installation.
            {:pending, installation}
          end

        installation && installation.status == "pending" &&
            not secure_equal?(installation.enrollment_secret_hash, secret_hash) ->
          # First request wins until an operator approves or rejects it.
          {:pending, installation}

        true ->
          attrs =
            Map.merge(base, %{
              device_id: device.id,
              status: "pending",
              enrollment_method: "approval",
              enrollment_secret_hash: secret_hash
            })

          {:ok, inst} = upsert_installation(installation, attrs)

          if is_nil(installation) do
            log_event(Map.merge(audit_ids(inst), %{event_type: "enrollment_pending", ip: ip}))
          end

          {:pending, inst}
      end

    broadcast_status(device.id)
    result
  end

  defp upsert_installation(nil, attrs) do
    %Installation{}
    |> Installation.changeset(attrs)
    |> Repo.insert()
    |> case do
      {:ok, inst} ->
        {:ok, inst}

      {:error, %Ecto.Changeset{errors: errors}} = error ->
        # Lost a race with a concurrent enroll of the same device.
        if Keyword.has_key?(errors, :device_id),
          do: upsert_installation(get_installation(attrs.device_id), attrs),
          else: error
    end
  end

  defp upsert_installation(installation, attrs), do: update_installation(installation, attrs)

  defp update_installation(installation, attrs) do
    installation |> Installation.changeset(attrs) |> Repo.update()
  end

  @doc "Returns the active installation for an Andromote bearer token, or nil."
  def authenticate_token(token) when is_binary(token) and byte_size(token) in 20..128 do
    hash = hash_secret(token)

    from(i in Installation, where: i.token_hash == ^hash and i.status == "active")
    |> Repo.one()
  end

  def authenticate_token(_), do: nil

  @doc "Records a poll: liveness, versions, capabilities and screen."
  def heartbeat(%Installation{} = installation, params, ip \\ nil) do
    was_online = online?(installation)
    metadata = sanitize_metadata(params)
    attrs = Map.merge(metadata, %{last_seen_at: now(), last_ip: ip})

    # Only the app_update write needs the lock: it must not overwrite a newer
    # request (the changeset writes changed fields only, so plain metadata
    # updates never touch app_update).
    {inst, app_update, update_event} =
      if installation.app_update do
        {:ok, result} =
          with_locked_installation(installation.id, fn locked ->
            {app_update, event} = progress_update(locked, metadata, params["update_status"])
            attrs = if app_update, do: Map.put(attrs, :app_update, app_update), else: attrs
            {:ok, inst} = update_installation(locked, attrs)
            {:ok, {inst, app_update, event}}
          end)

        result
      else
        {:ok, inst} = update_installation(installation, attrs)
        {inst, nil, nil}
      end

    if update_event, do: log_update_event(inst, update_event)
    if not was_online or app_update, do: broadcast_status(inst.device_id)
    inst
  end

  # An approved installation is only reachable once the agent has fetched its token.
  def online?(%Installation{status: "active", token_hash: hash, last_seen_at: %DateTime{} = seen})
      when is_binary(hash),
      do: DateTime.diff(now(), seen) < @online_seconds

  def online?(_), do: false

  def approve(device_id, user_id) do
    case get_installation(device_id) do
      %Installation{status: status} = inst when status in ["pending", "revoked"] ->
        {:ok, inst} =
          update_installation(inst, %{
            status: "active",
            enrollment_method: "approval",
            approved_by_user_id: user_id,
            approved_at: now(),
            token_hash: nil
          })

        log_event(
          Map.merge(audit_ids(inst), %{user_id: user_id, event_type: "enrollment_approved"})
        )

        broadcast_status(device_id)
        {:ok, inst}

      %Installation{} ->
        {:error, :invalid_state}

      nil ->
        {:error, :not_found}
    end
  end

  @doc """
  Revokes an installation and ends its open session. Pending and already revoked
  installations are removed, so the next enroll starts a fresh pending request
  (e.g. after the app was reinstalled with a new enrollment secret).
  """
  def revoke(device_id, user_id) do
    case get_installation(device_id) do
      nil ->
        {:error, :not_found}

      %Installation{status: status} = inst when status in ["pending", "revoked"] ->
        ids = audit_ids(inst)
        {:ok, _} = Repo.delete(inst)

        log_event(
          Map.merge(ids, %{installation_id: nil, user_id: user_id, event_type: "revoked"})
        )

        broadcast_status(device_id)
        {:ok, nil}

      inst ->
        {:ok, inst} = update_installation(inst, %{status: "revoked", token_hash: nil})
        if session = open_session(inst.id), do: end_session(session, "revoked")
        log_event(Map.merge(audit_ids(inst), %{user_id: user_id, event_type: "revoked"}))
        broadcast_status(device_id)
        {:ok, inst}
    end
  end

  defp sanitize_metadata(params) do
    %{}
    |> put_string(params, "app_version", :app_version, 64)
    |> put_string(params, "agent_version", :agent_version, 64)
    |> put_string(params, "android_version", :android_version, 64)
    |> put_string(params, "model", :model, 255)
    |> put_string(params, "id_source", :id_source, 32)
    |> put_enum(params, "root_mode", :root_mode, @root_modes)
    |> put_int(params, "sdk_int", :sdk_int)
    |> put_map(params, "capabilities", :capabilities, @capability_keys, &is_boolean/1)
    |> put_map(params, "screen", :screen, @screen_keys, &is_integer/1)
  end

  defp put_string(acc, params, key, field, max) do
    case params[key] do
      v when is_binary(v) and byte_size(v) <= max -> Map.put(acc, field, v)
      _ -> acc
    end
  end

  defp put_enum(acc, params, key, field, values) do
    if params[key] in values, do: Map.put(acc, field, params[key]), else: acc
  end

  defp put_int(acc, params, key, field) do
    case params[key] do
      v when is_integer(v) and v >= 0 and v < 1000 -> Map.put(acc, field, v)
      _ -> acc
    end
  end

  defp put_map(acc, params, key, field, keys, valid?) do
    case params[key] do
      m when is_map(m) ->
        Map.put(acc, field, for({k, v} <- m, k in keys, valid?.(v), into: %{}, do: {k, v}))

      _ ->
        acc
    end
  end

  defp valid_string?(v, min, max),
    do: is_binary(v) and byte_size(v) >= min and byte_size(v) <= max

  # ---------------------------------------------------------------------------
  # Sessions
  # ---------------------------------------------------------------------------

  def get_session(id) do
    case Ecto.UUID.cast(id) do
      {:ok, uuid} -> Repo.get(Session, uuid)
      :error -> nil
    end
  end

  @doc "The open (requested/active) session of a device's installation, or nil."
  def get_open_session(device_id) do
    case get_installation(device_id) do
      %Installation{id: id} -> open_session(id)
      nil -> nil
    end
  end

  @doc "The open (requested/active) session of an installation, or nil."
  def open_session(installation_id) do
    from(s in Session,
      where: s.installation_id == ^installation_id and s.status in ["requested", "active"],
      order_by: [desc: s.inserted_at],
      limit: 1
    )
    |> Repo.one()
  end

  @doc "PubSub topic on which the installation's long poll waits for session requests."
  def installation_topic(installation_id), do: "andromote:installation:#{installation_id}"

  @doc """
  Creates a session for `user_id` on a device whose installation is active.
  An earlier open session is ended with `replaced`.
  """
  def create_session(device_id, user_id, opts \\ []) do
    case get_installation(device_id) do
      %Installation{} = installation -> create_installation_session(installation, user_id, opts)
      nil -> {:error, :not_enrolled}
    end
  end

  @doc "Like `create_session/3`, for an installation (also one of a removed device)."
  def create_installation_session(installation, user_id, opts \\ [])

  def create_installation_session(%Installation{status: "active"} = inst, user_id, opts) do
    # Under the installation lock, so no session is admitted while an update
    # request is being stored (and the other way around).
    with_locked_installation(inst.id, fn
      %Installation{status: "active"} = inst ->
        if updating?(inst), do: {:error, :updating}, else: insert_session(inst, user_id, opts)

      _ ->
        {:error, :not_enrolled}
    end)
    |> case do
      {:ok, {inst, session}} ->
        log_event(
          Map.merge(audit_ids(session), %{
            session_id: session.id,
            user_id: user_id,
            event_type: "session_requested",
            ip: opts[:ip]
          })
        )

        Notifier.broadcast(installation_topic(inst.id), "session_requested", %{
          "session_id" => session.id
        })

        broadcast_status(inst.device_id)
        {:ok, session}

      {:error, :not_found} ->
        {:error, :not_enrolled}

      {:error, %Ecto.Changeset{errors: errors}} = error ->
        if Keyword.has_key?(errors, :installation_id) and not Keyword.get(opts, :retried, false),
          do: create_installation_session(inst, user_id, Keyword.put(opts, :retried, true)),
          else: error

      error ->
        error
    end
  end

  def create_installation_session(_installation, _user_id, _opts), do: {:error, :not_enrolled}

  defp insert_session(inst, user_id, opts) do
    if old = open_session(inst.id), do: end_session(old, "replaced")

    attrs =
      Map.merge(audit_ids(inst), %{
        user_id: user_id,
        status: "requested",
        client_ip: opts[:ip],
        video: sanitize_video(opts[:video] || %{}, @default_video)
      })

    case %Session{} |> Session.changeset(attrs) |> Repo.insert() do
      {:ok, session} -> {:ok, {inst, session}}
      error -> error
    end
  end

  def sanitize_video(params, base \\ %{}) when is_map(params) do
    Enum.reduce(params, base, fn
      {"codec", v}, acc when v in @video_codecs ->
        Map.put(acc, "codec", v)

      {"max_size", v}, acc when is_integer(v) and v >= 240 and v <= 4096 ->
        Map.put(acc, "max_size", v)

      {"bitrate", v}, acc when is_integer(v) and v >= 100_000 and v <= 20_000_000 ->
        Map.put(acc, "bitrate", v)

      {"fps", v}, acc when is_integer(v) and v >= 1 and v <= 60 ->
        Map.put(acc, "fps", v)

      _, acc ->
        acc
    end)
  end

  @doc "Marks a session active when the device peer joins the relay."
  def activate_session(session_id) do
    now = now()

    {count, _} =
      from(s in Session, where: s.id == ^session_id and s.status == "requested")
      |> Repo.update_all(set: [status: "active", started_at: now, updated_at: naive_now()])

    if count == 1 do
      session = Repo.get!(Session, session_id)

      log_event(
        Map.merge(audit_ids(session), %{
          session_id: session.id,
          user_id: session.user_id,
          event_type: "session_started"
        })
      )

      broadcast_status(session.device_id)
    end

    :ok
  end

  @doc "Ends a session (idempotent). Returns `{:ok, session}` or `{:error, :already_ended}`."
  def end_session(session_or_id, reason, opts \\ [])

  def end_session(%Session{id: id}, reason, opts), do: end_session(id, reason, opts)

  def end_session(session_id, reason, opts) when is_binary(session_id) do
    reason = if reason in Session.end_reasons(), do: reason, else: "error"
    now = now()

    {count, rows} =
      from(s in Session, where: s.id == ^session_id and s.status != "ended", select: s)
      |> Repo.update_all(
        set: [status: "ended", end_reason: reason, ended_at: now, updated_at: naive_now()]
      )

    case {count, rows} do
      {1, [session]} ->
        duration = if session.started_at, do: DateTime.diff(now, session.started_at), else: 0

        log_event(
          Map.merge(audit_ids(session), %{
            session_id: session.id,
            user_id: opts[:user_id] || session.user_id,
            event_type: "session_ended",
            metadata: %{"reason" => reason, "duration_s" => duration}
          })
        )

        Notifier.broadcast("andromote:session:#{session.id}", "ended", %{"reason" => reason})
        broadcast_status(session.device_id)
        {:ok, session}

      _ ->
        {:error, :already_ended}
    end
  end

  @doc """
  Claims the session's relay for `node`. Returns `:local`, `{:remote, node}` or
  `{:error, :ended}`. A claim older than #{@relay_stale_seconds}s can be taken over.
  """
  def claim_relay(session_id, node) do
    stale = DateTime.add(now(), -@relay_stale_seconds, :second)

    {count, _} =
      from(s in Session,
        where:
          s.id == ^session_id and s.status != "ended" and
            (is_nil(s.relay_node) or s.relay_node == ^node or s.relay_seen_at < ^stale)
      )
      |> Repo.update_all(set: [relay_node: node, relay_seen_at: now()])

    if count == 1 do
      :local
    else
      case Repo.get(Session, session_id) do
        %Session{status: "ended"} -> {:error, :ended}
        %Session{relay_node: other} when is_binary(other) -> {:remote, other}
        _ -> {:error, :ended}
      end
    end
  end

  def touch_relay(session_id, node) do
    from(s in Session, where: s.id == ^session_id and s.relay_node == ^node)
    |> Repo.update_all(set: [relay_seen_at: now()])

    :ok
  end

  @doc "Ends sessions that timed out. Called periodically by `Castmill.Andromote.Reaper`."
  def reap(now \\ now()) do
    unreachable = DateTime.add(now, -90, :second) |> to_naive()
    max_started = DateTime.add(now, -4 * 3600, :second)
    relay_stale = DateTime.add(now, -120, :second)

    requested =
      from(s in Session,
        where: s.status == "requested" and s.inserted_at < ^unreachable,
        select: s.id
      )
      |> Repo.all()

    too_long =
      from(s in Session,
        where: s.status == "active" and s.started_at < ^max_started,
        select: s.id
      )
      |> Repo.all()

    orphaned =
      from(s in Session,
        where:
          s.status == "active" and (is_nil(s.relay_seen_at) or s.relay_seen_at < ^relay_stale),
        select: s.id
      )
      |> Repo.all()

    Enum.each(requested, &end_session(&1, "device_unreachable"))
    Enum.each(too_long, &end_session(&1, "max_duration"))
    Enum.each(orphaned -- too_long, &end_session(&1, "error"))

    length(requested) + length(Enum.uniq(too_long ++ orphaned))
  end

  # ---------------------------------------------------------------------------
  # Relay tokens
  # ---------------------------------------------------------------------------

  def sign_relay_token(session_id, role, user_id \\ nil, is_root \\ false)
      when role in ["device", "viewer"] do
    Phoenix.Token.sign(CastmillWeb.Endpoint, @relay_token_salt, %{
      s: session_id,
      r: role,
      u: user_id,
      root: role == "viewer" and is_root == true
    })
  end

  @doc "Verifies a relay token and returns `{:ok, session, role, user_id}`."
  def verify_relay_token(token) when is_binary(token) do
    case verify_relay_token_with_root(token) do
      {:ok, session, role, user_id, _root} -> {:ok, session, role, user_id}
      error -> error
    end
  end

  def verify_relay_token(_), do: {:error, :invalid_token}

  @doc false
  def verify_relay_token_with_root(token) when is_binary(token) do
    with {:ok, %{s: session_id, r: role, u: user_id} = claims} <-
           Phoenix.Token.verify(CastmillWeb.Endpoint, @relay_token_salt, token,
             max_age: @relay_token_max_age
           ),
         %Session{status: status} = session when status != "ended" <- get_session(session_id) do
      {:ok, session, role, user_id, Map.get(claims, :root, false) == true}
    else
      _ -> {:error, :invalid_token}
    end
  end

  def verify_relay_token_with_root(_), do: {:error, :invalid_token}

  @doc "The session as returned to the device from poll."
  def device_session_payload(%Session{} = session) do
    %{
      id: session.id,
      token: sign_relay_token(session.id, "device"),
      relay_path: @relay_path,
      video: Map.merge(@default_video, session.video || %{})
    }
  end

  # ---------------------------------------------------------------------------
  # Status
  # ---------------------------------------------------------------------------

  @doc "Status payload for the dashboard (also pushed as `andromote:status`)."
  def status(device_id) do
    installation = get_installation(device_id)
    session = installation && installation.id |> open_session() |> Repo.preload(:user)

    %{
      installation:
        installation &&
          %{
            status: installation.status,
            online: online?(installation),
            last_seen_at: installation.last_seen_at,
            enrollment_method: installation.enrollment_method,
            app_version: installation.app_version,
            agent_version: installation.agent_version,
            android_version: installation.android_version,
            sdk_int: installation.sdk_int,
            model: installation.model,
            root_mode: installation.root_mode,
            id_source: installation.id_source,
            capabilities: installation.capabilities,
            screen: installation.screen,
            update:
              installation.status == "active" &&
                Castmill.PlayerUpdates.andromote_update(installation.app_version),
            app_update: app_update_payload(installation)
          },
      session:
        session &&
          %{
            id: session.id,
            status: session.status,
            user_id: session.user_id,
            user_name: session.user && session.user.name,
            user_email: session.user && session.user.email,
            inserted_at: session.inserted_at
          }
    }
  end

  def broadcast_status(nil), do: :ok
  def broadcast_status(device_id), do: Notifier.broadcast_status(device_id)

  # ---------------------------------------------------------------------------
  # Self-update
  #
  # A user requests an update; the next poll hands the target to the agent,
  # which reports its progress in poll metadata (`update_status`). The agent
  # verifies, test-runs and installs the APK and rolls back on its own when the
  # new version does not come back (see agents/systems/ANDROMOTE.md).
  # ---------------------------------------------------------------------------

  @doc "Whether the installation's agent can update itself."
  def self_update_supported?(%Installation{capabilities: %{"self_update" => true}}), do: true
  def self_update_supported?(_), do: false

  @doc "Whether a self-update is in progress (requested and not finished or timed out)."
  def updating?(%Installation{app_update: %{"state" => state} = update})
      when state not in @update_final,
      do: not update_expired?(update)

  def updating?(_), do: false

  defp update_expired?(update) do
    case DateTime.from_iso8601(update["updated_at"] || "") do
      {:ok, at, _} -> DateTime.diff(now(), at) > @update_timeout_seconds
      _ -> true
    end
  end

  @doc """
  Requests that the device's agent updates itself to the newest Andromote
  version. Requires an active, online installation whose agent supports it,
  no open session and no update in progress.
  """
  def request_update(device_id, user_id) do
    with %Installation{} = inst <- get_installation(device_id) || :not_found,
         # Read the bucket before taking the lock.
         target = Castmill.PlayerUpdates.andromote_target(),
         {:ok, inst} <- with_locked_installation(inst.id, &admit_update(&1, target, user_id)) do
      update = inst.app_update

      log_event(
        Map.merge(audit_ids(inst), %{
          user_id: user_id,
          event_type: "update_requested",
          metadata: %{"from" => update["from_version"], "to" => update["version"]}
        })
      )

      Notifier.broadcast(installation_topic(inst.id), "update_requested", %{"id" => update["id"]})
      broadcast_status(device_id)
      {:ok, inst}
    else
      reason when is_atom(reason) -> {:error, reason}
      {:error, _} = error -> error
    end
  end

  # Called with the installation row locked, so concurrent requests, sessions
  # and progress reports are checked against the latest state.
  defp admit_update(inst, target, user_id) do
    with %Installation{status: "active"} <- inst,
         true <- self_update_supported?(inst) || :not_supported,
         true <- online?(inst) || :offline,
         false <- updating?(inst) && :updating,
         nil <- open_session(inst.id) && :session_open,
         %{version: version, url: url} <- target || :up_to_date,
         true <- Castmill.PlayerUpdates.newer?(version, inst.app_version) || :up_to_date do
      at = DateTime.to_iso8601(now())

      update_installation(inst, %{
        app_update: %{
          "id" => Ecto.UUID.generate(),
          "version" => version,
          "manifest_url" => url,
          "from_version" => inst.app_version,
          "state" => "requested",
          "error" => nil,
          "requested_by" => user_id,
          "requested_at" => at,
          "updated_at" => at
        }
      })
    else
      %Installation{} -> {:error, :invalid_state}
      reason when is_atom(reason) -> {:error, reason}
    end
  end

  # Runs `fun` on the installation re-read with its row locked (FOR UPDATE).
  # `fun` returns {:ok, value} or {:error, reason}; errors roll back.
  defp with_locked_installation(id, fun) do
    Repo.transaction(fn ->
      case from(i in Installation, where: i.id == ^id, lock: "FOR UPDATE") |> Repo.one() do
        nil ->
          Repo.rollback(:not_found)

        inst ->
          case fun.(inst) do
            {:ok, value} -> value
            {:error, reason} -> Repo.rollback(reason)
          end
      end
    end)
  end

  @doc "Whether a requested update has not been picked up by the agent yet."
  def update_waiting?(%Installation{app_update: %{"state" => "requested"}} = inst),
    do: updating?(inst)

  def update_waiting?(_), do: false

  @doc "The update the agent should install, as returned from poll, or nil."
  def device_update_payload(%Installation{app_update: update} = inst) do
    if updating?(inst),
      do: %{id: update["id"], version: update["version"], manifest_url: update["manifest_url"]}
  end

  @doc "The latest self-update for the dashboard, or nil."
  def app_update_payload(%Installation{app_update: %{} = update} = inst) do
    update = if expire?(inst), do: expired(update), else: update

    %{
      state: update["state"],
      version: update["version"],
      from_version: update["from_version"],
      error: update["error"],
      requested_at: update["requested_at"],
      updated_at: update["updated_at"]
    }
  end

  def app_update_payload(_), do: nil

  defp expire?(%Installation{app_update: %{"state" => state}} = inst),
    do: state not in @update_final and not updating?(inst)

  defp expire?(_), do: false

  defp expired(update),
    do: Map.merge(update, %{"state" => "failed", "error" => "timeout"})

  # The new app_update (or nil when unchanged) and the audit event for it.
  defp progress_update(%Installation{app_update: %{} = update} = inst, metadata, reported) do
    cond do
      expire?(inst) ->
        {touch(expired(update)), "update_failed"}

      update["state"] in @update_final ->
        {nil, nil}

      is_map(reported) and reported["id"] == update["id"] and
        reported["state"] in @update_states and reported["state"] != update["state"] ->
        state = reported["state"]
        error = if valid_string?(reported["error"], 1, 200), do: reported["error"]
        {touch(Map.merge(update, %{"state" => state, "error" => error})), update_event(state)}

      # Installed by other means (for example by hand) while waiting for the agent.
      update["state"] == "requested" and is_binary(metadata[:app_version]) and
          not Castmill.PlayerUpdates.newer?(update["version"], metadata[:app_version]) ->
        {touch(Map.put(update, "state", "succeeded")), "update_succeeded"}

      true ->
        {nil, nil}
    end
  end

  defp progress_update(_inst, _metadata, _reported), do: {nil, nil}

  defp touch(update), do: Map.put(update, "updated_at", DateTime.to_iso8601(now()))

  defp update_event("downloading"), do: "update_started"
  defp update_event("succeeded"), do: "update_succeeded"
  defp update_event("failed"), do: "update_failed"
  defp update_event("rolled_back"), do: "update_rolled_back"
  defp update_event(_state), do: nil

  defp log_update_event(%Installation{app_update: update} = inst, event_type) do
    log_event(
      Map.merge(audit_ids(inst), %{
        event_type: event_type,
        metadata:
          %{"from" => update["from_version"], "to" => update["version"]}
          |> then(&if(update["error"], do: Map.put(&1, "error", update["error"]), else: &1))
      })
    )
  end

  # ---------------------------------------------------------------------------
  # Removed and re-registered devices
  # ---------------------------------------------------------------------------

  @doc """
  Called before `device` is removed. An active installation is kept as
  *unregistered* for the device's organization (its token keeps working, so
  the device stays reachable); pending and revoked ones are deleted. Sessions
  and audit events are kept (their `device_id` is cleared by the database).
  """
  def detach_device(%Device{} = device) do
    case get_installation(device.id) do
      %Installation{status: "active"} = inst ->
        {:ok, inst} =
          update_installation(inst, %{
            organization_id: device.organization_id,
            hardware_id: device.hardware_id,
            device_name: device.name,
            unregistered_at: now()
          })

        log_event(Map.merge(audit_ids(inst), %{event_type: "device_removed"}))
        {:ok, inst}

      %Installation{} = inst ->
        {:ok, _} = Repo.delete(inst)
        {:ok, nil}

      nil ->
        {:ok, nil}
    end
  end

  @doc """
  Links the unregistered installation with `device`'s hardware id in the
  device's organization (if any) to the newly registered `device`, together
  with its sessions and audit events. Returns the installation or nil.

  Registrations are unauthenticated and report their own hardware id, so an
  installation is never moved to another organization this way.
  """
  def relink_device(%Device{hardware_id: hardware_id, organization_id: org_id} = device)
      when is_binary(hardware_id) and is_binary(org_id) do
    inst =
      from(i in Installation,
        where:
          is_nil(i.device_id) and i.hardware_id == ^hardware_id and
            i.organization_id == ^org_id and i.status == "active",
        order_by: [desc: i.last_seen_at],
        limit: 1
      )
      |> Repo.one()

    if inst do
      Repo.transaction(fn ->
        inst =
          case update_installation(inst, %{
                 device_id: device.id,
                 device_name: device.name,
                 unregistered_at: nil
               }) do
            {:ok, inst} -> inst
            # Another installation was linked to this device first.
            {:error, _} -> Repo.rollback(:conflict)
          end

        for schema <- [Session, Event] do
          from(r in schema,
            where:
              r.installation_id == ^inst.id and r.organization_id == ^org_id and
                is_nil(r.device_id)
          )
          |> Repo.update_all(set: [device_id: device.id])
        end

        inst
      end)
      |> case do
        {:ok, inst} ->
          log_event(Map.merge(audit_ids(inst), %{event_type: "device_reregistered"}))
          broadcast_status(device.id)
          inst

        _ ->
          nil
      end
    end
  end

  def relink_device(_device), do: nil

  @doc "Unregistered (removed device) installations of an organization, newest first."
  def list_unregistered(organization_id) do
    from(i in Installation,
      where:
        i.organization_id == ^organization_id and is_nil(i.device_id) and i.status == "active",
      order_by: [desc: i.last_seen_at, desc: i.id]
    )
    |> Repo.all()
    |> Enum.map(fn inst ->
      session = open_session(inst.id)

      %{
        id: inst.id,
        device_name: inst.device_name,
        hardware_id: inst.hardware_id,
        online: online?(inst),
        last_seen_at: inst.last_seen_at,
        last_ip: inst.last_ip,
        unregistered_at: inst.unregistered_at,
        model: inst.model,
        android_version: inst.android_version,
        app_version: inst.app_version,
        session: session && %{id: session.id, status: session.status, user_id: session.user_id}
      }
    end)
  end

  @doc "An installation of `organization_id` by id (also after it was linked again), or nil."
  def get_organization_installation(organization_id, id) do
    with {:ok, uuid} <- Ecto.UUID.cast(id),
         {:ok, org} <- Ecto.UUID.cast(organization_id) do
      Repo.get_by(Installation, id: uuid, organization_id: org)
    else
      _ -> nil
    end
  end

  @doc """
  Only organization admins and device managers may reach a removed device:
  team-based device access no longer applies once the device is gone.
  """
  def can_access_unregistered?(organization_id, user_id) do
    Castmill.Organizations.get_user_role(organization_id, user_id) in [:admin, :device_manager]
  end

  # ---------------------------------------------------------------------------
  # Audit
  # ---------------------------------------------------------------------------

  # Keys that tie a session or audit event to its installation, organization and device.
  defp audit_ids(%Installation{} = inst),
    do: %{
      installation_id: inst.id,
      organization_id: inst.organization_id,
      device_id: inst.device_id
    }

  defp audit_ids(%Session{} = s),
    do: %{
      installation_id: s.installation_id,
      organization_id: s.organization_id,
      device_id: s.device_id
    }

  @doc "Audit keys of a session (for `log_event/1` callers such as the relay)."
  def session_audit_ids(%Session{} = s), do: audit_ids(s)

  def log_event(attrs) do
    case %Event{} |> Event.changeset(attrs) |> Repo.insert() do
      {:ok, event} ->
        {:ok, event}

      {:error, changeset} ->
        Logger.warning("Andromote audit event not stored: #{inspect(changeset.errors)}")
        {:error, changeset}
    end
  end

  def list_events(device_id, page \\ 1, page_size \\ 20) do
    page = max(page, 1)
    page_size = page_size |> max(1) |> min(100)
    base = from(e in Event, where: e.device_id == ^device_id)

    entries =
      from(e in base,
        left_join: u in assoc(e, :user),
        order_by: [desc: e.inserted_at, desc: e.id],
        offset: ^((page - 1) * page_size),
        limit: ^page_size,
        select: %{
          id: e.id,
          event_type: e.event_type,
          metadata: e.metadata,
          ip: e.ip,
          session_id: e.session_id,
          user_id: e.user_id,
          user_name: u.name,
          user_email: u.email,
          inserted_at: e.inserted_at
        }
      )
      |> Repo.all()

    %{data: entries, count: Repo.aggregate(base, :count)}
  end

  @doc "The latest sessions that reached the device (connections), newest first."
  def list_connections(device_id, limit \\ 10) do
    limit = limit |> max(1) |> min(50)

    from(s in Session,
      left_join: u in assoc(s, :user),
      where: s.device_id == ^device_id and not is_nil(s.started_at),
      order_by: [desc: s.started_at, desc: s.id],
      limit: ^limit,
      select: %{
        id: s.id,
        status: s.status,
        end_reason: s.end_reason,
        client_ip: s.client_ip,
        started_at: s.started_at,
        ended_at: s.ended_at,
        user_id: s.user_id,
        user_name: u.name,
        user_email: u.email
      }
    )
    |> Repo.all()
  end

  defp now, do: DateTime.utc_now() |> DateTime.truncate(:second)
  defp naive_now, do: NaiveDateTime.utc_now() |> NaiveDateTime.truncate(:second)
  defp to_naive(dt), do: dt |> DateTime.to_naive() |> NaiveDateTime.truncate(:second)
end

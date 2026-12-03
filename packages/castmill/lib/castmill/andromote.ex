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
  @capability_keys ~w(h264 jpeg input clipboard files)
  @screen_keys ~w(width height rotation density)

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

        if device do
          do_enroll(device, secret, not is_nil(zero_touch_device), params, ip)
        else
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

  defp do_enroll(device, secret, zero_touch?, params, ip) do
    secret_hash = hash_secret(secret)
    metadata = sanitize_metadata(params)
    now = now()
    installation = get_installation(device.id)

    base = Map.merge(metadata, %{last_ip: ip, last_seen_at: now})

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
            log_event(%{device_id: device.id, event_type: "enrolled", ip: ip})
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
            log_event(%{device_id: device.id, event_type: "enrollment_pending", ip: ip})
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
    attrs = params |> sanitize_metadata() |> Map.merge(%{last_seen_at: now(), last_ip: ip})
    {:ok, inst} = update_installation(installation, attrs)
    if not was_online, do: broadcast_status(inst.device_id)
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

        log_event(%{device_id: device_id, user_id: user_id, event_type: "enrollment_approved"})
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
        {:ok, _} = Repo.delete(inst)
        log_event(%{device_id: device_id, user_id: user_id, event_type: "revoked"})
        broadcast_status(device_id)
        {:ok, nil}

      inst ->
        {:ok, inst} = update_installation(inst, %{status: "revoked", token_hash: nil})
        if session = get_open_session(device_id), do: end_session(session, "revoked")
        log_event(%{device_id: device_id, user_id: user_id, event_type: "revoked"})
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

  def get_open_session(device_id) do
    from(s in Session,
      where: s.device_id == ^device_id and s.status in ["requested", "active"],
      order_by: [desc: s.inserted_at],
      limit: 1
    )
    |> Repo.one()
  end

  @doc """
  Creates a session for `user_id` on a device whose installation is active.
  An earlier open session is ended with `replaced`.
  """
  def create_session(device_id, user_id, opts \\ []) do
    case get_installation(device_id) do
      %Installation{status: "active"} ->
        if old = get_open_session(device_id), do: end_session(old, "replaced")

        attrs = %{
          device_id: device_id,
          user_id: user_id,
          status: "requested",
          client_ip: opts[:ip],
          video: sanitize_video(opts[:video] || %{}, @default_video)
        }

        case %Session{} |> Session.changeset(attrs) |> Repo.insert() do
          {:ok, session} ->
            log_event(%{
              device_id: device_id,
              session_id: session.id,
              user_id: user_id,
              event_type: "session_requested",
              ip: opts[:ip]
            })

            Notifier.broadcast("andromote:device:#{device_id}", "session_requested", %{
              "session_id" => session.id
            })

            broadcast_status(device_id)
            {:ok, session}

          {:error, %Ecto.Changeset{errors: errors} = changeset} ->
            if Keyword.has_key?(errors, :device_id) and not Keyword.get(opts, :retried, false),
              do: create_session(device_id, user_id, Keyword.put(opts, :retried, true)),
              else: {:error, changeset}
        end

      _ ->
        {:error, :not_enrolled}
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

      log_event(%{
        device_id: session.device_id,
        session_id: session.id,
        user_id: session.user_id,
        event_type: "session_started"
      })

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

        log_event(%{
          device_id: session.device_id,
          session_id: session.id,
          user_id: opts[:user_id] || session.user_id,
          event_type: "session_ended",
          metadata: %{"reason" => reason, "duration_s" => duration}
        })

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

  def sign_relay_token(session_id, role, user_id \\ nil) when role in ["device", "viewer"] do
    Phoenix.Token.sign(CastmillWeb.Endpoint, @relay_token_salt, %{
      s: session_id,
      r: role,
      u: user_id
    })
  end

  @doc "Verifies a relay token and returns `{:ok, session, role, user_id}`."
  def verify_relay_token(token) when is_binary(token) do
    with {:ok, %{s: session_id, r: role, u: user_id}} <-
           Phoenix.Token.verify(CastmillWeb.Endpoint, @relay_token_salt, token,
             max_age: @relay_token_max_age
           ),
         %Session{status: status} = session when status != "ended" <- get_session(session_id) do
      {:ok, session, role, user_id}
    else
      _ -> {:error, :invalid_token}
    end
  end

  def verify_relay_token(_), do: {:error, :invalid_token}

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
    session = installation && get_open_session(device_id) |> Repo.preload(:user)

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
            screen: installation.screen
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

  def broadcast_status(device_id), do: Notifier.broadcast_status(device_id)

  # ---------------------------------------------------------------------------
  # Audit
  # ---------------------------------------------------------------------------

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

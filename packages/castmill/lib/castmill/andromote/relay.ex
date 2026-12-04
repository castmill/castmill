defmodule Castmill.Andromote.Relay do
  @moduledoc """
  Relays one Andromote session between the device and the viewer.

  A relay runs on the session's home node (claimed in the database, see
  `Castmill.Andromote.claim_relay/2`). Peers are processes on this node: relay
  WebSocket transports, or bridge connections for peers on other nodes.

  Peer → relay: `{:peer_in, role, pid, frame}`.
  Relay → peer: `{:andromote_relay, :frame, iodata}` and
  `{:andromote_relay, :close, iodata}` (a final frame before closing).
  """
  use GenServer, restart: :temporary

  alias Castmill.Andromote
  alias Castmill.Andromote.Notifier

  require Logger

  @video_config 0x01
  @video_frame 0x02
  @control 0x10
  @event 0x11
  @file_data 0x20
  @system 0x40

  @device_grace_ms 90_000
  @viewer_grace_ms 120_000
  @touch_ms 30_000
  # Pending messages in the viewer process before video is dropped.
  @viewer_queue_limit 8
  # Minimum interval between congestion signals / keyframe requests to the device.
  @signal_interval_ms 1_000

  # ---------------------------------------------------------------------------
  # API
  # ---------------------------------------------------------------------------

  def start_link(opts) do
    session = Keyword.fetch!(opts, :session)
    GenServer.start_link(__MODULE__, opts, name: via(session.id))
  end

  def via(session_id), do: {:via, Registry, {Castmill.Andromote.Registry, session_id}}

  def whereis(session_id) do
    case Registry.lookup(Castmill.Andromote.Registry, session_id) do
      [{pid, _}] -> pid
      [] -> nil
    end
  end

  @doc "Finds or starts the local relay for `session`."
  def ensure_started(session, opts \\ []) do
    spec = {__MODULE__, Keyword.merge(opts, session: session)}

    case DynamicSupervisor.start_child(Castmill.Andromote.RelaySupervisor, spec) do
      {:ok, pid} -> {:ok, pid}
      {:error, {:already_started, pid}} -> {:ok, pid}
      error -> error
    end
  end

  @doc "Joins `pid` as `role` (\"device\" | \"viewer\"). Returns `{:ok, relay_pid}`."
  def join(session, role, pid, meta \\ %{}) when role in ["device", "viewer"] do
    with {:ok, relay} <- ensure_started(session) do
      try do
        case GenServer.call(relay, {:join, role, pid, meta}) do
          :ok -> {:ok, relay}
          error -> error
        end
      catch
        :exit, _ -> {:error, :ended}
      end
    end
  end

  def system_frame(map), do: [@system, Jason.encode!(map)]

  # ---------------------------------------------------------------------------
  # GenServer
  # ---------------------------------------------------------------------------

  @impl true
  def init(opts) do
    session = Keyword.fetch!(opts, :session)
    node_id = Keyword.get(opts, :node_id, Castmill.Andromote.Bridge.node_id())
    Notifier.subscribe("andromote:session:#{session.id}")

    state = %{
      session_id: session.id,
      audit: Andromote.session_audit_ids(session),
      user_id: session.user_id,
      node_id: node_id,
      peers: %{"device" => nil, "viewer" => nil},
      peer_meta: %{},
      config: nil,
      hello: nil,
      csd: nil,
      dropping: false,
      last_congestion: nil,
      last_keyframe_request: nil,
      clipboard_from_device: 0,
      timers: %{},
      device_grace: Keyword.get(opts, :device_grace_ms, @device_grace_ms),
      viewer_grace: Keyword.get(opts, :viewer_grace_ms, @viewer_grace_ms)
    }

    Process.send_after(self(), :touch, @touch_ms)

    state =
      state
      |> start_timer("device", state.device_grace)
      |> start_timer("viewer", state.viewer_grace)

    {:ok, state}
  end

  @impl true
  def handle_call({:join, role, pid, meta}, _from, state) do
    state =
      case state.peers[role] do
        {old_pid, ref} when old_pid != pid ->
          Process.demonitor(ref, [:flush])
          send(old_pid, {:andromote_relay, :close, system_frame(%{t: "replaced"})})
          state

        _ ->
          state
      end

    ref = Process.monitor(pid)
    state = put_in(state.peers[role], {pid, ref}) |> cancel_timer(role)
    state = Map.update!(state, :peer_meta, fn m -> Map.put(m, role, meta) end)
    notify_other(state, role, "connected")
    state = on_join(role, state)
    {:reply, :ok, state}
  end

  @impl true
  def handle_info({:peer_in, role, pid, frame}, state) when is_binary(frame) do
    case state.peers[role] do
      {^pid, _} -> {:noreply, route(role, frame, state)}
      _ -> {:noreply, state}
    end
  end

  def handle_info({:DOWN, ref, :process, _pid, _reason}, state) do
    case Enum.find(state.peers, fn {_, peer} -> match?({_, ^ref}, peer) end) do
      {role, _} ->
        state = put_in(state.peers[role], nil)
        notify_other(state, role, "disconnected")
        grace = if role == "device", do: state.device_grace, else: state.viewer_grace
        {:noreply, start_timer(state, role, grace)}

      nil ->
        {:noreply, state}
    end
  end

  def handle_info({:grace_expired, role}, state) do
    reason = if role == "device", do: "device_unreachable", else: "viewer_gone"
    Andromote.end_session(state.session_id, reason)
    # The "ended" notification stops us; stop anyway if it was already ended.
    {:noreply, state, 5_000}
  end

  def handle_info({:andromote, "ended", %{"reason" => reason}}, state) do
    close_all(state, system_frame(%{t: "ended", reason: reason}))
    {:stop, :normal, state}
  end

  def handle_info(:touch, state) do
    Andromote.touch_relay(state.session_id, state.node_id)
    Process.send_after(self(), :touch, @touch_ms)
    {:noreply, state}
  end

  def handle_info(:timeout, state) do
    close_all(state, system_frame(%{t: "ended", reason: "error"}))
    {:stop, :normal, state}
  end

  def handle_info(_msg, state), do: {:noreply, state}

  @impl true
  def terminate(_reason, state) do
    if state.clipboard_from_device > 0 do
      Andromote.log_event(
        Map.merge(state.audit, %{
          session_id: state.session_id,
          user_id: state.user_id,
          event_type: "clipboard_from_device",
          metadata: %{"count" => state.clipboard_from_device}
        })
      )
    end

    :ok
  end

  # ---------------------------------------------------------------------------
  # Routing
  # ---------------------------------------------------------------------------

  defp on_join("device", state) do
    Andromote.activate_session(state.session_id)
    if state.peers["viewer"], do: send_to(state, "device", control(%{t: "keyframe"}))
    # A new device connection starts a new encoder: drop the stale cache.
    %{state | config: nil, hello: nil, csd: nil, dropping: false}
  end

  defp on_join("viewer", state) do
    # The device sends its hello once per connection, possibly before the viewer joins.
    # A cached key frame is not replayed: it is stale and, on a slow link, large. The
    # device sends a fresh one on request.
    for frame <- [state.hello, state.config, state.csd], frame != nil do
      send_to(state, "viewer", frame)
    end

    send_to(state, "device", control(%{t: "keyframe"}))
    %{state | dropping: false}
  end

  defp route("device", <<@video_config, _::binary>> = frame, state) do
    send_to(state, "viewer", frame)
    %{state | config: frame, csd: nil}
  end

  defp route("device", <<@video_frame, flags, pts::64, _::binary>> = frame, state) do
    key? = Bitwise.band(flags, 1) == 1
    csd? = Bitwise.band(flags, 2) == 2

    cond do
      csd? and not key? ->
        send_to(state, "viewer", frame)
        %{state | csd: frame}

      # On a slow viewer link a keyframe (the largest frame) would only deepen
      # the backlog: drop it too and ask the device to lower its bitrate. A
      # fresh keyframe is requested once it drained.
      viewer_congested?(state) ->
        ack_dropped(state, pts)
        signal_congestion(%{state | dropping: true})

      key? ->
        send_to(state, "viewer", frame)
        %{state | dropping: false}

      state.dropping ->
        ack_dropped(state, pts)
        request_keyframe(state)

      true ->
        send_to(state, "viewer", frame)
        state
    end
  end

  defp route("device", <<@event, json::binary>> = frame, state) do
    send_to(state, "viewer", frame)

    case json_type(json, ["\"clipboard\"", "\"hello\""]) do
      "clipboard" -> %{state | clipboard_from_device: state.clipboard_from_device + 1}
      "hello" -> %{state | hello: frame}
      _ -> state
    end
  end

  defp route("device", <<@file_data, _::binary>> = frame, state) do
    send_to(state, "viewer", frame)
    state
  end

  defp route("viewer", <<@control, json::binary>> = frame, state) do
    audit_control(json, state)
    send_to(state, "device", frame)
    state
  end

  defp route("viewer", <<@file_data, _::binary>> = frame, state) do
    send_to(state, "device", frame)
    state
  end

  defp route(_role, _frame, state), do: state

  # The device paces video by viewer acknowledgements (`{"t":"ack","pts":n}`);
  # frames dropped here are acknowledged on the viewer's behalf.
  defp ack_dropped(state, pts) do
    if state.peers["viewer"], do: send_to(state, "device", control(%{t: "ack", pts: pts}))
  end

  defp signal_congestion(state) do
    if due?(state.last_congestion) do
      send_to(state, "device", control(%{t: "congestion"}))
      %{state | last_congestion: now_ms()}
    else
      state
    end
  end

  defp request_keyframe(state) do
    if due?(state.last_keyframe_request) do
      send_to(state, "device", control(%{t: "keyframe"}))
      %{state | last_keyframe_request: now_ms()}
    else
      state
    end
  end

  defp due?(nil), do: true
  defp due?(last), do: now_ms() - last >= @signal_interval_ms

  defp now_ms, do: System.monotonic_time(:millisecond)

  defp viewer_congested?(state) do
    case state.peers["viewer"] do
      {pid, _} ->
        case Process.info(pid, :message_queue_len) do
          {:message_queue_len, len} -> len > @viewer_queue_limit
          # Peers on other nodes are proxied by local bridge processes.
          nil -> false
        end

      nil ->
        false
    end
  end

  @audited ~w(fs_download fs_upload fs_delete fs_rename fs_mkdir clipboard_set)

  # Only messages that may be audited are decoded (any JSON key order).
  defp json_type(json, needles) do
    with {_, _} <- :binary.match(json, needles),
         {:ok, %{"t" => t}} <- Jason.decode(json) do
      t
    else
      _ -> nil
    end
  end

  defp audit_control(json, state) do
    if :binary.match(json, ["\"fs_", "\"clipboard_"]) != :nomatch do
      case Jason.decode(json) do
        {:ok, %{"t" => t} = msg} when t in @audited ->
          ip = get_in(state, [:peer_meta, "viewer", :ip])

          Andromote.log_event(
            Map.merge(state.audit, %{
              session_id: state.session_id,
              user_id: get_in(state, [:peer_meta, "viewer", :user_id]) || state.user_id,
              event_type: audit_type(t),
              metadata: audit_metadata(t, msg),
              ip: ip
            })
          )

        _ ->
          :ok
      end
    end
  end

  defp audit_type("fs_download"), do: "file_download"
  defp audit_type("fs_upload"), do: "file_upload"
  defp audit_type("fs_delete"), do: "file_delete"
  defp audit_type("fs_rename"), do: "file_rename"
  defp audit_type("fs_mkdir"), do: "file_mkdir"
  defp audit_type("clipboard_set"), do: "clipboard_to_device"

  defp audit_metadata("fs_rename", msg), do: %{"from" => str(msg["from"]), "to" => str(msg["to"])}

  defp audit_metadata("fs_upload", msg),
    do: %{"path" => str(msg["path"]), "size" => if(is_integer(msg["size"]), do: msg["size"])}

  defp audit_metadata("clipboard_set", msg),
    do: %{"length" => if(is_binary(msg["text"]), do: String.length(msg["text"]), else: 0)}

  defp audit_metadata(_, msg), do: %{"path" => str(msg["path"])}

  defp str(v) when is_binary(v), do: String.slice(v, 0, 1024)
  defp str(_), do: nil

  # ---------------------------------------------------------------------------
  # Helpers
  # ---------------------------------------------------------------------------

  defp control(map), do: [@control, Jason.encode!(map)]

  defp send_to(state, role, frame) do
    case state.peers[role] do
      {pid, _} -> send(pid, {:andromote_relay, :frame, frame})
      nil -> :ok
    end
  end

  defp notify_other(state, role, connection_state) do
    other = if role == "device", do: "viewer", else: "device"
    send_to(state, other, system_frame(%{t: "peer", role: role, state: connection_state}))
  end

  defp close_all(state, frame) do
    for {_role, {pid, _}} <- state.peers, do: send(pid, {:andromote_relay, :close, frame})
  end

  defp start_timer(state, role, ms) do
    state = cancel_timer(state, role)
    ref = Process.send_after(self(), {:grace_expired, role}, ms)
    %{state | timers: Map.put(state.timers, role, ref)}
  end

  defp cancel_timer(state, role) do
    case Map.pop(state.timers, role) do
      {nil, _} ->
        state

      {ref, timers} ->
        Process.cancel_timer(ref)
        %{state | timers: timers}
    end
  end
end

defmodule CastmillWeb.AndromoteRelaySocket do
  @moduledoc """
  Raw binary WebSocket for Andromote sessions at
  `/andromote/relay/websocket?token=<relay token>`.

  Each connection is one peer (the device or the viewer) of one session. The
  frames are forwarded to the session's `Castmill.Andromote.Relay`, directly
  or through `Castmill.Andromote.Bridge` when the relay runs on another node.
  """
  @behaviour Phoenix.Socket.Transport

  alias Castmill.Andromote
  alias Castmill.Andromote.{Bridge, Relay}

  require Logger

  @impl true
  def child_spec(_opts), do: :ignore

  @impl true
  def connect(%{params: params, connect_info: connect_info}) do
    case Andromote.verify_relay_token(params["token"]) do
      {:ok, session, role, user_id} ->
        {:ok,
         %{
           session: session,
           role: role,
           user_id: user_id,
           ip: peer_ip(connect_info),
           handle: nil,
           early: []
         }}

      {:error, _} ->
        :error
    end
  end

  @impl true
  def init(state) do
    send(self(), :attach)
    {:ok, state}
  end

  @impl true
  def handle_in({frame, opts}, %{handle: handle} = state) when is_pid(handle) do
    if opts[:opcode] == :binary and byte_size(frame) > 0 do
      send(handle, {:peer_in, state.role, self(), frame})
    end

    {:ok, state}
  end

  # Frames received before the relay is attached are kept (bounded) and sent after.
  def handle_in({frame, opts}, %{handle: nil, early: early} = state)
      when length(early) < 32 do
    if opts[:opcode] == :binary and byte_size(frame) > 0,
      do: {:ok, %{state | early: [frame | early]}},
      else: {:ok, state}
  end

  def handle_in(_message, state), do: {:ok, state}

  @impl true
  def handle_info(:attach, state) do
    meta = %{user_id: state.user_id, ip: state.ip}

    case Bridge.attach(state.session, state.role, self(), meta) do
      {:ok, handle} ->
        Process.monitor(handle)

        for frame <- Enum.reverse(state.early),
            do: send(handle, {:peer_in, state.role, self(), frame})

        {:ok, %{state | handle: handle, early: []}}

      {:error, reason} ->
        Logger.info(
          "Andromote relay attach failed for session #{state.session.id}: #{inspect(reason)}"
        )

        reason = if reason == :ended, do: state.session.end_reason || "stopped", else: "error"
        close(Relay.system_frame(%{t: "ended", reason: reason}), state)
    end
  end

  def handle_info({:andromote_relay, :frame, frame}, state),
    do: {:push, {:binary, frame}, state}

  def handle_info({:andromote_relay, :close, frame}, state), do: close(frame, state)

  def handle_info({:DOWN, _, :process, pid, _}, %{handle: pid} = state) do
    close(Relay.system_frame(%{t: "ended", reason: "error"}), %{state | handle: nil})
  end

  def handle_info(:stop, state), do: {:stop, :normal, state}
  def handle_info(_message, state), do: {:ok, state}

  @impl true
  def terminate(_reason, _state), do: :ok

  defp close(frame, state) do
    send(self(), :stop)
    {:push, {:binary, frame}, %{state | handle: nil}}
  end

  defp peer_ip(connect_info) do
    case connect_info do
      %{peer_data: %{address: address}} ->
        conn = %Plug.Conn{remote_ip: address, req_headers: Map.get(connect_info, :x_headers, [])}
        Andromote.client_ip(conn)

      _ ->
        nil
    end
  end
end

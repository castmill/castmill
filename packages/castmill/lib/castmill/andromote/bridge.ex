defmodule Castmill.Andromote.Bridge do
  @moduledoc """
  Connects relay peers to the session's home node when they land on another
  web node (nodes are not clustered).

  The bridge is plain TCP with 4-byte length-prefixed packets and is meant for
  a private network. A connection starts with an HMAC-signed JSON handshake;
  after that, packets are `<<0, frame>>` (relay frame), `<<1, frame>>` (final
  frame before close) or `<<2>>` (handshake accepted).

  Configure with `ANDROMOTE_BRIDGE_PORT`, `ANDROMOTE_BRIDGE_HOST` and
  `ANDROMOTE_BRIDGE_SECRET` (see `config/runtime.exs`). Without a port the
  bridge is off and every session must be served by a single node.
  """
  alias Castmill.Andromote
  alias Castmill.Andromote.{Notifier, Relay}

  require Logger

  @max_skew_s 60

  def config, do: Application.get_env(:castmill, __MODULE__, [])
  def enabled?, do: is_integer(config()[:port])

  @doc "Identifier stored in `andromote_sessions.relay_node` for this node."
  def node_id do
    if enabled?() do
      "#{config()[:host] || hostname()}:#{config()[:port]}"
    else
      "local:" <> Notifier.origin()
    end
  end

  defp hostname do
    {:ok, name} = :inet.gethostname()
    to_string(name)
  end

  @doc """
  Attaches `owner` (a relay socket process) to the session: either to the
  local relay or through the bridge. Returns `{:ok, handle_pid}`; the owner
  sends `{:peer_in, role, owner, frame}` to the handle.
  """
  def attach(session, role, owner, meta) do
    case Andromote.claim_relay(session.id, node_id()) do
      :local ->
        Relay.join(session, role, owner, meta)

      {:remote, "local:" <> _} ->
        {:error, :no_bridge}

      {:remote, address} ->
        if enabled?(),
          do: __MODULE__.Client.start_link(owner, address, session.id, role, meta),
          else: {:error, :no_bridge}

      {:error, reason} ->
        {:error, reason}
    end
  end

  # ---------------------------------------------------------------------------
  # Handshake
  # ---------------------------------------------------------------------------

  def secret do
    config()[:secret] ||
      Plug.Crypto.KeyGenerator.generate(
        CastmillWeb.Endpoint.config(:secret_key_base),
        "andromote bridge"
      )
  end

  def sign_handshake(fields, ts \\ System.system_time(:second)) do
    fields =
      Map.merge(fields, %{"ts" => ts, "nonce" => Base.encode16(:crypto.strong_rand_bytes(8))})

    Map.put(fields, "mac", mac(fields))
  end

  def verify_handshake(%{"mac" => mac, "ts" => ts} = fields)
      when is_binary(mac) and is_integer(ts) do
    expected = mac(fields)

    cond do
      abs(System.system_time(:second) - ts) > @max_skew_s -> {:error, :expired}
      byte_size(mac) != byte_size(expected) -> {:error, :bad_mac}
      not Plug.Crypto.secure_compare(mac, expected) -> {:error, :bad_mac}
      true -> {:ok, fields}
    end
  end

  def verify_handshake(_), do: {:error, :bad_handshake}

  defp mac(fields) do
    data =
      Enum.map_join(~w(session role user ip ts nonce), "|", fn k -> to_string(fields[k]) end)

    :crypto.mac(:hmac, :sha256, secret(), "v1|" <> data) |> Base.encode16(case: :lower)
  end

  def tcp_opts,
    do: [:binary, packet: 4, packet_size: 16 * 1024 * 1024, active: false, nodelay: true]

  # ---------------------------------------------------------------------------
  # Client (runs on the node the peer is connected to)
  # ---------------------------------------------------------------------------

  defmodule Client do
    @moduledoc false
    use GenServer, restart: :temporary

    alias Castmill.Andromote.Bridge

    # Not linked: the owner monitors the client, and a failed connect must not
    # crash the owner.
    def start_link(owner, address, session_id, role, meta) do
      case GenServer.start(__MODULE__, {owner, address, session_id, role, meta}) do
        {:ok, pid} -> {:ok, pid}
        :ignore -> {:error, :ended}
        {:error, reason} -> {:error, reason}
      end
    end

    @impl true
    def init({owner, address, session_id, role, meta}) do
      Process.monitor(owner)

      with [host, port] <- String.split(address, ":", parts: 2),
           {port, ""} <- Integer.parse(port),
           {:ok, sock} <-
             :gen_tcp.connect(String.to_charlist(host), port, Bridge.tcp_opts(), 5_000),
           handshake =
             Bridge.sign_handshake(%{
               "session" => session_id,
               "role" => role,
               "user" => meta[:user_id],
               "ip" => meta[:ip]
             }),
           :ok <- :gen_tcp.send(sock, Jason.encode!(handshake)),
           {:ok, <<2>>} <- :gen_tcp.recv(sock, 0, 5_000) do
        :inet.setopts(sock, active: :once)
        {:ok, %{sock: sock, owner: owner, role: role}}
      else
        {:ok, <<1, frame::binary>>} ->
          send(owner, {:andromote_relay, :close, frame})
          :ignore

        _ ->
          {:stop, :bridge_unavailable}
      end
    end

    @impl true
    def handle_info({:peer_in, _role, owner, frame}, %{owner: owner} = state) do
      case :gen_tcp.send(state.sock, [0, frame]) do
        :ok -> {:noreply, state}
        _ -> {:stop, :normal, state}
      end
    end

    def handle_info({:tcp, sock, <<0, frame::binary>>}, %{sock: sock} = state) do
      send(state.owner, {:andromote_relay, :frame, frame})
      :inet.setopts(sock, active: :once)
      {:noreply, state}
    end

    def handle_info({:tcp, sock, <<1, frame::binary>>}, %{sock: sock} = state) do
      send(state.owner, {:andromote_relay, :close, frame})
      {:stop, :normal, state}
    end

    def handle_info({:tcp_closed, _}, state), do: {:stop, :normal, state}
    def handle_info({:tcp_error, _, _}, state), do: {:stop, :normal, state}
    def handle_info({:DOWN, _, :process, _, _}, state), do: {:stop, :normal, state}
    def handle_info(_, state), do: {:noreply, state}

    @impl true
    def terminate(_reason, %{sock: sock}), do: :gen_tcp.close(sock)
    def terminate(_reason, _state), do: :ok
  end

  # ---------------------------------------------------------------------------
  # Server (runs on every node with the bridge enabled)
  # ---------------------------------------------------------------------------

  defmodule Listener do
    @moduledoc false
    use GenServer

    alias Castmill.Andromote.Bridge

    require Logger

    def start_link(opts), do: GenServer.start_link(__MODULE__, opts, name: __MODULE__)

    @impl true
    def init(opts) do
      port = Keyword.fetch!(opts, :port)

      case :gen_tcp.listen(port, Bridge.tcp_opts() ++ [reuseaddr: true]) do
        {:ok, listen} ->
          {:ok, actual} = :inet.port(listen)
          parent = self()
          acceptor = spawn_link(fn -> accept_loop(listen, parent) end)
          Logger.info("Andromote bridge listening on port #{actual}")
          {:ok, %{listen: listen, port: actual, acceptor: acceptor}}

        {:error, reason} ->
          {:stop, reason}
      end
    end

    def port(server \\ __MODULE__), do: GenServer.call(server, :port)

    @impl true
    def handle_call(:port, _from, state), do: {:reply, state.port, state}

    defp accept_loop(listen, parent) do
      case :gen_tcp.accept(listen) do
        {:ok, sock} ->
          {:ok, pid} =
            DynamicSupervisor.start_child(
              Castmill.Andromote.RelaySupervisor,
              {Bridge.Conn, sock}
            )

          :gen_tcp.controlling_process(sock, pid)
          send(pid, :start)
          accept_loop(listen, parent)

        {:error, :closed} ->
          :ok

        {:error, _} ->
          accept_loop(listen, parent)
      end
    end
  end

  defmodule Conn do
    @moduledoc false
    use GenServer, restart: :temporary

    alias Castmill.Andromote
    alias Castmill.Andromote.{Bridge, Relay}

    def start_link(sock), do: GenServer.start_link(__MODULE__, sock)

    @impl true
    def init(sock), do: {:ok, %{sock: sock, relay: nil, role: nil}}

    @impl true
    def handle_info(:start, %{sock: sock} = state) do
      with {:ok, json} <- :gen_tcp.recv(sock, 0, 5_000),
           {:ok, fields} <- Jason.decode(json),
           {:ok, fields} <- Bridge.verify_handshake(fields),
           %{"session" => session_id, "role" => role} when role in ["device", "viewer"] <- fields,
           %Andromote.Session{status: status} = session when status != "ended" <-
             Andromote.get_session(session_id),
           :local <- Andromote.claim_relay(session.id, Bridge.node_id()),
           {:ok, relay} <-
             Relay.join(session, role, self(), %{user_id: fields["user"], ip: fields["ip"]}) do
        Process.monitor(relay)
        :ok = :gen_tcp.send(sock, <<2>>)
        :inet.setopts(sock, active: :once)
        {:noreply, %{state | relay: relay, role: role}}
      else
        _ ->
          :gen_tcp.send(sock, [1, Relay.system_frame(%{t: "ended", reason: "error"})])
          {:stop, :normal, state}
      end
    end

    def handle_info({:tcp, sock, <<0, frame::binary>>}, %{sock: sock} = state) do
      send(state.relay, {:peer_in, state.role, self(), frame})
      :inet.setopts(sock, active: :once)
      {:noreply, state}
    end

    def handle_info({:andromote_relay, :frame, frame}, state) do
      case :gen_tcp.send(state.sock, [0, frame]) do
        :ok -> {:noreply, state}
        _ -> {:stop, :normal, state}
      end
    end

    def handle_info({:andromote_relay, :close, frame}, state) do
      :gen_tcp.send(state.sock, [1, frame])
      {:stop, :normal, state}
    end

    def handle_info({:DOWN, _, :process, _, _}, state) do
      :gen_tcp.send(state.sock, [1, Relay.system_frame(%{t: "ended", reason: "error"})])
      {:stop, :normal, state}
    end

    def handle_info({:tcp_closed, _}, state), do: {:stop, :normal, state}
    def handle_info({:tcp_error, _, _}, state), do: {:stop, :normal, state}
    def handle_info(_, state), do: {:noreply, state}

    @impl true
    def terminate(_reason, %{sock: sock}) do
      :gen_tcp.close(sock)
      :ok
    end
  end
end

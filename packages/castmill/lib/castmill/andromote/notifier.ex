defmodule Castmill.Andromote.Notifier do
  @moduledoc """
  Cross-node signaling for Andromote.

  Web nodes are not clustered, so a local `Phoenix.PubSub` broadcast would not
  reach a long poll or relay on another node. Every message is therefore
  broadcast locally and also sent with Postgres `NOTIFY andromote`. The
  listener on each node re-broadcasts notifications from other nodes.

  Local subscribers receive `{:andromote, event, payload}` with string keys.
  Status changes are delivered to `device_updates:<device_id>` as
  `%{andromote: status}` for `CastmillWeb.DeviceUpdatesChannel`.
  """
  use GenServer

  require Logger

  @channel "andromote"

  def subscribe(topic), do: Phoenix.PubSub.subscribe(Castmill.PubSub, topic)
  def unsubscribe(topic), do: Phoenix.PubSub.unsubscribe(Castmill.PubSub, topic)

  @doc "Broadcasts `{:andromote, event, payload}` on `topic` to every node."
  def broadcast(topic, event, payload) when is_binary(topic) and is_binary(event) do
    payload = payload |> Jason.encode!() |> Jason.decode!()
    local(%{"k" => "msg", "topic" => topic, "event" => event, "payload" => payload})
    notify(%{"k" => "msg", "topic" => topic, "event" => event, "payload" => payload})
  end

  @doc "Pushes the device's current Andromote status to dashboards on every node."
  def broadcast_status(device_id) do
    local(%{"k" => "status", "device_id" => device_id})
    notify(%{"k" => "status", "device_id" => device_id})
  end

  @doc "Unique id of this node's boot, used to skip our own notifications."
  def origin do
    case :persistent_term.get({__MODULE__, :origin}, nil) do
      nil ->
        id = Ecto.UUID.generate()
        :persistent_term.put({__MODULE__, :origin}, id)
        id

      id ->
        id
    end
  end

  defp local(%{"k" => "msg", "topic" => topic, "event" => event, "payload" => payload}) do
    Phoenix.PubSub.broadcast(Castmill.PubSub, topic, {:andromote, event, payload})
  end

  defp local(%{"k" => "status", "device_id" => device_id}) when is_binary(device_id) do
    Phoenix.PubSub.broadcast(
      Castmill.PubSub,
      "device_updates:#{device_id}",
      %{andromote: Castmill.Andromote.status(device_id)}
    )
  end

  defp local(_), do: :ok

  defp notify(message) do
    if Application.get_env(:castmill, :andromote_pg_notify, true) do
      json = message |> Map.put("o", origin()) |> Jason.encode!()

      try do
        Castmill.Repo.query("SELECT pg_notify($1, $2)", [@channel, json])
      rescue
        error -> Logger.warning("Andromote NOTIFY failed: #{Exception.message(error)}")
      end
    end

    :ok
  end

  # ---------------------------------------------------------------------------
  # Listener
  # ---------------------------------------------------------------------------

  def start_link(opts \\ []), do: GenServer.start_link(__MODULE__, opts, name: __MODULE__)

  @impl true
  def init(_opts) do
    {:ok, pid} = Postgrex.Notifications.start_link(Castmill.Repo.config())
    {:ok, ref} = Postgrex.Notifications.listen(pid, @channel)
    {:ok, %{pid: pid, ref: ref}}
  end

  @impl true
  def handle_info({:notification, _pid, _ref, @channel, json}, state) do
    handle_notification(json)
    {:noreply, state}
  end

  def handle_info(_msg, state), do: {:noreply, state}

  @doc false
  def handle_notification(json) do
    origin = origin()

    case Jason.decode(json) do
      {:ok, %{"o" => ^origin}} -> :ok
      {:ok, %{} = message} -> local(message)
      _ -> :ok
    end
  end
end

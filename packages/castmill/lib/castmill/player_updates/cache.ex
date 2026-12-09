defmodule Castmill.PlayerUpdates.Cache do
  @moduledoc """
  Keeps the player update index (`Castmill.PlayerUpdates.index/0`) for up to
  `max_age` (default one minute), so the update host is listed when someone
  looks at updates, at most once a minute, and new uploads show up soon.
  Started only when an update host is configured.
  """
  use GenServer
  require Logger

  @default_max_age :timer.minutes(1)
  # Listing a small bucket takes well under a second. A slow listing goes on
  # and is cached when done; callers that can't wait get no updates.
  @timeout :timer.seconds(10)

  def start_link(opts \\ []), do: GenServer.start_link(__MODULE__, opts, name: __MODULE__)

  @doc "The cache child spec, or nothing without an update host."
  def children do
    if Castmill.PlayerUpdates.configured?(), do: [__MODULE__], else: []
  end

  def index(timeout \\ @timeout) do
    GenServer.call(__MODULE__, :index, timeout)
  catch
    :exit, reason ->
      Logger.warning("Player updates are not available: #{inspect(reason)}")
      %{}
  end

  @impl true
  def init(opts) do
    {:ok, %{index: nil, loaded_at: nil, max_age: Keyword.get(opts, :max_age, @default_max_age)}}
  end

  @impl true
  def handle_call(:index, _from, state) do
    now = System.monotonic_time(:millisecond)

    state =
      if state.index && now - state.loaded_at < state.max_age,
        do: state,
        else: %{state | index: Castmill.PlayerUpdates.load_index(), loaded_at: now}

    {:reply, state.index, state}
  end
end

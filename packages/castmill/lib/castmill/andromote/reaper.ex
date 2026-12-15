defmodule Castmill.Andromote.Reaper do
  @moduledoc "Periodically ends Andromote sessions that timed out (see `Castmill.Andromote.reap/1`)."
  use GenServer

  require Logger

  @interval_ms 30_000

  def start_link(opts \\ []), do: GenServer.start_link(__MODULE__, opts, name: __MODULE__)

  @impl true
  def init(opts) do
    interval = Keyword.get(opts, :interval_ms, @interval_ms)
    Process.send_after(self(), :sweep, interval)
    {:ok, %{interval: interval}}
  end

  @impl true
  def handle_info(:sweep, state) do
    try do
      Castmill.Andromote.reap()
    rescue
      error -> Logger.warning("Andromote reaper failed: #{Exception.message(error)}")
    end

    Process.send_after(self(), :sweep, state.interval)
    {:noreply, state}
  end
end

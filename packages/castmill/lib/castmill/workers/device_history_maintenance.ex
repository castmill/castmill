defmodule Castmill.Workers.DeviceHistoryMaintenance do
  @moduledoc "Compacts device telemetry after 48 hours and expires history after 30 days."
  use GenServer
  alias Castmill.Devices.{HistorySchedule, HistoryStore}
  alias Castmill.Workers.BullMQHelper
  require Logger

  @job "device_history_maintenance"
  @interval :timer.minutes(15)

  def start_link(opts), do: GenServer.start_link(__MODULE__, opts)

  @impl true
  def init(_opts), do: {:ok, &check_schedule/0, 0}

  @impl true
  def handle_info(:timeout, check) do
    delay =
      case run_check(check) do
        {:ok, _} ->
          @interval

        {:error, reason} ->
          Logger.error(
            "[DeviceHistoryMaintenance] Schedule check failed: #{inspect(reason)}; retrying in one minute"
          )

          :timer.minutes(1)
      end

    {:noreply, check, delay}
  end

  defp run_check(check) do
    check.()
  catch
    kind, reason -> {:error, {kind, reason}}
  end

  # Do not upsert a healthy scheduler on each check: it can shift the next run.
  defp check_schedule do
    overdue = System.system_time(:millisecond) - 2 * @interval

    case BullMQ.JobScheduler.get(:castmill_bullmq, "maintenance", @job) do
      {:ok, nil} ->
        ensure_scheduled()

      {:ok, %{next: next}} when is_integer(next) and next < overdue ->
        Logger.warning("[DeviceHistoryMaintenance] Schedule over 30 minutes late; re-registering")
        ensure_scheduled()

      result ->
        result
    end
  end

  def ensure_scheduled do
    BullMQHelper.upsert_scheduler("maintenance", @job, %{every: @interval}, @job, %{},
      attempts: 3
    )
  end

  def process(%BullMQ.Job{}) do
    result = HistoryStore.maintain()
    :ok = HistorySchedule.prune()
    Logger.info("[DeviceHistoryMaintenance] #{inspect(result)}")
    :ok
  end
end

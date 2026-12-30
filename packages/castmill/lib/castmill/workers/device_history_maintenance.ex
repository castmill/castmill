defmodule Castmill.Workers.DeviceHistoryMaintenance do
  @moduledoc "Compacts device telemetry after 48 hours and expires history after 30 days."
  alias Castmill.Devices.{HistorySchedule, HistoryStore}
  alias Castmill.Workers.BullMQHelper
  require Logger

  @job "device_history_maintenance"

  def ensure_scheduled do
    BullMQHelper.upsert_scheduler("maintenance", @job, %{every: 900_000}, @job, %{}, attempts: 3)
  end

  def process(%BullMQ.Job{}) do
    result = HistoryStore.maintain()
    :ok = HistorySchedule.prune()
    Logger.info("[DeviceHistoryMaintenance] #{inspect(result)}")
    :ok
  end
end

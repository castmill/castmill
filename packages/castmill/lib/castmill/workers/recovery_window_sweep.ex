defmodule Castmill.Workers.RecoveryWindowSweep do
  @moduledoc """
  BullMQ job, every 5 minutes, that closes the device recovery windows that
  ended or are longer than the 24-hour cap, recording each in the device's
  events (`Castmill.Devices.expire_recovery_windows/1`), and deletes the
  registration claims past their handoff
  (`Castmill.Devices.purge_registration_claims/1`). Access doesn't depend on
  it: both are checked against the current time when used.
  """

  require Logger

  alias Castmill.Workers.BullMQHelper

  @queue "maintenance"
  @job "recovery_window_sweep"
  @every_ms 5 * 60 * 1000

  def process(%BullMQ.Job{}) do
    count = Castmill.Devices.expire_recovery_windows()
    if count > 0, do: Logger.info("[RecoveryWindowSweep] closed #{count} recovery windows")
    Castmill.Devices.purge_registration_claims()
    :ok
  end

  @doc "Creates (or keeps) the schedule. Called at startup on worker nodes."
  def ensure_scheduled do
    BullMQHelper.upsert_scheduler(@queue, @job, %{every: @every_ms}, @job, %{}, attempts: 1)
  end
end

defmodule Castmill.Workers.SupportAccessExpiry do
  @moduledoc """
  BullMQ job, every minute, that ends support grants whose time is up and
  deletes expired temporary memberships (`Castmill.SupportAccess.sweep/0`).

  Access already stops at `expires_at` without it (every membership read is
  scoped to active memberships); this job deletes the rows and team
  memberships, notifies and tells open dashboards. It is idempotent and
  safe on several worker nodes (`FOR UPDATE SKIP LOCKED`).
  """

  require Logger

  alias Castmill.Workers.BullMQHelper

  @queue "maintenance"
  @job "support_access_expiry"
  @every_ms 60_000

  def process(%BullMQ.Job{}) do
    result = Castmill.SupportAccess.sweep()

    if result.grants > 0 or result.memberships > 0,
      do: Logger.info("[SupportAccessExpiry] #{inspect(result)}")

    :ok
  end

  @doc "Creates (or keeps) the schedule. Called at startup on worker nodes."
  def ensure_scheduled do
    BullMQHelper.upsert_scheduler(@queue, @job, %{every: @every_ms}, @job, %{}, attempts: 1)
  end
end

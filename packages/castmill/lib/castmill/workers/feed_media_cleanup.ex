defmodule Castmill.Workers.FeedMediaCleanup do
  @moduledoc """
  Daily BullMQ job that removes feed media no longer referenced (or left by
  deleted feeds) and re-queues lost downloads (see `Castmill.Feeds.Media.cleanup/0`),
  retries storage cleanups, releases orphaned widget assets and recovers stuck
  media transcodes (`Castmill.Workers.JobRecovery`).
  """

  require Logger

  alias Castmill.Feeds.Media
  alias Castmill.Workers.BullMQHelper

  @queue "maintenance"
  @job "feed_media_cleanup"
  @every_ms 24 * 60 * 60 * 1000

  def process(%BullMQ.Job{}) do
    result = Media.cleanup()
    Logger.info("[FeedMediaCleanup] #{inspect(result)}")

    # Retry stored objects left by deletions (e.g. of organizations)
    storage = Castmill.StorageCleanups.run()
    Logger.info("[FeedMediaCleanup] storage cleanups: #{inspect(storage)}")

    # Release widget assets kept only by references that are gone now
    Castmill.Widgets.Packages.release_deferred_assets()
    Castmill.Widgets.Packages.release_orphaned_local_assets()

    # Fail uploads whose reservation lapsed and re-queue lost transcodes, also
    # on nodes that have not restarted since
    Castmill.Workers.JobRecovery.recover_all()
    :ok
  end

  @doc "Creates (or keeps) the daily schedule. Called at startup on worker nodes."
  def ensure_scheduled do
    BullMQHelper.upsert_scheduler(@queue, @job, %{every: @every_ms}, @job, %{}, attempts: 1)
  end
end

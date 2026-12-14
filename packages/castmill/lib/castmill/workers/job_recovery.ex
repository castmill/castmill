defmodule Castmill.Workers.JobRecovery do
  @moduledoc """
  Recovers lost background jobs after BullMQ backend incidents or restarts.

  Uses deterministic job IDs (e.g., "video_transcode:42") so that BullMQ's
  built-in deduplication makes re-enqueue calls idempotent — if the job
  already exists in BullMQ storage, the add is silently ignored.

  ## How It Works

  1. Queries PostgreSQL for rows stuck in processing states
     (`:uploading` or `:transcoding` media, for example).
  2. Re-enqueues a BullMQ job for each, using a deterministic job ID
     derived from the DB primary key.
  3. BullMQ's Lua script checks `EXISTS jobIdKey` — if the job is
     already present, it returns the existing job (no duplicate created).

  ## When to Run

  - **On startup** — call `recover_all/0` after BullMQ workers are running.
  - **Daily** — the maintenance job (`Castmill.Workers.FeedMediaCleanup`)
    runs it, so media whose reservation lapsed is failed (and its staged
    input deleted) without waiting for a restart.
  - **After BullMQ backend incident** — run manually via `iex`.

  ## Supported Recovery Targets

  | DB State          | Job Re-enqueued          | Deterministic ID              |
  |-------------------|--------------------------|-------------------------------|
  | Media :uploading  | image_transcode or       | `image_transcode:<media_id>`  |
  | Media :transcoding| video_transcode          | `video_transcode:<media_id>`  |

  Media that reached `:ready` or `:failed` is not re-enqueued.
  """

  require Logger

  import Ecto.Query

  alias Castmill.Repo
  alias Castmill.Resources.Media
  alias Castmill.Workers.BullMQHelper

  @doc """
  Recovers all known job types. Returns a summary map.

  ## Examples

      iex> Castmill.Workers.JobRecovery.recover_all()
      %{media: %{found: 3, enqueued: 3, errors: 0}}
  """
  def recover_all do
    media_result = recover_stuck_media()

    summary = %{media: media_result}
    Logger.info("[JobRecovery] Recovery complete: #{inspect(summary)}")
    summary
  end

  @doc """
  Finds media stuck in `:uploading` or `:transcoding` and re-enqueues
  transcoding jobs with deterministic IDs.

  Only media with an associated uploaded file on disk/S3 can be recovered.
  Media in `:uploading` that never had a file written will be marked `:failed`.

  Only media whose upload still reserves storage
  (`Castmill.Quotas.reserving_uploads/1`) is recovered; the rest (its
  transcoder made no progress for `Castmill.Quotas.upload_reservation_ttl_hours/0`)
  is marked `:failed` directly.
  """
  def recover_stuck_media do
    # Fetch media stuck in processing states
    stuck_media =
      from(m in Castmill.Quotas.reserving_uploads(Media),
        where: m.status in [:uploading, :transcoding],
        select: m
      )
      |> Repo.all()

    # Also mark media whose reservation expired as failed (beyond recovery)
    expired_count = mark_expired_media()

    if expired_count > 0 do
      Logger.warning("[JobRecovery] Marked #{expired_count} expired media as :failed")
    end

    results =
      Enum.map(stuck_media, fn media ->
        case enqueue_media_job(media) do
          {:ok, _job} ->
            Logger.info(
              "[JobRecovery] Re-enqueued #{job_type(media.mimetype)} for media #{media.id}"
            )

            :ok

          {:error, reason} ->
            Logger.error(
              "[JobRecovery] Failed to re-enqueue media #{media.id}: #{inspect(reason)}"
            )

            :error
        end
      end)

    enqueued = Enum.count(results, &(&1 == :ok))
    errors = Enum.count(results, &(&1 == :error))

    %{found: length(stuck_media), enqueued: enqueued, errors: errors, expired: expired_count}
  end

  # ---------------------------------------------------------------------------
  # Private
  # ---------------------------------------------------------------------------

  defp enqueue_media_job(media) do
    media_map = %{
      "id" => media.id,
      "organization_id" => media.organization_id,
      "name" => media.name,
      "mimetype" => media.mimetype,
      "status" => media.status
    }

    cond do
      # Created without a recorded input (for example before it was recorded).
      is_nil(media.upload_uri) ->
        {:error, :no_upload}

      image?(media.mimetype) ->
        # The transcoder reads the input staged by the upload (`upload_uri`).
        BullMQHelper.add_job(
          "image_transcoder",
          "image_transcode",
          %{
            "media" => media_map,
            "filepath" => upload_path(media),
            "mime_type" => media.mimetype
          },
          job_id: "image_transcode:#{media.id}"
        )

      video?(media.mimetype) ->
        BullMQHelper.add_job(
          "video_transcoder",
          "video_transcode",
          %{
            "media" => media_map,
            "filepath" => upload_path(media)
          },
          job_id: "video_transcode:#{media.id}"
        )

      true ->
        Logger.warning("[JobRecovery] Unknown mimetype for media #{media.id}: #{media.mimetype}")
        {:error, :unsupported_mimetype}
    end
  end

  # The staged input recorded by the upload (`file://` or `s3://`), which the
  # transcoders resolve as they did for the original job.
  defp upload_path(media), do: media.upload_uri

  defp image?(mimetype) when is_binary(mimetype), do: String.starts_with?(mimetype, "image/")
  defp image?(_), do: false

  defp video?(mimetype) when is_binary(mimetype) do
    String.starts_with?(mimetype, "video/") or mimetype == "application/vnd.ms-asf"
  end

  defp video?(_), do: false

  defp job_type(mimetype) do
    cond do
      image?(mimetype) -> "image_transcode"
      video?(mimetype) -> "video_transcode"
      true -> "unknown"
    end
  end

  @expired_message "Marked as failed by job recovery (stuck too long)"

  # A failed media is never transcoded again, so its staged input is deleted.
  # The deletion is recorded in the transaction that fails the media, so a
  # crash or an organization deletion right after can't leave the input behind.
  # The failures are broadcast once committed: the lost transcoders can't.
  defp mark_expired_media do
    {:ok, {ids, cleanups}} =
      Repo.transaction(fn ->
        {_count, expired} =
          Castmill.Quotas.expired_uploads(Media)
          |> select([m], {m.id, m.upload_uri})
          |> Repo.update_all(set: [status: :failed, status_message: @expired_message])

        {ids, upload_uris} = Enum.unzip(expired)
        {ids, Castmill.Resources.record_staged_uploads(upload_uris)}
      end)

    Enum.each(ids, &Castmill.Resources.broadcast_media_failed(&1, @expired_message))
    Castmill.StorageCleanups.run_soon(cleanups)
    length(ids)
  end
end

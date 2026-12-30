defmodule Castmill.Workers.VideoTranscoder do
  require Logger

  alias Castmill.Repo
  alias Castmill.Resources
  alias Castmill.Resources.Media
  alias Castmill.Workers.Helpers
  alias Castmill.Workers.BullMQHelper
  alias Castmill.Notifications.Events

  @file_sizes_and_contexts [
    {640, "preview"},
    {1920, "poster"}
  ]

  @queue "video_transcoder"

  @doc """
  Processes the video transcoding job.
  This is called by BullMQ worker.
  """
  def process(%BullMQ.Job{data: args} = job) do
    media = args["media"]
    organization_id = media["organization_id"]
    media_id = media["id"]

    # Start by setting media status to :transcoding with progress 0%
    case Helpers.start_transcode(media_id, args["filepath"]) do
      :ok -> transcode(job, args, media_id, organization_id)
      :skip -> {:ok, %{"skipped" => media_id}}
    end
  end

  defdelegate on_failed(job, reason), to: Helpers, as: :on_transcode_failed

  defp transcode(job, args, media_id, organization_id) do
    # Input file path or URL
    input_uri = args["filepath"]

    case get_input_file(input_uri) do
      {:ok, input_file} ->
        result =
          try do
            do_process(input_file, media_id, organization_id, args["actor_id"])
          rescue
            e ->
              stacktrace = __STACKTRACE__
              formatted_error = Exception.format(:error, e, stacktrace)

              Logger.error("Video transcoding failed: #{formatted_error}")

              {:error, exception_to_status_message(e)}
          after
            cleanup_downloaded_input_file(input_file, input_uri)
          end

        handle_process_result(job, media_id, organization_id, result)

      {:error, reason} ->
        handle_process_result(job, media_id, organization_id, {:error, reason})
    end
  end

  defp do_process(input_file, media_id, organization_id, actor_id) do
    with {:ok, total_duration} <- get_video_duration(input_file),
         :ok <- store_video_duration(media_id, total_duration),
         {:ok, transcoded_files_metadata, total_size} <-
           transcode_assets(input_file, media_id, organization_id, total_duration),
         {:ok, media_file_records} <-
           Resources.complete_media_transcode(
             media_id,
             organization_id,
             transcoded_files_metadata
           ) do
      notify_media_ready(media_id, media_file_records, total_size, actor_id)
      {:ok, media_file_records, total_size}
    end
  end

  # Playlists store video items with this duration (ms), so players can
  # schedule them before the video metadata has loaded.
  defp store_video_duration(media_id, duration_seconds) do
    duration_ms = round(duration_seconds * 1000)

    with %Media{} = media <- Repo.get(Media, media_id),
         {:ok, _media} <-
           media
           |> Ecto.Changeset.change(meta: Map.put(media.meta || %{}, "duration", duration_ms))
           |> Repo.update() do
      :ok
    else
      nil -> {:error, "Media not found"}
      {:error, _changeset} -> {:error, "Could not store video duration"}
    end
  end

  defp transcode_assets(input_file, media_id, organization_id, total_duration) do
    output_image_filename = "thumbnail.jpg"
    output_image_path = Path.join("/tmp", "#{media_id}_#{output_image_filename}")

    thumbnail_result =
      try do
        with :ok <- extract_thumbnail(input_file, output_image_path),
             {thumbnail_uri, thumbnail_size} <-
               upload_file(output_image_path, organization_id, media_id, output_image_filename) do
          {:ok, thumbnail_uri, thumbnail_size}
        else
          {:error, reason} -> {:error, "Thumbnail extraction failed: #{inspect(reason)}"}
        end
      after
        cleanup_temp_file(output_image_path)
      end

    with {:ok, thumbnail_uri, thumbnail_size} <- thumbnail_result do
      transcoded_files_metadata = %{"thumbnail" => {thumbnail_uri, thumbnail_size, "image/jpeg"}}

      transcode_and_upload_videos(
        input_file,
        media_id,
        organization_id,
        total_duration,
        transcoded_files_metadata,
        thumbnail_size
      )
    end
  end

  # All sizes are encoded by a single ffmpeg command, so the input is only
  # decoded once.
  defp transcode_and_upload_videos(
         input_file,
         media_id,
         organization_id,
         total_duration,
         files_metadata,
         total_size
       ) do
    outputs =
      for {width, context} <- @file_sizes_and_contexts do
        filename = "#{context}.mp4"
        {context, filename, Path.join("/tmp", "#{media_id}_#{filename}"), width}
      end

    args = ffmpeg_args(input_file, for({_, _, path, width} <- outputs, do: {path, width}))

    try do
      case run_ffmpeg_with_progress(args, media_id, total_duration) do
        :ok ->
          notify_media_progress(media_id, 100.0)

          {files_metadata, total_size} =
            Enum.reduce(outputs, {files_metadata, total_size}, fn
              {context, filename, path, _width}, {files, acc_size} ->
                {uri, size} = upload_file(path, organization_id, media_id, filename)
                {Map.put(files, context, {uri, size, "video/mp4"}), acc_size + size}
            end)

          {:ok, files_metadata, total_size}

        {:error, reason} ->
          {:error, "Transcoding failed: #{inspect(reason)}"}
      end
    after
      for {_context, _filename, path, _width} <- outputs, do: cleanup_temp_file(path)
    end
  end

  defp get_input_file(input_uri) do
    {:ok, Helpers.get_file_from_uri(input_uri)}
  rescue
    e ->
      Logger.error("Failed to prepare input file for transcoding: #{Exception.message(e)}")
      {:error, exception_to_status_message(e)}
  end

  # A downloaded copy of a remote input is scratch for this attempt only. An
  # input staged locally by the upload is kept for retries (and job recovery);
  # it is deleted once its media is ready or failed
  # (`Castmill.Resources.release_staged_uploads/1`).
  defp cleanup_downloaded_input_file(input_file, input_uri) do
    if input_file not in [input_uri, staged_path(input_uri)] && File.exists?(input_file) do
      File.rm(input_file)
    end
  end

  defp staged_path("file://" <> path), do: path
  defp staged_path(_uri), do: nil

  defp cleanup_temp_file(path) do
    if File.exists?(path) do
      File.rm(path)
    end
  end

  # On success, return a structured result carrying the full notification
  # payload. BullMQ stores this as the job's return value so a QueueEvents
  # completion listener (on a separate web node) can broadcast the update
  # without a secondary database lookup.
  defp handle_process_result(
         _job,
         media_id,
         _organization_id,
         {:ok, media_file_records, total_size}
       ) do
    {:ok,
     %{
       "media_id" => media_id,
       "status" => "ready",
       "status_message" => "100",
       "files" => media_file_records,
       "size" => total_size
     }}
  end

  defp handle_process_result(job, media_id, organization_id, {:error, reason}) do
    Helpers.fail_transcode(job, media_id, organization_id, normalize_error_message(reason))
    {:error, reason}
  end

  defp normalize_error_message(reason) when is_binary(reason), do: reason
  defp normalize_error_message(reason) when is_atom(reason), do: inspect(reason)
  defp normalize_error_message({:error, reason}), do: normalize_error_message(reason)
  defp normalize_error_message(reason) when is_exception(reason), do: Exception.message(reason)
  defp normalize_error_message(reason), do: inspect(reason)

  defp exception_to_status_message(%RuntimeError{message: message}) when is_binary(message),
    do: message

  defp exception_to_status_message(exception) do
    case Exception.message(exception) do
      "" -> inspect(exception)
      message -> message
    end
  end

  @doc false
  # `outputs` is a list of `{output_path, max_dimension}`.
  def ffmpeg_args(input_file, outputs) do
    ["-y", "-i", input_file] ++
      Enum.flat_map(outputs, fn {path, max_dimension} -> output_args(path, max_dimension) end)
  end

  defp output_args(output_path, max_dimension) do
    scale_factor =
      "min(1\\,min(min(#{max_dimension}/iw\\,#{max_dimension}/ih)\\,sqrt(2097152/(iw*ih))))"

    [
      "-c:v",
      "libx264",
      "-profile:v",
      "main",
      "-level:v",
      "4.0",
      "-pix_fmt",
      "yuv420p",
      "-preset",
      "fast",
      "-c:a",
      "aac",
      "-b:a",
      "128k",
      "-vf",
      "scale=trunc(iw*#{scale_factor}/16)*16:trunc(ih*#{scale_factor}/16)*16",
      "-movflags",
      "+faststart",
      output_path
    ]
  end

  @doc false
  # This function is made public for testing purposes only.
  # It extracts a thumbnail from a video file, trying multiple timestamps.
  def extract_thumbnail(input_file, output_path, system_cmd \\ nil) do
    system_cmd = system_cmd || system_cmd_module()

    # Try to extract at 5 seconds first, then at 1 second, then at 0 for very short videos
    timestamps = ["5", "1", "0"]

    Enum.reduce_while(timestamps, {:error, :ffmpeg_failed}, fn timestamp, _acc ->
      ffmpeg_args = [
        "-i",
        input_file,
        "-ss",
        timestamp,
        "-vframes",
        "1",
        "-q:v",
        "2",
        "-y",
        output_path
      ]

      case system_cmd.cmd("ffmpeg", ffmpeg_args, stderr_to_stdout: true) do
        {_output, 0} ->
          if File.exists?(output_path) do
            {:halt, :ok}
          else
            {:cont, {:error, :ffmpeg_failed}}
          end

        {output, _exit_code} ->
          Logger.warning("FFmpeg thumbnail extraction at #{timestamp}s failed: #{output}")
          {:cont, {:error, :ffmpeg_failed}}
      end
    end)
  end

  defp run_ffmpeg_with_progress(args, media_id, total_duration) do
    # Append progress output to the FFmpeg arguments
    ffmpeg_args = args ++ ["-progress", "pipe:1", "-nostats"]

    port =
      Port.open(
        {:spawn_executable, ffmpeg_path()},
        [
          :binary,
          {:args, ffmpeg_args},
          :exit_status,
          :stderr_to_stdout
        ]
      )

    listen_for_progress(port, media_id, total_duration)
  end

  # Timeout for receiving FFmpeg progress data. If no data is received within this
  # period, FFmpeg is assumed to have been killed (e.g., OOM on constrained containers).
  @ffmpeg_receive_timeout_ms 120_000

  defp listen_for_progress(port, media_id, total_duration) do
    receive do
      {^port, {:data, data}} ->
        data
        |> parse_progress_output()
        |> maybe_broadcast_progress(media_id, total_duration)

        listen_for_progress(port, media_id, total_duration)

      {^port, {:exit_status, exit_status}} ->
        Logger.info("FFmpeg exited with status: #{exit_status}")

        if exit_status == 0 do
          :ok
        else
          {:error, :ffmpeg_failed}
        end
    after
      @ffmpeg_receive_timeout_ms ->
        # FFmpeg stopped sending data — likely OOM-killed or hung.
        # Try to kill the port to clean up, then fail the job.
        Logger.error(
          "FFmpeg timed out after #{@ffmpeg_receive_timeout_ms}ms with no output for media #{media_id}. " <>
            "The process may have been OOM-killed."
        )

        try do
          Port.close(port)
        catch
          _, _ -> :ok
        end

        {:error, :ffmpeg_timeout}
    end
  end

  defp parse_progress_output(data) do
    data
    |> String.split("\n")
    |> Enum.reduce(%{}, fn line, acc ->
      case String.split(line, "=") do
        [key, value] -> Map.put(acc, key, value)
        _ -> acc
      end
    end)
  end

  defp maybe_broadcast_progress(progress_map, media_id, total_duration) do
    if Map.has_key?(progress_map, "out_time_ms") do
      out_time_str = progress_map["out_time_ms"]

      case Integer.parse(out_time_str) do
        {out_time_ms, _} ->
          # Convert to seconds
          current_time = out_time_ms / 1_000_000

          progress = calculate_progress(current_time, total_duration)

          # TODO: only broadcast if progress has changed

          # Update media status and broadcast progress
          Helpers.report_progress(media_id, progress)

        :error ->
          # Ignore invalid values like "N/A" and do nothing
          :ok
      end
    end
  end

  defp calculate_progress(current_time, total_duration) do
    progress = min(current_time / total_duration * 100, 100.0)
    Float.round(progress, 0)
  end

  defp upload_file(local_path, organization_id, media_id, filename) do
    dst_path = "#{organization_id}/#{media_id}/#{filename}"

    # Verify source file exists before attempting upload
    unless File.exists?(local_path) do
      raise "Source file does not exist for upload: #{local_path} (#{filename})"
    end

    Helpers.store_output(media_id, organization_id, filename, fn ->
      case Application.get_env(:castmill, :file_storage) do
        :local ->
          dest_dir =
            Path.join([Helpers.static_dir(), "medias", "#{organization_id}", "#{media_id}"])

          File.mkdir_p!(dest_dir)
          dst_file = Path.join(dest_dir, filename)
          File.cp!(local_path, dst_file)
          %{size: size} = File.stat!(dst_file)
          size

        :s3 ->
          {_uri, size} = Helpers.upload_to_s3(local_path, dst_path)
          size
      end
    end)
  end

  defp ffmpeg_path do
    System.find_executable("ffmpeg") || "/usr/bin/ffmpeg"
  end

  defp system_cmd_module do
    Application.get_env(:castmill, :system_cmd, Castmill.Workers.SystemCmd)
  end

  defp get_video_duration(input_file) do
    system_cmd = system_cmd_module()

    ffprobe_args = [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      input_file
    ]

    case system_cmd.cmd("ffprobe", ffprobe_args, stderr_to_stdout: true) do
      {duration_str, 0} ->
        case Float.parse(String.trim(duration_str)) do
          {duration, _rest} ->
            {:ok, duration}

          :error ->
            Logger.error("FFprobe returned an invalid duration: #{inspect(duration_str)}")
            {:error, "Could not determine video duration"}
        end

      {error_output, _exit_code} ->
        Logger.error("FFprobe error: #{error_output}")
        {:error, "Could not determine video duration"}
    end
  end

  # Progress while transcoding: the media stays `:transcoding` (still counting
  # its upload reservation) until `Resources.complete_media_transcode/3`
  # stores its files and sets it `:ready`. Public for tests only.
  @doc false
  def notify_media_progress(media_id, progress), do: Helpers.report_progress(media_id, progress)

  # Tells the organization (naming the uploader if known) and connected
  # dashboards that the media is ready.
  defp notify_media_ready(media_id, media_file_records, total_size, actor_id) do
    media = Resources.get_media(media_id)

    Logger.info(
      "Sending media upload notification for media: #{media.id}, org: #{media.organization_id}, name: #{media.name}"
    )

    result =
      Events.notify_media_uploaded(
        media.id,
        media.name,
        media.mimetype,
        nil,
        media.organization_id,
        # no role filter - all users in org will see it
        [],
        actor_id: actor_id
      )

    Logger.info("Notification result: #{inspect(result)}")

    Phoenix.PubSub.broadcast(Castmill.PubSub, "resource:media:#{media_id}", %{
      status_message: "100.0",
      status: :ready,
      files: media_file_records,
      size: total_size
    })
  end

  @doc """
  Schedules a video transcoding job. `actor_id` is the uploader, named
  in the "media uploaded" notification.
  """
  def schedule(media, filepath, mime_type \\ nil, actor_id \\ nil) do
    # Convert Ecto struct to plain map with string keys for BullMQ serialization
    media_map = media_to_map(media)

    args = %{
      "media" => media_map,
      "filepath" => filepath,
      "actor_id" => actor_id
    }

    # Add mime_type if provided (for compatibility)
    args = if mime_type, do: Map.put(args, "mime_type", mime_type), else: args

    BullMQHelper.add_job(
      @queue,
      "video_transcode",
      args,
      job_id: "video_transcode:#{media_map["id"]}"
    )
  end

  defp media_to_map(%Castmill.Resources.Media{} = media) do
    %{
      "id" => media.id,
      "organization_id" => media.organization_id,
      "name" => media.name,
      "mimetype" => media.mimetype,
      "status" => media.status
    }
  end

  defp media_to_map(media) when is_map(media), do: media
end

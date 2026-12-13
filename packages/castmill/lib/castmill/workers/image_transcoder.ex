defmodule Castmill.Workers.ImageTranscoder do
  require Logger

  alias Castmill.Workers.Helpers
  alias Castmill.Workers.BullMQHelper
  alias Castmill.Notifications.Events

  @file_sizes_and_contexts [
    {128, "thumbnail"},
    {640, "preview"},
    {1920, "poster"}
  ]

  @queue "image_transcoder"

  @doc """
  Processes the image transcoding job.
  This is called by BullMQ worker.
  """
  def process(%BullMQ.Job{data: args} = job) do
    media = args["media"]
    organization_id = media["organization_id"]
    media_id = media["id"]

    # Start by setting media status to transcoding
    with :ok <- Helpers.start_transcode(media_id) do
      result =
        try do
          transcode(args, media_id, organization_id)
        rescue
          e ->
            Logger.error(
              "Image transcoding failed: #{Exception.format(:error, e, __STACKTRACE__)}"
            )

            {:error, Exception.message(e)}
        end

      with {:error, message} <- result do
        Helpers.fail_transcode(job, media_id, organization_id, message)
        result
      end
    else
      :skip -> {:ok, %{"skipped" => media_id}}
    end
  end

  defdelegate on_failed(job, reason), to: Helpers, as: :on_transcode_failed

  defp transcode(args, media_id, organization_id) do
    # Can be a local file or a remote file, depending on the protocol, for example file:// or https://
    filepath = args["filepath"]

    {extension, mimetype} =
      case args["mime_type"] do
        "image/png" -> {".png", "image/png"}
        _ -> {".jpg", "image/jpeg"}
      end

    # For every media we create several files (a thumbnail, a preview and a
    # poster) and upload each one to the file storage.
    {:ok, stream} = Helpers.get_stream_from_uri(filepath)

    {_final_progress, files} =
      Enum.reduce(@file_sizes_and_contexts, {0.0, %{}}, fn {size, context},
                                                           {acc_progress, acc_files} ->
        {uri, file_size} =
          Image.open!(stream)
          |> Image.thumbnail!(size)
          |> upload_image(organization_id, media_id, "#{context}#{extension}")

        new_progress = Float.floor(acc_progress + 100 / length(@file_sizes_and_contexts))

        # Update media progress (it stays :transcoding until its files are
        # stored) and broadcast it
        Castmill.Resources.update_media_transcode(media_id,
          status: :transcoding,
          status_message: "#{new_progress}"
        )

        Phoenix.PubSub.broadcast(Castmill.PubSub, "resource:media:#{media_id}", %{
          status_message: "#{new_progress}"
        })

        {new_progress, Map.put(acc_files, context, {uri, file_size, mimetype})}
      end)

    new_size = files |> Map.values() |> Enum.map(&elem(&1, 1)) |> Enum.sum()

    # Stores the files and sets the media :ready together, releasing its
    # storage reservation.
    case Castmill.Resources.complete_media_transcode(media_id, organization_id, files) do
      {:ok, files_map} ->
        # Send a message to the medias observer channel to notify the user about the media progress
        Phoenix.PubSub.broadcast(Castmill.PubSub, "resource:media:#{media_id}", %{
          status: :ready,
          status_message: "100",
          files: files_map,
          size: new_size
        })

        # After the commit, so recipients' unread counts include it.
        notify_uploaded(media_id, args["actor_id"])

        # Return a structured result carrying the notification payload so a
        # QueueEvents completion listener (on a separate web node) can
        # broadcast the update without a secondary database lookup.
        {:ok,
         %{
           "media_id" => media_id,
           "status" => "ready",
           "status_message" => "100",
           "files" => files_map,
           "size" => new_size
         }}

      {:error, reason} ->
        {:error, "Could not store the transcoded image: #{inspect(reason)}"}
    end
  end

  # Tells the organization that the image is ready, naming the uploader if
  # known. Only for images: the video transcoder notifies for videos.
  defp notify_uploaded(media_id, actor_id) do
    media = Castmill.Resources.get_media(media_id)

    if media && media.mimetype && String.starts_with?(media.mimetype, "image/") do
      Logger.info(
        "Sending media upload notification for image: #{media.id}, org: #{media.organization_id}, name: #{media.name}"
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
    end
  end

  @doc """
  Schedules an image transcoding job. `actor_id` is the uploader, named
  in the "media uploaded" notification.
  """
  def schedule(media, filepath, mime_type, actor_id \\ nil) do
    # Convert Ecto struct to plain map with string keys for BullMQ serialization
    media_map = media_to_map(media)

    BullMQHelper.add_job(
      @queue,
      "image_transcode",
      %{
        "media" => media_map,
        "filepath" => filepath,
        "mime_type" => mime_type,
        "actor_id" => actor_id
      },
      job_id: "image_transcode:#{media_map["id"]}"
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

  # Upload to local directory or S3 depending on the configuration
  defp upload_image(image, organization_id, media_id, filename) do
    dst_path = "#{organization_id}/#{media_id}"

    case Application.get_env(:castmill, :file_storage) do
      :local ->
        dest_dir = Path.join([Helpers.static_dir(), "medias", dst_path])
        File.mkdir_p!(dest_dir)

        dst_file = Path.join(dest_dir, filename)

        image
        |> Image.write!(dst_file)

        %{size: size} = File.stat!(dst_file)

        {"#{Helpers.get_endpoint_url()}/#{Path.join(["medias", dst_path, filename])}", size}

      :s3 ->
        bucket = System.get_env("AWS_S3_BUCKET")

        filepath = Path.join(dst_path, filename)

        {:ok, _response} =
          image
          |> Image.stream!(suffix: ".jpg", buffer_size: 5_242_880)
          |> ExAws.S3.upload(bucket, filepath)
          |> ExAws.request()

        # Get the size from the remote location
        {:ok, response} =
          ExAws.S3.head_object(bucket, filepath)
          |> ExAws.request()

        # headers is a list of tuples, we need to convert it to a map
        size =
          response
          |> Map.get(:headers)
          |> Enum.find(fn {key, _value} -> key == "Content-Length" end)
          |> case do
            nil -> {:error, "Content-Length header not found"}
            {"Content-Length", value} -> String.to_integer(value)
          end

        uri = Helpers.get_s3_uri(bucket, filepath)

        {uri, size}
    end
  end
end

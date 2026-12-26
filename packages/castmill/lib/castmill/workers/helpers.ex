defmodule Castmill.Workers.Helpers do
  require Logger

  @chunk_size 5_242_880

  @doc """
  Starts a transcoding job: sets its media `:transcoding` at 0% (and
  broadcasts it, see `Castmill.Resources.update_media_transcode/2`). Returns
  `:skip` when the media no longer reserves storage (it is `:ready` or
  `:failed`, or its reservation lapsed), as its job must not bring it back
  (see `Castmill.Resources.update_media_transcode/2`), after deleting the
  job's staged `input_uri`.
  """
  def start_transcode(media_id, input_uri \\ nil) do
    # Uploads queued before media recorded their staged input don't have it:
    # record the job's in the same update, so it is deleted once the media is
    # final, also by a completion or failure committed right after.
    case Castmill.Resources.update_media_transcode(media_id,
           status: :transcoding,
           status_message: "0",
           upload_uri: input_uri
         ) do
      :ok ->
        :ok

      {:error, :not_transcoding} ->
        Logger.warning("Skipping transcoding job for media #{media_id}: no longer transcoding")
        # Nothing will transcode the job's input any more. Its media already
        # released the input it recorded, but an upload queued before media
        # recorded it (or whose media was deleted) only has it in the job.
        Castmill.Resources.release_staged_uploads([input_uri])
        :skip
    end
  end

  @doc """
  Reports a transcoding job's `progress`: keeps its media `:transcoding` with
  the progress as status message (renewing its storage reservation), which
  broadcasts it on `"resource:media:<id>"`. Returns
  `{:error, :not_transcoding}` without broadcasting when the media no longer
  reserves storage, so a late report cannot announce a media that is already
  `:ready`, `:failed` or deleted as transcoding again
  (see `Castmill.Resources.update_media_transcode/2`).
  """
  def report_progress(media_id, progress) do
    Castmill.Resources.update_media_transcode(media_id,
      status: :transcoding,
      status_message: "#{progress}"
    )
  end

  @doc """
  Tracks output files a transcoding job of `media_id` stores
  (`Castmill.StorageCleanups`, kind `"file"`): kept while the media is
  transcoding, then deleted unless its completion stored a file record for
  them. So outputs of an attempt that fails for good, crashes, or whose media
  (or organization) is deleted meanwhile are not left behind. Transcoders
  store outputs with `store_output/4`, which tracks them around the write.
  """
  def track_outputs(media_id, organization_id, uris) do
    Castmill.StorageCleanups.record(
      for uri <- uris,
          do:
            {"file",
             %{"uri" => uri, "organization_id" => organization_id, "media_id" => media_id}}
    )

    :ok
  end

  @doc """
  Ends a failed transcoding attempt: unless BullMQ will retry it, fails its
  media (see `fail_media/4`).
  """
  def fail_transcode(%BullMQ.Job{data: args} = job, media_id, organization_id, message) do
    unless BullMQ.Job.should_retry?(job),
      do: fail_media(media_id, organization_id, message, args["filepath"])

    :ok
  end

  @doc """
  BullMQ `on_failed` handler of the transcoder queues: fails the job's media
  (see `fail_media/4`), also when BullMQ fails the job without its processor
  returning (a stalled job or an exit).
  """
  def on_transcode_failed(%BullMQ.Job{data: %{"media" => media} = args}, reason) do
    message =
      cond do
        is_binary(reason) -> reason
        is_exception(reason) -> Exception.message(reason)
        true -> inspect(reason)
      end

    fail_media(media["id"], media["organization_id"], message, args["filepath"])
  end

  def on_transcode_failed(_job, _reason), do: :ok

  # Marks a media whose transcoding failed for good `:failed` with `message`
  # (releasing its storage reservation and staged input, see
  # `Castmill.Resources.fail_media_transcode/4`) and broadcasts the failure.
  # The job's `input_uri` is released too: recorded for a media queued before
  # media recorded it, or released directly when the media is no longer
  # transcoding, as nothing will transcode it any more (`start_transcode/2`).
  defp fail_media(media_id, organization_id, message, input_uri) do
    case Castmill.Resources.fail_media_transcode(media_id, organization_id, message,
           upload_uri: input_uri
         ) do
      :ok -> :ok
      {:error, :not_transcoding} -> Castmill.Resources.release_staged_uploads([input_uri])
    end

    :ok
  end

  def get_file_from_uri(uri) do
    file =
      case URI.parse(uri) do
        %URI{scheme: "file"} ->
          String.trim_leading(uri, "file://")

        %URI{scheme: scheme} when scheme in ["http", "https"] ->
          temp_input_file = get_temp_file()
          download_file(uri, temp_input_file)
          temp_input_file

        %URI{scheme: "s3"} ->
          temp_input_file = get_temp_file()
          download_s3_file(uri, temp_input_file)
          temp_input_file

        %URI{scheme: nil} ->
          uri

        _ ->
          Logger.error("Unsupported input URI scheme: #{uri}")
          raise "Unsupported input URI scheme: #{uri}"
      end

    file
  end

  def get_stream_from_uri(uri) do
    case URI.parse(uri) do
      %URI{scheme: "file", path: path} = _uri ->
        {:ok, File.stream!(path, 8192)}

      # Assume that https and http are for S3 files
      %URI{path: path, scheme: scheme} = _uri when scheme in ["http", "https", "s3"] ->
        {:ok,
         ExAws.S3.download_file(System.get_env("AWS_S3_TMP_BUCKET"), path, :memory)
         |> ExAws.stream!()}

      _ ->
        {:error, :invalid_protocol}
    end
  end

  def static_dir do
    priv_dir = :code.priv_dir(:castmill) |> to_string()
    Path.join(priv_dir, "static")
  end

  defp download_file(url, destination) do
    # Use HTTPoison or another HTTP client to download the file
    {:ok, response} = HTTPoison.get(url, [], stream_to: self(), async: :once)

    File.open(destination, [:write, :binary], fn file ->
      receive_response(response.id, file)
    end)
  end

  defp download_s3_file(s3_uri, local_path) do
    # Parse the S3 URI
    %URI{host: bucket, path: key} = URI.parse(s3_uri)

    # Remove leading `/` from key if present
    key = String.trim_leading(key, "/")

    # Download and stream the file to the specified local path
    ExAws.S3.download_file(bucket, key, local_path)
    |> ExAws.request!()
  end

  defp get_temp_file() do
    temp_dir = System.tmp_dir!()
    file_name = UUID.uuid4() <> ".tmp"
    Path.join(temp_dir, file_name)
  end

  defp receive_response(request_id, file) do
    receive do
      %HTTPoison.AsyncStatus{id: ^request_id} ->
        :ok

      %HTTPoison.AsyncHeaders{id: ^request_id, headers: _headers} ->
        :ok

      %HTTPoison.AsyncChunk{id: ^request_id, chunk: chunk} ->
        IO.binwrite(file, chunk)
        HTTPoison.stream_next(request_id)
        receive_response(request_id, file)

      %HTTPoison.AsyncEnd{id: ^request_id} ->
        :ok
    end
  end

  @doc """
  The URI a transcoder's output `filename` of `media_id` is stored at, in the
  configured file storage.
  """
  def output_uri(organization_id, media_id, filename) do
    dst_path = Path.join(["#{organization_id}", "#{media_id}", filename])

    case Application.get_env(:castmill, :file_storage) do
      :local -> "#{get_endpoint_url()}/#{Path.join("medias", dst_path)}"
      :s3 -> get_s3_uri(System.get_env("AWS_S3_BUCKET"), dst_path)
    end
  end

  @doc """
  Stores a transcoder's output `filename` of `media_id`: `write` writes it and
  returns its size. Returns `{uri, size}`.

  The output is tracked (`track_outputs/3`) before the write, so one stored by
  a write that then fails (for example the request reading back its size) is
  deleted too, and again once the write ends, in case a cleanup ran meanwhile,
  found nothing to delete yet and dropped the first row.
  """
  def store_output(media_id, organization_id, filename, write) do
    uri = output_uri(organization_id, media_id, filename)
    track_outputs(media_id, organization_id, [uri])

    try do
      {uri, write.()}
    after
      track_outputs(media_id, organization_id, [uri])
    end
  end

  def upload_to_s3(local_path, dst_path) do
    bucket = System.get_env("AWS_S3_BUCKET")

    # Get file size
    %{size: size} = File.stat!(local_path)

    File.stream!(local_path, @chunk_size)
    |> ExAws.S3.upload(bucket, dst_path,
      part_size: @chunk_size,
      content_type: MIME.from_path(dst_path)
    )
    |> ExAws.request!()

    uri = get_s3_uri(bucket, dst_path)
    {uri, size}
  end

  @doc """
  Generates the S3 endpoint URI for a file, including the bucket in the path.
  """
  def get_s3_uri(bucket, dst_path) do
    # Generate URI dynamically based on the ExAws configuration
    s3_config = ExAws.Config.new(:s3)

    # Construct the URI
    scheme = s3_config[:scheme] || "https://"
    host = s3_config[:host] || "s3.amazonaws.com"
    port = s3_config[:port] || 443

    "#{scheme}#{host}:#{port}/#{bucket}/#{dst_path}"
  end

  @doc """
  Generates the public-facing URI for a media file.

  When `:media_public_base_url` is configured (e.g., `https://cdn.castmill.dev`),
  returns a CDN URL without the bucket in the path, since CDN custom domains
  serve directly from the bucket root.

  When not configured, falls back to `get_s3_uri/2` (works for local dev with MinIO).
  """
  def get_public_uri(bucket, dst_path) do
    case Application.get_env(:castmill, :media_public_base_url) do
      nil ->
        get_s3_uri(bucket, dst_path)

      base_url ->
        "#{String.trim_trailing(base_url, "/")}/#{dst_path}"
    end
  end

  @doc """
  Resolves a stored media URI using the current public base URL. Stored local
  and S3 URLs, including URLs created before the base was changed, retain their
  object paths. Unrelated file URLs are left unchanged.
  """
  def resolve_media_uri(uri, organization_id)
      when is_binary(uri) and is_binary(organization_id) do
    path = URI.parse(uri).path || ""

    case Application.get_env(:castmill, :file_storage) do
      :local ->
        case String.split(path, "/medias/#{organization_id}/", parts: 2) do
          [_, suffix] when suffix != "" ->
            "#{get_media_base_url()}/medias/#{organization_id}/#{suffix}"

          _ ->
            uri
        end

      :s3 ->
        bucket = System.get_env("AWS_S3_BUCKET")

        case String.split(path, "/#{organization_id}/", parts: 2) do
          [_, suffix] when is_binary(bucket) and suffix != "" ->
            get_public_uri(bucket, "#{organization_id}/#{suffix}")

          _ ->
            uri
        end

      _ ->
        uri
    end
  end

  @doc """
  Returns the public origin used for media served by the Castmill endpoint.

  `:media_public_base_url` allows players outside the server host or container
  network to receive reachable media URLs.
  """
  def get_media_base_url do
    case Application.get_env(:castmill, :media_public_base_url) do
      nil -> get_endpoint_url()
      base_url -> String.trim_trailing(base_url, "/")
    end
  end

  def get_endpoint_url do
    config = Application.get_env(:castmill, CastmillWeb.Endpoint)
    url_config = config[:url]

    host = url_config[:host]
    port = url_config[:port]
    scheme = url_config[:scheme]

    "#{scheme}://#{host}:#{port}"
  end
end

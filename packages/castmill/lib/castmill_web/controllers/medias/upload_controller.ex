defmodule CastmillWeb.UploadController do
  use CastmillWeb, :controller
  use CastmillWeb.AccessActorBehaviour

  alias ExAws.S3
  alias Castmill.Organizations
  alias Castmill.Plug.AuthorizeDash

  # 5 MB
  @chunk_size 5 * 1024 * 1024

  @impl CastmillWeb.AccessActorBehaviour
  def check_access(actor_id, :create, %{"organization_id" => organization_id}) do
    if Organizations.has_access(organization_id, actor_id, "medias", :create) do
      {:ok, true}
    else
      {:ok, false}
    end
  end

  def check_access(_actor_id, _action, _params) do
    {:ok, false}
  end

  plug(AuthorizeDash)

  def create(conn, %{
        "organization_id" => organization_id,
        "file" => %Plug.Upload{filename: filename, path: path}
      }) do
    case FileType.from_path(path) do
      {:ok, {_extension, mime_type}} ->
        # Only allows images (all formats) and videos (all formats). Matches using globs, for example "image/*" or "video/*"
        if matches?(mime_type, ["image/*", "video/*", "application/vnd.ms-asf"]) do
          process_file(conn, organization_id, filename, path, mime_type)
        else
          conn
          |> put_status(:bad_request)
          |> json(%{
            error: "Invalid file type",
            message: "Only images and videos are allowed"
          })
          |> halt()
        end

      # Continue processing if the file type is correct
      # You would place your logic here to handle the file upload as expected

      {:error, :unrecognized} ->
        conn
        |> put_status(:bad_request)
        |> json(%{
          error: "Unrecognized file type",
          message: "The file type could not be determined"
        })
        |> halt()
    end
  end

  defp process_file(conn, organization_id, filename, path, mime_type) do
    file_size = File.stat!(path).size

    max_upload_size =
      Castmill.Quotas.get_quota_for_organization_bytes(organization_id, :max_upload_size)

    if file_size > max_upload_size do
      conn
      |> put_status(:request_entity_too_large)
      |> json(%{
        error: "File too large",
        message: "The file size exceeds the maximum upload size limit",
        max_size: max_upload_size,
        file_size: file_size
      })
      |> halt()
    else
      # Check the organization's storage quota and its network's storage limit
      storage_error =
        case Castmill.Quotas.check_storage(organization_id, file_size) do
          :ok -> nil
          {:error, reason} -> storage_message(reason)
        end

      if storage_error do
        conn
        |> put_status(:forbidden)
        |> json(%{error: "Storage quota exceeded", message: storage_error})
        |> halt()
      else
        case upload_file(path) do
          {:ok, destpath} ->
            # Extract the name from the filename without extension
            name = Path.basename(filename, Path.extname(filename))

            # Create media with the extracted mime_type - check media count quota
            case Castmill.Resources.create_media(
                   %{
                     organization_id: organization_id,
                     status: :uploading,
                     name: name,
                     mimetype: mime_type
                   },
                   created_by_id: CastmillWeb.CurrentUser.id(conn),
                   upload_uri: destpath,
                   # Checked again and reserved under the storage quota lock
                   reserve_storage: file_size
                 ) do
              {:ok, media} ->
                # Proceed with transcoding and job queuing
                case queue_transcoding_job(
                       media,
                       destpath,
                       mime_type,
                       CastmillWeb.CurrentUser.id(conn)
                     ) do
                  :ok ->
                    # Return successful response
                    conn
                    |> put_status(:ok)
                    |> json(media)

                  :unsupported_mime_type ->
                    conn
                    |> put_status(:bad_request)
                    |> json(%{
                      error: "Unsupported MIME type",
                      message: "The MIME type is not supported"
                    })
                    |> halt()
                end

              {:error, reason} ->
                # No media tracks the staged input, so nothing else deletes it.
                delete_staged_upload(destpath)
                create_media_error(conn, reason)
            end

          {:error, reason} ->
            conn
            |> put_status(:internal_server_error)
            |> json(%{error: "File upload failed", reason: inspect(reason)})
        end
      end
    end
  end

  defp create_media_error(conn, reason)
       when reason in [:storage_quota_exceeded, :network_storage_exceeded] do
    conn
    |> put_status(:forbidden)
    |> json(%{error: "Storage quota exceeded", message: storage_message(reason)})
    |> halt()
  end

  defp create_media_error(conn, :quota_exceeded) do
    conn
    |> put_status(:forbidden)
    |> json(%{
      error: "Media quota exceeded",
      message: "You have reached your media quota limit"
    })
    |> halt()
  end

  defp create_media_error(conn, _changeset) do
    conn
    |> put_status(:bad_request)
    |> json(%{
      error: "Failed to create media",
      message: "An error occurred while creating the media"
    })
    |> halt()
  end

  # Deletes an input staged by `upload_file/2` that no media will transcode.
  defp delete_staged_upload("file://" <> local_path), do: File.rm(local_path)

  defp delete_staged_upload("s3://" <> bucket_and_key) do
    [bucket, key] = String.split(bucket_and_key, "/", parts: 2)
    S3.delete_object(bucket, key) |> ExAws.request()
  end

  defp storage_message(:network_storage_exceeded),
    do: "Uploading this file would exceed your network's storage limit"

  defp storage_message(_reason), do: "Uploading this file would exceed your storage quota limit"

  # `actor_id` is the uploader, named in the "media uploaded" notification.
  defp queue_transcoding_job(media, destpath, mime_type, actor_id) do
    cond do
      String.starts_with?(mime_type, "image/") ->
        Castmill.Workers.ImageTranscoder.schedule(media, destpath, mime_type, actor_id)
        :ok

      ## Either starts with video or is an ASF file ( "application/vnd.ms-asf" )
      String.starts_with?(mime_type, "video/") or mime_type == "application/vnd.ms-asf" ->
        Castmill.Workers.VideoTranscoder.schedule(media, destpath, mime_type, actor_id)
        :ok

      true ->
        # Return an atom to indicate unsupported MIME type
        :unsupported_mime_type
    end
  end

  # Stages the input under a per-request unique name, so cleaning up one
  # request's input can never touch another upload's.
  defp upload_file(path) do
    case Application.get_env(:castmill, :file_storage) do
      :local ->
        upload_to_local(path, Path.join(System.tmp_dir!(), staging_name()))

      :s3 ->
        upload_to_s3(path, staging_name(), System.get_env("AWS_S3_TMP_BUCKET"))
    end
  end

  defp upload_to_local(path, local_path) do
    case File.cp(path, local_path) do
      :ok -> {:ok, "file://#{local_path}"}
      {:error, reason} -> {:error, reason}
    end
  end

  defp upload_to_s3(path, key, bucket_name) do
    case File.stream!(path, @chunk_size)
         |> S3.upload(bucket_name, key)
         |> ExAws.request() do
      {:ok, _response} ->
        # Return a success message with the S3 path
        {:ok, "s3://#{bucket_name}/#{key}"}

      {:error, reason} ->
        # Return the error as-is
        {:error, reason}
    end
  end

  def matches?(mime_type, patterns) do
    patterns
    |> Enum.map(&glob_to_regex/1)
    |> Enum.any?(fn regex ->
      Regex.match?(regex, mime_type)
    end)
  end

  defp glob_to_regex(pattern) do
    pattern
    |> String.replace(".", "\\.")
    |> String.replace("*", ".*")
    |> then(&Regex.compile!("^" <> &1 <> "$"))
  end

  defp staging_name, do: UUID.uuid4() <> ".tmp"
end

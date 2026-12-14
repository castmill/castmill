defmodule Castmill.PublicStorage do
  @moduledoc """
  Stores public files (copied feed media, bundled widget assets) where
  organization media are stored (`:file_storage` is `:local` or `:s3`), so that
  their URLs are absolute and resolve like other media.

  Tests replace the implementation with `config :castmill, :public_storage`.
  """

  @callback put(String.t(), binary(), String.t()) :: {:ok, String.t()} | {:error, term()}
  @callback delete(String.t()) :: :ok | {:error, term()}
  @callback url(String.t()) :: String.t()

  require Logger

  @doc """
  Stores `body` under `key` and returns its public URL. A key that is not
  `valid_key?/1` is refused with `{:error, :invalid_key}`.
  """
  def put(key, body, content_type) do
    if valid_key?(key),
      do: impl().put(key, body, content_type),
      else: {:error, :invalid_key}
  end

  @doc """
  Deletes the file stored under `key`. Missing files are not an error, nor is
  a key that could name a file outside the storage (a `..` segment, a leading
  `/`, a backslash or a NUL byte): nothing is deleted. Unnormalized keys
  (`a//b`, `a/./b`), which `put/3` now refuses but older versions stored, are
  still deleted.
  """
  def delete(key) do
    if contained_key?(key) do
      impl().delete(key)
    else
      Logger.warning("[PublicStorage] Refusing to delete invalid key #{inspect(key)}")
      :ok
    end
  end

  @doc """
  Whether `key` is a relative path that stays where it is joined: non-empty
  segments separated by `/`, none of them `.` or `..`, and no backslash or
  NUL byte.
  """
  def valid_key?(key) do
    contained_key?(key) and key |> String.split("/") |> Enum.all?(&(&1 not in ["", "."]))
  end

  defp contained_key?(key) when is_binary(key) and key != "" do
    not String.contains?(key, ["\\", <<0>>]) and not String.starts_with?(key, "/") and
      ".." not in String.split(key, "/")
  end

  defp contained_key?(_key), do: false

  @doc "The public URL of the file stored under `key` (the URL `put/3` returns)."
  def url(key), do: impl().url(key)

  defp impl, do: Application.get_env(:castmill, :public_storage, __MODULE__.Default)

  defmodule Default do
    @moduledoc false
    @behaviour Castmill.PublicStorage

    alias Castmill.Workers.Helpers

    @impl true
    def put(key, body, content_type) do
      case Application.get_env(:castmill, :file_storage) do
        :s3 ->
          bucket = System.get_env("AWS_S3_BUCKET")

          case ExAws.S3.put_object(bucket, key, body, content_type: content_type)
               |> ExAws.request() do
            {:ok, _} -> {:ok, url(key)}
            {:error, reason} -> {:error, reason}
          end

        _local ->
          path = local_path(key)

          with :ok <- File.mkdir_p(Path.dirname(path)),
               :ok <- File.write(path, body) do
            {:ok, url(key)}
          end
      end
    end

    @impl true
    def url(key) do
      case Application.get_env(:castmill, :file_storage) do
        :s3 -> Helpers.get_public_uri(System.get_env("AWS_S3_BUCKET"), key)
        _local -> "#{Helpers.get_media_base_url()}/medias/#{key}"
      end
    end

    @impl true
    def delete(key) do
      case Application.get_env(:castmill, :file_storage) do
        :s3 ->
          case ExAws.S3.delete_object(System.get_env("AWS_S3_BUCKET"), key) |> ExAws.request() do
            {:ok, _} -> :ok
            {:error, reason} -> {:error, reason}
          end

        _local ->
          case File.rm(local_path(key)) do
            :ok -> :ok
            {:error, :enoent} -> :ok
            error -> error
          end
      end
    end

    defp local_path(key), do: Path.join([Helpers.static_dir(), "medias", key])
  end
end

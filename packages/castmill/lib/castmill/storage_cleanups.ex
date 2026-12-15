defmodule Castmill.StorageCleanups do
  @moduledoc """
  Deletes stored objects whose database records are gone, reliably.

  Callers record what to delete (`record/1`) in the same transaction that
  deletes the records. `run/1` then deletes the objects: right after the
  commit for the recorded rows, and daily for anything left (see
  `Castmill.Workers.FeedMediaCleanup`). A row is removed only once its object
  is gone, so restarts and temporary storage errors are retried.

  Kinds:
    * `"file"` – a media file (`%{"uri", "organization_id"}`), deleted only
      when no file record still uses it. With `"media_id"` (a transcoder's
      output, see `Castmill.Workers.Helpers.track_outputs/3`) it is kept,
      untouched, while that media is still transcoding;
    * `"feed_media"` – a copied feed media object (`%{"key"}`), deleted only
      when no feed media record still uses it;
    * `"widget_assets"` – a widget's uploaded assets (`%{"slug"}`), deleted
      only when no widget with that slug exists (slugs can be reused);
    * `"widget_asset_keys"` – widget designer uploads stored under a slug
      (`%{"slug", "keys"}`), released with
      `Castmill.Widgets.Packages.release_assets/3`: deleted only when no kept
      version, draft or saved playlist item uses them;
    * `"staged_upload"` – an upload's staged input (`%{"uri"}`, a media's
      `upload_uri`) that nothing will transcode, deleted with
      `Castmill.Resources.delete_staged_upload/1`.
  """

  import Ecto.Query
  require Logger

  alias Castmill.Repo
  alias Castmill.StorageCleanups.StorageCleanup

  @doc "Records objects to delete: `[{kind, data}]`. Returns their ids."
  def record(entries) do
    now = DateTime.utc_now() |> DateTime.truncate(:second)

    rows =
      Enum.map(entries, fn {kind, data} ->
        %{kind: kind, data: data, attempts: 0, inserted_at: now, updated_at: now}
      end)

    rows
    |> Enum.chunk_every(1_000)
    |> Enum.flat_map(fn chunk ->
      {_count, ids} = Repo.insert_all(StorageCleanup, chunk, returning: [:id])
      Enum.map(ids, & &1.id)
    end)
  end

  @doc """
  Runs the given cleanups in the background (inline when
  `config :castmill, :storage_cleanups_inline` is true, as in tests).
  """
  def run_soon(ids) do
    if Application.get_env(:castmill, :storage_cleanups_inline, false),
      do: run(ids),
      else: Task.start(fn -> run(ids) end)

    :ok
  end

  @doc """
  Deletes the objects of the given cleanup ids (or of every pending
  cleanup). Returns `%{done: n, failed: n}`.
  """
  def run(ids \\ :all) do
    query = from(c in StorageCleanup, order_by: [asc: c.id])
    query = if ids == :all, do: query, else: where(query, [c], c.id in ^ids)

    query
    |> Repo.all()
    |> Enum.reduce(%{done: 0, failed: 0}, fn cleanup, acc ->
      case perform(cleanup) do
        :keep ->
          acc

        :ok ->
          Repo.delete(cleanup)
          %{acc | done: acc.done + 1}

        {:error, reason} ->
          cleanup
          |> StorageCleanup.changeset(%{
            attempts: cleanup.attempts + 1,
            last_error: inspect(reason)
          })
          |> Repo.update()

          Logger.warning("[StorageCleanups] #{cleanup.kind} #{cleanup.id}: #{inspect(reason)}")
          %{acc | failed: acc.failed + 1}
      end
    end)
  end

  # A transcoder's output: transcoders renew and end their media's
  # reservation under the storage quota lock
  # (`Castmill.Resources.update_media_transcode/2`), so hold it from the
  # checks to the deletion. A renewal then either commits first, and the
  # output is kept, or runs afterwards and finds the reservation expired.
  defp perform(
         %StorageCleanup{
           kind: "file",
           data: %{"uri" => _, "media_id" => media_id, "organization_id" => org_id}
         } = cleanup
       )
       when not is_nil(media_id) do
    {:ok, result} =
      Repo.transaction(fn ->
        Castmill.Quotas.lock_storage(org_id)
        delete_unused_file(cleanup.data)
      end)

    result
  end

  defp perform(%StorageCleanup{kind: "file", data: %{"uri" => _, "organization_id" => _} = data}),
    do: delete_unused_file(data)

  defp perform(%StorageCleanup{kind: "feed_media", data: %{"key" => key}}) do
    in_use =
      Repo.exists?(from(m in Castmill.Feeds.FeedMedia, where: m.storage_key == ^key))

    if in_use,
      do: :ok,
      else: safely(fn -> Castmill.PublicStorage.delete(key) end)
  end

  defp perform(%StorageCleanup{kind: "widget_assets", data: %{"slug" => slug}}),
    do: safely(fn -> Castmill.Widgets.Packages.delete_local_assets(slug) end)

  defp perform(%StorageCleanup{
         kind: "widget_asset_keys",
         data: %{"slug" => slug, "keys" => keys}
       }),
       do: safely(fn -> Castmill.Widgets.Packages.release_assets(slug, keys, retry: false) end)

  defp perform(%StorageCleanup{kind: "staged_upload", data: %{"uri" => uri}}) do
    case safely(fn -> Castmill.Resources.delete_staged_upload(uri) end) do
      {:error, :enoent} -> :ok
      {:ok, _} -> :ok
      other -> other
    end
  end

  defp perform(%StorageCleanup{} = cleanup), do: {:error, {:unknown_cleanup, cleanup.kind}}

  # Checked in this order: a transcode ends by storing its file records and
  # leaving the transcoding statuses in one transaction.
  defp delete_unused_file(%{"uri" => uri, "organization_id" => org_id} = data) do
    cond do
      transcoding?(data["media_id"]) -> :keep
      Repo.exists?(from(f in Castmill.Files.File, where: f.uri == ^uri)) -> :ok
      true -> delete_stored_file(%Castmill.Files.File{uri: uri, organization_id: org_id})
    end
  end

  defp transcoding?(nil), do: false

  defp transcoding?(media_id) do
    from(m in Castmill.Quotas.reserving_uploads(Castmill.Resources.Media),
      where: m.id == ^media_id
    )
    |> Repo.exists?()
  end

  defp delete_stored_file(file) do
    case safely(fn -> Castmill.Resources.delete_stored_file(file) end) do
      :ok -> :ok
      {:ok, _} -> :ok
      {:error, :enoent} -> :ok
      {:error, {:http_error, 404, _}} -> :ok
      {:error, reason} -> {:error, reason}
      other -> {:error, other}
    end
  end

  defp safely(fun) do
    fun.()
  rescue
    error -> {:error, Exception.message(error)}
  end
end

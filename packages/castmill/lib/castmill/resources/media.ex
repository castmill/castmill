defmodule Castmill.Resources.Media do
  use Castmill.Schema
  import Ecto.Changeset
  import Ecto.Query, warn: false

  schema "medias" do
    field(:mimetype, :string)
    field(:name, :string)

    field(:status, Ecto.Enum, values: [:uploading, :transcoding, :ready, :failed])
    field(:status_message, :string)

    field(:meta, :map)

    # Until when its upload reserves storage, set only by the server
    # (`Castmill.Quotas.reserving_uploads/1`).
    field(:reserved_until, :utc_datetime)

    # Where its upload's input was staged for transcoding (a `file://` or
    # `s3://` URI), set only by the server, so job recovery
    # (`Castmill.Workers.JobRecovery`) can transcode it again.
    field(:upload_uri, :string)

    belongs_to(:organization, Castmill.Organizations.Organization,
      foreign_key: :organization_id,
      type: Ecto.UUID
    )

    belongs_to(:created_by, Castmill.Accounts.User, type: Ecto.UUID)

    has_many(:files_medias, Castmill.Files.FilesMedias)

    # Files by context, set by `Castmill.Resources.get_media/1`.
    field(:files, :map, virtual: true)

    timestamps()
  end

  @doc false
  def changeset(media, attrs) do
    media
    |> cast(attrs, [
      :name,
      :mimetype,
      :meta,
      :organization_id,
      :status,
      :status_message
    ])
    |> validate_required([:name, :mimetype, :organization_id])
    |> validate_status_and_message()
  end

  @doc """
  Changeset for client edits of a media (`Castmill.Resources.update_media/2`):
  only its name. Its status belongs to the server, which drives it through
  the transcoders (`Castmill.Resources.update_media_transcode/2`).
  """
  def update_changeset(media, attrs) do
    media
    |> cast(attrs, [:name])
  end

  @doc """
  A bare query with no named binding, used where you need a pinned query
  or want to avoid compile-time binding conflicts.
  """
  def bare_query do
    from(m in __MODULE__)
  end

  def base_query() do
    from(media in __MODULE__, as: :media)
  end

  def preloads() do
    [files_medias: :file]
  end

  def apply_filter({"type", type}) do
    case type do
      "image" ->
        dynamic([media: m], like(m.mimetype, "image/%"))

      "video" ->
        dynamic([media: m], like(m.mimetype, "video/%"))

      _ ->
        nil
    end
  end

  def apply_filter(_) do
    # Return the query unchanged for unrecognized filters
    nil
  end

  defp validate_status_and_message(changeset) do
    status = get_field(changeset, :status)
    status_message = get_field(changeset, :status_message)

    cond do
      status == :failed and is_nil(status_message) ->
        add_error(changeset, :status_message, "must be present when status is :failed")

      status == :transcoding and is_nil(status_message) ->
        add_error(changeset, :status_message, "must be present when status is :transcoding")

      true ->
        changeset
    end
  end
end

defimpl Jason.Encoder, for: Castmill.Resources.Media do
  def encode(%Castmill.Resources.Media{} = media, opts) do
    files_medias =
      case media.files_medias do
        %Ecto.Association.NotLoaded{} -> []
        files_medias -> files_medias
      end

    files =
      Enum.reduce(files_medias, %{}, fn files_media, acc ->
        Map.put(acc, files_media.context, files_media.file)
      end)

    map = %{
      id: media.id,
      organization_id: media.organization_id,
      mimetype: media.mimetype,
      name: media.name,
      status: media.status,
      status_message: media.status_message,
      meta: media.meta,
      files: files,
      inserted_at: media.inserted_at,
      updated_at: media.updated_at,
      size: Enum.reduce(files, 0, fn {_, file}, acc -> acc + file.size end)
    }

    map = Castmill.Resources.Creator.put_json(map, media.created_by)

    Jason.Encode.map(map, opts)
  end
end

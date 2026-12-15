defmodule Castmill.Resources.Channel do
  use Castmill.Schema
  import Ecto.Changeset
  import Ecto.Query, warn: false

  require Logger

  schema "channels" do
    field(:description, :string)
    field(:name, :string)
    field(:timezone, :string)
    field(:default_playlist_name, :string, virtual: true)
    field(:current_playlist_name, :string, virtual: true)
    # Set by `Resources.add_channel_playlist_names/2`: the playlist playing now
    # and whether a schedule entry (not the default playlist) chose it.
    field(:current_playlist_id, :integer, virtual: true)
    field(:scheduled, :boolean, virtual: true)
    # Set by `Devices.list_channels/1`: how many devices use the channel.
    field(:device_count, :integer, virtual: true)

    belongs_to(:playlist, Castmill.Resources.Playlist, foreign_key: :default_playlist_id)

    belongs_to(:organization, Castmill.Organizations.Organization,
      foreign_key: :organization_id,
      type: Ecto.UUID
    )

    belongs_to(:created_by, Castmill.Accounts.User, type: Ecto.UUID)

    has_many(:entries, Castmill.Resources.ChannelEntry)

    timestamps()
  end

  @doc false
  def changeset(channel, attrs) do
    channel
    |> cast(attrs, [
      :name,
      :timezone,
      :default_playlist_id,
      :description,
      :organization_id
    ])
    |> validate_required([:name, :timezone, :organization_id])
    |> validate_timezone(:timezone)
    |> foreign_key_constraint(:default_playlist_id, name: :channels_default_playlist_id_fkey)
  end

  defp validate_timezone(changeset, field) do
    timezone = get_field(changeset, field)

    if timezone && not valid_timezone?(timezone) do
      add_error(changeset, field, "is not a valid timezone")
    else
      changeset
    end
  end

  # Helper function to check if a timezone is valid
  defp valid_timezone?(timezone) do
    case DateTime.shift_zone(DateTime.utc_now(), timezone) do
      {:ok, _} ->
        true

      {:error, err} ->
        Logger.error("Invalid timezone: #{timezone} - #{inspect(err)}")
        false
    end
  end

  def base_query() do
    from(channel in Castmill.Resources.Channel, as: :channel)
  end

  @doc """
  A bare query with no named binding, used where you need a pinned query
  or want to avoid compile-time binding conflicts.
  """
  def bare_query do
    from(r in __MODULE__)
  end
end

defimpl Jason.Encoder, for: Castmill.Resources.Channel do
  def encode(%Castmill.Resources.Channel{} = channel, opts) do
    entries =
      case channel.entries do
        %Ecto.Association.NotLoaded{} -> []
        entries -> entries
      end

    organization_name =
      case channel.organization do
        %Ecto.Association.NotLoaded{} -> nil
        nil -> nil
        organization -> organization.name
      end

    network_name =
      case channel.organization do
        %Ecto.Association.NotLoaded{} ->
          nil

        nil ->
          nil

        organization ->
          case organization.network do
            %Ecto.Association.NotLoaded{} -> nil
            nil -> nil
            network -> network.name
          end
      end

    map = %{
      id: channel.id,
      name: channel.name,
      timezone: channel.timezone,
      default_playlist_id: channel.default_playlist_id,
      default_playlist_name: channel.default_playlist_name,
      current_playlist_name: channel.current_playlist_name,
      current_playlist_id: channel.current_playlist_id,
      scheduled: channel.scheduled,
      device_count: channel.device_count,
      entries: entries,
      organization_name: organization_name,
      network_name: network_name
    }

    map = Castmill.Resources.Creator.put_json(map, channel.created_by)

    Jason.Encode.map(map, opts)
  end
end

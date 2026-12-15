defmodule Castmill.Devices.DevicesRegistrations do
  use Castmill.Schema
  import Ecto.Changeset

  @primary_key false

  # A pincode is valid for an hour after it was created or last kept alive
  # by the device that shows it (see `Castmill.Devices.extend_device_registration/2`).
  @ttl_seconds 60 * 60
  # A device keeps its pincode alive for at most a day; it then asks for a
  # new one, so a photographed code does not stay usable forever.
  @max_age_seconds 24 * 60 * 60

  def ttl_seconds, do: @ttl_seconds
  def max_age_seconds, do: @max_age_seconds

  schema "devices_registrations" do
    field :hardware_id, :string, primary_key: true
    field :pincode, :string
    field :device_ip, :string
    field :user_agent, :string
    field :version, :string
    field :expires_at, :utc_datetime

    field :timezone, :string
    field :loc_lat, :float
    field :loc_long, :float

    timestamps()
  end

  @doc false
  def changeset(device, attrs) do
    device
    |> cast(attrs, [
      :pincode,
      :hardware_id,
      :device_ip,
      :user_agent,
      :version,
      :timezone,
      :loc_lat,
      :loc_long
    ])
    |> validate_required([:pincode, :hardware_id, :device_ip, :user_agent, :version, :timezone])
    |> normalize_pincode()
    |> unique_constraint(:pincode)
    |> unique_constraint(:hardware_id)
    |> put_expire()
  end

  defp normalize_pincode(%Ecto.Changeset{valid?: true} = changeset) do
    case get_change(changeset, :pincode) do
      nil -> changeset
      pincode -> put_change(changeset, :pincode, String.upcase(pincode))
    end
  end

  defp normalize_pincode(changeset), do: changeset

  defp put_expire(%Ecto.Changeset{valid?: true} = changeset) do
    {:ok, expires_at} = DateTime.from_unix(:os.system_time(:seconds) + @ttl_seconds, :second)
    change(changeset, %{expires_at: expires_at})
  end

  defp put_expire(changeset), do: changeset
end

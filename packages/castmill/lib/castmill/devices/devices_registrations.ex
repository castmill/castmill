defmodule Castmill.Devices.DevicesRegistrations do
  @moduledoc """
  A pending device registration: the pincode a player shows until someone
  claims it in the dashboard. See "Registration, pincodes and recovery" in
  `agents/systems/CASTMILL-OS.md` for the rules.
  """
  use Castmill.Schema
  import Ecto.Changeset

  @primary_key false

  # A pincode is valid for an hour after it was created or last kept alive
  # by the device that shows it (see `Castmill.Devices.extend_device_registration/3`).
  @ttl_seconds 60 * 60
  # A device keeps its pincode alive for at most a day; it then asks for a
  # new one, so a photographed code does not stay usable forever.
  @max_age_seconds 24 * 60 * 60
  # A new registration, or one whose player stopped listening, stays reserved
  # for this long; then anyone may replace it (a reinstalled app, a player
  # that lost the response). A player that joins in time keeps it.
  @grace_seconds 120

  def ttl_seconds, do: @ttl_seconds
  def max_age_seconds, do: @max_age_seconds
  def grace_seconds, do: @grace_seconds

  schema "devices_registrations" do
    field :hardware_id, :string, primary_key: true
    # Not the primary key (hardware_id is): the id of the registration that
    # only its requester knows, with the secret, and the topic
    # registration:<id> where its claim is sent.
    field :id, Ecto.UUID, autogenerate: true
    field :secret_hash, :binary, redact: true
    # When a player first joined registration:<id> with the secret. A bound
    # registration refuses the legacy register:<hardware_id> topic.
    field :secret_bound_at, :utc_datetime
    # The plain secret, only on the struct returned to the requester.
    field :secret, :string, virtual: true, redact: true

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
    |> validate_length(:hardware_id, max: 255)
    |> normalize_pincode()
    |> unique_constraint(:pincode)
    |> unique_constraint(:hardware_id, name: :devices_registrations_pkey)
    |> put_expire()
  end

  @doc "The hash stored for a registration secret."
  def hash_secret(secret) when is_binary(secret), do: :crypto.hash(:sha256, secret)

  @doc "Whether `secret` is the secret of `registration`."
  def secret_matches?(%__MODULE__{secret_hash: hash}, secret)
      when is_binary(hash) and is_binary(secret),
      do: Plug.Crypto.secure_compare(hash, hash_secret(secret))

  def secret_matches?(_registration, _secret), do: false

  defp normalize_pincode(%Ecto.Changeset{valid?: true} = changeset) do
    case get_change(changeset, :pincode) do
      nil -> changeset
      pincode -> put_change(changeset, :pincode, String.upcase(pincode))
    end
  end

  defp normalize_pincode(changeset), do: changeset

  # Reserved for the grace period; the player's join keeps it for an hour.
  defp put_expire(%Ecto.Changeset{valid?: true} = changeset) do
    {:ok, expires_at} = DateTime.from_unix(:os.system_time(:seconds) + @grace_seconds, :second)
    change(changeset, %{expires_at: expires_at})
  end

  defp put_expire(changeset), do: changeset
end

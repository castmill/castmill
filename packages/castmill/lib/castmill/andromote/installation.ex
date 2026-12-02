defmodule Castmill.Andromote.Installation do
  @moduledoc """
  An Andromote app installed on a Castmill Android device.

  The device-side token is only stored as a SHA-256 hash.
  """
  use Ecto.Schema
  import Ecto.Changeset

  @primary_key {:id, :binary_id, autogenerate: true}
  @foreign_key_type :binary_id

  @statuses ~w(pending active revoked)
  @metadata_fields ~w(app_version agent_version android_version sdk_int model root_mode id_source capabilities screen)a

  schema "andromote_installations" do
    field(:status, :string, default: "pending")
    field(:enrollment_method, :string)
    field(:token_hash, :string, redact: true)
    field(:enrollment_secret_hash, :string, redact: true)
    field(:approved_at, :utc_datetime)
    field(:app_version, :string)
    field(:agent_version, :string)
    field(:android_version, :string)
    field(:sdk_int, :integer)
    field(:model, :string)
    field(:root_mode, :string)
    field(:id_source, :string)
    field(:capabilities, :map, default: %{})
    field(:screen, :map, default: %{})
    field(:last_seen_at, :utc_datetime)
    field(:last_ip, :string)

    belongs_to(:device, Castmill.Devices.Device)
    belongs_to(:approved_by, Castmill.Accounts.User, foreign_key: :approved_by_user_id)

    timestamps()
  end

  def metadata_fields, do: @metadata_fields

  def changeset(installation, attrs) do
    installation
    |> cast(
      attrs,
      [
        :device_id,
        :status,
        :enrollment_method,
        :token_hash,
        :enrollment_secret_hash,
        :approved_by_user_id,
        :approved_at,
        :last_seen_at,
        :last_ip
        | @metadata_fields
      ]
    )
    |> validate_required([:device_id, :status])
    |> validate_inclusion(:status, @statuses)
    |> validate_length(:app_version, max: 64)
    |> validate_length(:agent_version, max: 64)
    |> validate_length(:android_version, max: 64)
    |> validate_length(:model, max: 255)
    |> validate_length(:root_mode, max: 32)
    |> validate_length(:id_source, max: 32)
    |> unique_constraint(:device_id)
  end
end

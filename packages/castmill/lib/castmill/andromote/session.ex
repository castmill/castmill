defmodule Castmill.Andromote.Session do
  @moduledoc "A remote control session between a dashboard user and an Andromote device."
  use Ecto.Schema
  import Ecto.Changeset

  @primary_key {:id, :binary_id, autogenerate: true}
  @foreign_key_type :binary_id

  @statuses ~w(requested active ended)
  @end_reasons ~w(stopped replaced device_unreachable viewer_gone max_duration revoked device_ended error)

  schema "andromote_sessions" do
    field(:status, :string, default: "requested")
    field(:end_reason, :string)
    field(:video, :map, default: %{})
    field(:client_ip, :string)
    field(:relay_node, :string)
    field(:relay_seen_at, :utc_datetime)
    field(:started_at, :utc_datetime)
    field(:ended_at, :utc_datetime)

    belongs_to(:device, Castmill.Devices.Device)
    belongs_to(:installation, Castmill.Andromote.Installation)
    belongs_to(:organization, Castmill.Organizations.Organization)
    belongs_to(:user, Castmill.Accounts.User)

    timestamps()
  end

  def end_reasons, do: @end_reasons

  def changeset(session, attrs) do
    session
    |> cast(attrs, [
      :device_id,
      :installation_id,
      :organization_id,
      :user_id,
      :status,
      :end_reason,
      :video,
      :client_ip,
      :relay_node,
      :relay_seen_at,
      :started_at,
      :ended_at
    ])
    |> validate_required([:installation_id, :status])
    |> validate_inclusion(:status, @statuses)
    |> validate_inclusion(:end_reason, @end_reasons)
    |> unique_constraint(:installation_id, name: :andromote_sessions_one_open_per_installation)
  end
end

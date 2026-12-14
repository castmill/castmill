defmodule Castmill.SupportAccess.SupportGrantEvent do
  @moduledoc """
  An append-only audit entry of a support grant: who did what and when.
  The database rejects updates and deletes (see the migration's trigger).
  """
  use Ecto.Schema
  import Ecto.Changeset

  @primary_key {:id, :binary_id, autogenerate: true}
  @foreign_key_type :binary_id

  @events ~w(requested claimed activated extended consented declined left revoked expired converted cancelled network_changed staff_removed account_deleted consent_timeout)

  @derive {Jason.Encoder,
           only: [
             :id,
             :grant_id,
             :organization_id,
             :actor_id,
             :actor_name,
             :actor_type,
             :event,
             :data,
             :inserted_at
           ]}

  schema "support_grant_events" do
    field :actor_name, :string
    field :actor_type, :string
    field :event, :string
    field :data, :map, default: %{}

    belongs_to :grant, Castmill.SupportAccess.SupportGrant
    belongs_to :organization, Castmill.Organizations.Organization, type: Ecto.UUID
    belongs_to :actor, Castmill.Accounts.User, type: Ecto.UUID

    timestamps(type: :utc_datetime_usec, updated_at: false)
  end

  @doc false
  def changeset(event, attrs) do
    event
    |> cast(attrs, [
      :grant_id,
      :organization_id,
      :actor_id,
      :actor_name,
      :actor_type,
      :event,
      :data
    ])
    |> validate_required([:grant_id, :actor_type, :event])
    |> validate_inclusion(:actor_type, ~w(user system))
    |> validate_inclusion(:event, @events)
  end
end

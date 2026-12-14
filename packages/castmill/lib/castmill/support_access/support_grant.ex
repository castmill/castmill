defmodule Castmill.SupportAccess.SupportGrant do
  @moduledoc """
  An audited, time-boxed grant of access for network staff to a customer's
  organization. While `status` is `"active"` it is materialized as an
  organizations_users row with this grant's `support_grant_id`, its role and
  `expires_at`. Ended grants stay as the audit record, with snapshots of the
  organization and user names.

  The role is any organization role except admin (nor an addon role with
  admin permissions), so every admin check denies support staff by
  construction.

  `end_reason` is one of `expired`, `left`, `revoked`, `converted`,
  `staff_removed`, `account_deleted`, `cancelled` and `network_changed` (the
  organization moved to another network; PR 2 adds `declined` and
  `consent_timeout`).
  """
  use Ecto.Schema
  import Ecto.Changeset
  import Ecto.Query, only: [from: 2]

  alias Castmill.Organizations.Role

  @primary_key {:id, :binary_id, autogenerate: true}
  @foreign_key_type :binary_id
  @timestamps_opts [type: :utc_datetime_usec]

  @origins ~w(onboarding customer_request network_join)
  @statuses ~w(requested active ended)

  @derive {Jason.Encoder,
           only: [
             :id,
             :organization_id,
             :organization_name,
             :network_id,
             :user_id,
             :user_name,
             :user_email,
             :role,
             :origin,
             :status,
             :starts_at,
             :expires_at,
             :ended_at,
             :end_reason,
             :granted_by_id,
             :ended_by_id,
             :message,
             :inserted_at,
             :updated_at
           ]}

  schema "support_grants" do
    field :organization_name, :string
    field :user_name, :string
    field :user_email, :string
    field :role, Role
    field :origin, :string
    field :status, :string
    field :starts_at, :utc_datetime
    field :expires_at, :utc_datetime
    field :ended_at, :utc_datetime
    field :end_reason, :string
    field :message, :string
    field :consent_due_at, :utc_datetime
    field :reminded_at, :utc_datetime

    belongs_to :organization, Castmill.Organizations.Organization, type: Ecto.UUID
    belongs_to :network, Castmill.Networks.Network, type: Ecto.UUID
    belongs_to :user, Castmill.Accounts.User, type: Ecto.UUID
    belongs_to :granted_by, Castmill.Accounts.User, type: Ecto.UUID
    belongs_to :ended_by, Castmill.Accounts.User, type: Ecto.UUID

    timestamps()
  end

  @doc """
  Restricts a grant query to live grants: active and not yet expired by the
  database clock. Every authorization read uses it; an expired grant stays
  `"active"` until the sweeper ends it, so only cleanup may judge by
  `status` alone.
  """
  def live(query \\ __MODULE__) do
    from(g in query,
      where:
        g.status == "active" and
          g.expires_at > fragment("(statement_timestamp() AT TIME ZONE 'UTC')")
    )
  end

  @doc "Whether a role may be given by a support grant (never admin)."
  def allowed_role?(role) do
    case Role.cast(role) do
      {:ok, role} -> Role.permissions_role(role) not in [nil, :admin]
      :error -> false
    end
  end

  @doc false
  def create_changeset(grant, attrs) do
    grant
    |> cast(attrs, [
      :organization_id,
      :organization_name,
      :network_id,
      :user_id,
      :user_name,
      :user_email,
      :role,
      :origin,
      :status,
      :starts_at,
      :expires_at,
      :granted_by_id,
      :message
    ])
    |> validate_required([:organization_name, :network_id, :role, :origin, :status])
    |> validate_inclusion(:origin, @origins)
    |> validate_inclusion(:status, @statuses)
    |> validate_change(:role, fn :role, role ->
      if allowed_role?(role), do: [], else: [role: "cannot be given to support staff"]
    end)
    |> check_constraint(:role, name: :support_grants_not_admin)
    |> check_constraint(:expires_at, name: :support_grants_active_has_user_and_expiry)
    |> unique_constraint([:organization_id, :user_id],
      name: :support_grants_one_active_per_member
    )
  end
end

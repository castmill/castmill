defmodule Castmill.Organizations.OrganizationsUsers do
  use Castmill.Schema
  import Ecto.Changeset
  import Ecto.Query, warn: false

  @primary_key false

  schema "organizations_users" do
    # Castmill 2.0 RBAC Roles:
    # - :admin - Full access including org management
    # - :manager - Elevated access, can manage teams
    # - :member - Standard user (default), can manage content
    # - :editor - Full CRUD on content, cannot manage teams/org
    # - :publisher - Like editor + publish action
    # - :device_manager - Full device/channel management
    # - :guest - Read-only access
    # Addons can add roles: see Castmill.Organizations.Role.
    field :role, Castmill.Organizations.Role
    # A temporary membership ends at `expires_at`. Memberships of a support
    # grant (Castmill.SupportAccess) always have both fields.
    field :expires_at, :utc_datetime
    field :support_grant_id, :binary_id

    belongs_to :organization, Castmill.Organizations.Organization,
      type: Ecto.UUID,
      primary_key: true

    belongs_to :user, Castmill.Accounts.User, type: Ecto.UUID, primary_key: true

    # On the database clock, as membership expiry, team invitations and
    # `ended_at` are: the window cleanup revokes team invitations in starts
    # at `inserted_at` (`Organizations.delete_membership/3`).
    timestamps(autogenerate: {Castmill.Repo, :db_now, []})
  end

  @doc false
  def changeset(organizations_users, attrs) do
    organizations_users
    |> cast(attrs, [:role, :organization_id, :user_id, :expires_at, :support_grant_id])
    |> validate_required([:role, :organization_id, :user_id])
    |> unique_constraint([:organization_id, :user_id])
    |> check_constraint(:expires_at, name: :organizations_users_support_expires)
  end

  @doc """
  A base query for the OrganizationsUsers schema.
  """
  def base_query() do
    from(ou in __MODULE__, as: :organizations_users)
  end

  @doc """
  The condition of `active/1` for a membership binding `ou` in any query
  (`require Castmill.Organizations.OrganizationsUsers` first):

      from(ou in OrganizationsUsers, where: OrganizationsUsers.active_membership?(ou))
  """
  defmacro active_membership?(ou) do
    quote do
      is_nil(unquote(ou).expires_at) or
        unquote(ou).expires_at > fragment("(statement_timestamp() AT TIME ZONE 'UTC')")
    end
  end

  @doc """
  Restricts a named membership query to currently active memberships.

  Every read of organizations_users must use this scope (or
  `active_membership?/1` in a query with other bindings), so a temporary or
  support membership stops giving access at `expires_at`, judged by the
  database clock, even before the expired row is swept. A test fails when a
  query reads the table without it (`organizations_users_scope_test.exs`).
  """
  def active(query) do
    from([organizations_users: ou] in query, where: active_membership?(ou))
  end

  @doc """
  Whether `membership` is permanent: neither temporary (`expires_at`) nor
  of a support grant. False for nil (no membership).
  """
  def permanent?(%__MODULE__{expires_at: nil, support_grant_id: nil}), do: true
  def permanent?(_membership), do: false

  def where_organization_id(query, nil), do: query
  def where_organization_id(query, ""), do: query

  def where_organization_id(query, organization_id) do
    from(ou in query,
      where: ou.organization_id == ^organization_id
    )
  end
end

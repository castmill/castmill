defmodule Castmill.Notifications.Notification do
  use Castmill.Schema
  import Ecto.Changeset

  @foreign_key_type :binary_id

  schema "notifications" do
    field :title_key, :string
    field :description_key, :string
    field :link, :string
    field :type, :string
    field :read, :boolean, default: false
    field :metadata, :map, default: %{}
    # Optional: restrict notification to specific roles within an organization/team
    field :roles, {:array, :string}, default: []

    # Actor information (who/what triggered this notification)
    field :actor_id, :string
    field :actor_type, :string, default: "user"
    # When it was emailed (Castmill.Notifications.Email); set by the email job.
    field :emailed_at, :utc_datetime
    # When its email job was queued; nil means the recovery worker must schedule it.
    field :email_scheduled_at, :utc_datetime
    field :email_scheduling_enabled, :boolean, default: false
    # Name of the user actor, filled in when notifications are read or sent
    # (`Castmill.Notifications.put_actor_names/1`), so renames show up.
    field :actor_name, :string, virtual: true

    belongs_to :user, Castmill.Accounts.User
    belongs_to :organization, Castmill.Organizations.Organization
    belongs_to :team, Castmill.Teams.Team, type: :integer

    timestamps()
  end

  @doc false
  def changeset(notification, attrs) do
    notification
    |> cast(attrs, [
      :title_key,
      :description_key,
      :link,
      :type,
      :read,
      :user_id,
      :organization_id,
      :team_id,
      :metadata,
      :roles,
      :actor_id,
      :actor_type
    ])
    |> validate_required([:type])
    |> validate_recipient()
    |> foreign_key_constraint(:user_id)
    |> foreign_key_constraint(:organization_id)
    |> foreign_key_constraint(:team_id)
  end

  # Validate that at least one recipient is specified
  defp validate_recipient(changeset) do
    user_id = get_field(changeset, :user_id)
    org_id = get_field(changeset, :organization_id)
    team_id = get_field(changeset, :team_id)

    if is_nil(user_id) && is_nil(org_id) && is_nil(team_id) do
      add_error(
        changeset,
        :base,
        "must have at least one recipient (user, organization, or team)"
      )
    else
      changeset
    end
  end
end

defmodule Castmill.Repo.Migrations.CreateSupportGrants do
  use Ecto.Migration

  # Time-limited access of network staff to a customer's organization (see
  # Castmill.SupportAccess). While a grant is active it is materialized as an
  # organizations_users row with `support_grant_id` and a mandatory
  # `expires_at`. Grants are kept as the audit record after they end, with
  # snapshots of names so they survive deletion of the organization or user.
  def change do
    create table(:support_grants, primary_key: false) do
      add :id, :binary_id, primary_key: true

      add :organization_id, references(:organizations, type: :uuid, on_delete: :nilify_all)
      add :organization_name, :string, null: false

      add :network_id, references(:networks, type: :uuid, on_delete: :delete_all), null: false

      # NULL while a customer request (PR 2) is unclaimed.
      add :user_id, references(:users, type: :uuid, on_delete: :nilify_all)
      add :user_name, :string
      add :user_email, :string

      add :role, :string, null: false
      add :origin, :string, null: false
      add :status, :string, null: false

      add :starts_at, :utc_datetime
      add :expires_at, :utc_datetime
      add :ended_at, :utc_datetime
      add :end_reason, :string

      add :granted_by_id, references(:users, type: :uuid, on_delete: :nilify_all)
      add :ended_by_id, references(:users, type: :uuid, on_delete: :nilify_all)

      add :message, :text

      # Used by the onboarding consent flow and reminders (PR 2 and 3).
      add :consent_due_at, :utc_datetime
      add :reminded_at, :utc_datetime

      timestamps(type: :utc_datetime_usec)
    end

    create index(:support_grants, [:organization_id, :status])
    create index(:support_grants, [:status, :expires_at])
    create index(:support_grants, [:network_id, :status])
    create index(:support_grants, [:user_id, :status])

    create unique_index(:support_grants, [:organization_id, :user_id],
             where: "status = 'active'",
             name: :support_grants_one_active_per_member
           )

    create constraint(:support_grants, :support_grants_active_has_user_and_expiry,
             check: "status <> 'active' OR (user_id IS NOT NULL AND expires_at IS NOT NULL)"
           )

    create constraint(:support_grants, :support_grants_status,
             check: "status IN ('requested', 'active', 'ended')"
           )

    create constraint(:support_grants, :support_grants_not_admin, check: "role <> 'admin'")
  end
end

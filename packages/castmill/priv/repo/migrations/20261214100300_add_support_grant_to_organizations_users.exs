defmodule Castmill.Repo.Migrations.AddSupportGrantToOrganizationsUsers do
  use Ecto.Migration

  # A membership with `support_grant_id` is the access of an active support
  # grant: it always expires, and deleting the grant removes it.
  def change do
    alter table(:organizations_users) do
      add :support_grant_id,
          references(:support_grants, type: :binary_id, on_delete: :delete_all)
    end

    create constraint(:organizations_users, :organizations_users_support_expires,
             check: "support_grant_id IS NULL OR expires_at IS NOT NULL"
           )

    create index(:organizations_users, [:expires_at], where: "expires_at IS NOT NULL")
    create index(:organizations_users, [:support_grant_id], where: "support_grant_id IS NOT NULL")
  end
end

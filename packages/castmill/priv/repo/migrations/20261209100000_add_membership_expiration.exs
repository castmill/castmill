defmodule Castmill.Repo.Migrations.AddMembershipExpiration do
  use Ecto.Migration

  def change do
    alter table(:organizations_invitations) do
      add :membership_duration_seconds, :integer
    end

    alter table(:organizations_users) do
      add :expires_at, :utc_datetime
    end

    create constraint(:organizations_invitations, :membership_duration_seconds_allowed,
             check:
               "membership_duration_seconds IS NULL OR membership_duration_seconds IN (3600, 10800, 86400, 604800)"
           )
  end
end

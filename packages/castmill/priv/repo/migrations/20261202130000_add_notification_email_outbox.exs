defmodule Castmill.Repo.Migrations.AddNotificationEmailOutbox do
  use Ecto.Migration

  def change do
    alter table(:notifications) do
      add :email_scheduled_at, :utc_datetime
      add :email_scheduling_enabled, :boolean, null: false, default: false
    end

    create table(:notification_email_deliveries, primary_key: false) do
      add :id, :binary_id, primary_key: true
      add :recipient_email, :string, null: false
      add :email_data, :map, null: false
      add :claimed_at, :utc_datetime
      add :delivered_at, :utc_datetime
      add :expires_at, :utc_datetime

      timestamps(type: :utc_datetime)
    end

    create index(:notifications, [:organization_id, :type, :email_scheduled_at],
             where: "email_scheduling_enabled AND emailed_at IS NULL"
           )

    create index(:notification_email_deliveries, [:inserted_at], where: "delivered_at IS NULL")
  end
end

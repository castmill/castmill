defmodule Castmill.Repo.Migrations.CreateDeviceHistory do
  use Ecto.Migration

  def change do
    create table(:device_history_sync, primary_key: false) do
      add :device_id, references(:devices, type: :binary_id, on_delete: :delete_all),
        primary_key: true

      add :through, :bigint
    end

    create table(:device_history_days, primary_key: false) do
      add :device_id, references(:devices, type: :binary_id, on_delete: :delete_all),
        primary_key: true

      add :day_ms, :bigint, primary_key: true
      add :contacts, :binary, null: false, default: fragment("decode(repeat('00',180),'hex')")
      add :states, :binary, null: false, default: fragment("decode(repeat('00',1440),'hex')")
      add :boots, :map, null: false, default: %{}
    end

    create constraint(:device_history_days, :history_day_size,
             check: "octet_length(contacts) = 180 AND octet_length(states) = 1440"
           )

    create index(:device_history_days, [:day_ms])

    create table(:device_history_hours, primary_key: false) do
      add :device_id, references(:devices, type: :binary_id, on_delete: :delete_all),
        primary_key: true

      add :hour_ms, :bigint, primary_key: true
      add :samples, :binary, null: false
      add :detailed, :boolean, null: false
    end

    create index(:device_history_hours, [:hour_ms])

    create index(:device_history_hours, [:hour_ms],
             where: "detailed",
             name: :history_pending_compaction
           )
  end
end

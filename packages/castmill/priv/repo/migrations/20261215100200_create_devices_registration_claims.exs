defmodule Castmill.Repo.Migrations.CreateDevicesRegistrationClaims do
  use Ecto.Migration

  # Claimed registrations, kept for 10 minutes so a player that missed the
  # claim still gets its credentials (Castmill.Devices.DevicesRegistrationClaim),
  # and the time a recovery issued a device's token
  # (Castmill.Devices.complete_recovery/1).
  def change do
    create table(:devices_registration_claims, primary_key: false) do
      add :id, :uuid, primary_key: true
      add :hardware_id, :string, null: false
      add :pincode, :string, null: false
      add :secret_hash, :binary
      add :secret_bound_at, :utc_datetime
      add :claimed_at, :utc_datetime, null: false
      add :device_id, references(:devices, type: :uuid, on_delete: :delete_all), null: false
    end

    create index(:devices_registration_claims, [:hardware_id])
    create index(:devices_registration_claims, [:claimed_at])
    create index(:devices_registration_claims, [:device_id])

    alter table(:devices) do
      add :recovery_issued_at, :utc_datetime
    end
  end
end

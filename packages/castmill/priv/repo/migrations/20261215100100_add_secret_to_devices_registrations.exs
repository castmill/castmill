defmodule Castmill.Repo.Migrations.AddSecretToDevicesRegistrations do
  use Ecto.Migration

  # A pending registration gets an id and a secret that only the player that
  # asked for it knows (see "Registration, pincodes and recovery" in
  # agents/systems/CASTMILL-OS.md). Rows in flight get an id and no secret.
  def change do
    alter table(:devices_registrations) do
      add :id, :uuid, null: false, default: fragment("gen_random_uuid()")
      add :secret_hash, :binary
      add :secret_bound_at, :utc_datetime
    end

    create unique_index(:devices_registrations, [:id])
  end
end

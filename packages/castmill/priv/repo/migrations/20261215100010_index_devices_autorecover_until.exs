defmodule Castmill.Repo.Migrations.IndexDevicesAutorecoverUntil do
  use Ecto.Migration

  # Built without blocking writes to devices.
  @disable_ddl_transaction true
  @disable_migration_lock true

  # The sweep that closes recovery windows
  # (Castmill.Workers.RecoveryWindowSweep).
  def change do
    create_if_not_exists index(:devices, [:autorecover_until],
                           where: "autorecover_until IS NOT NULL",
                           concurrently: true
                         )
  end
end

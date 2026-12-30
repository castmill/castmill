defmodule Castmill.Repo.Migrations.AddDeviceHistorySensorLabels do
  use Ecto.Migration

  def change do
    alter table(:device_history_sync) do
      add :sensor_labels, :map
    end
  end
end

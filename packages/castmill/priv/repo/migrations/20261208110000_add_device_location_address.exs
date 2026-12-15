defmodule Castmill.Repo.Migrations.AddDeviceLocationAddress do
  use Ecto.Migration

  def change do
    alter table(:devices) do
      add :loc_address, :text
    end
  end
end

defmodule Castmill.Repo.Migrations.AddAppUpdateToAndromoteInstallations do
  use Ecto.Migration

  def change do
    alter table(:andromote_installations) do
      # The latest self-update request and its progress (see Castmill.Andromote).
      add(:app_update, :map)
    end
  end
end

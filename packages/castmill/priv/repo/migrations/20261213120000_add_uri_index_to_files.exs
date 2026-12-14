defmodule Castmill.Repo.Migrations.AddUriIndexToFiles do
  use Ecto.Migration

  # `Castmill.StorageCleanups` checks whether any file record still uses a
  # stored object (by uri) before deleting it, once per recorded file cleanup.
  def change do
    create(index(:files, [:uri]))
  end
end

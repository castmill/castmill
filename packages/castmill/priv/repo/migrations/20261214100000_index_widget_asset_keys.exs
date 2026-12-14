defmodule Castmill.Repo.Migrations.IndexWidgetAssetKeys do
  use Ecto.Migration

  # `Castmill.Widgets.Packages.release_assets/3` finds the kept versions and
  # drafts using a key with the array-overlap operator (`asset_keys && keys`).
  def change do
    create(index(:widget_drafts, [:asset_keys], using: :gin))
    create(index(:widget_packages, [:asset_keys], using: :gin))
  end
end

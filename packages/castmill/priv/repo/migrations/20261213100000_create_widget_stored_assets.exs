defmodule Castmill.Repo.Migrations.CreateWidgetStoredAssets do
  use Ecto.Migration

  # The widget designer assets an organization stored, one row per public
  # storage key, kept until the file is deleted (while a draft, a kept package
  # version or a saved playlist item uses it). Their sizes count toward the
  # organization's storage quota and its network's storage limit.
  def change do
    create table(:widget_stored_assets, primary_key: false) do
      add(:key, :string, primary_key: true, null: false)
      add(:size, :bigint, null: false)

      add(
        :organization_id,
        references(:organizations, type: :binary_id, on_delete: :delete_all),
        null: false
      )
    end

    create(index(:widget_stored_assets, [:organization_id]))
  end
end

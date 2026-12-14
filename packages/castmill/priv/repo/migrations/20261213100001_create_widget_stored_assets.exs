defmodule Castmill.Repo.Migrations.CreateWidgetStoredAssets do
  use Ecto.Migration

  # The widget designer assets an organization stored, one row per public
  # storage key, kept until the file is deleted (while a draft, a kept package
  # version or a saved playlist item uses it). Their sizes count toward the
  # organization's storage quota and its network's storage limit.
  #
  # This migration was first released as 20261213100000, a version that
  # castmill-saas also used for one of its own migrations in the same
  # schema_migrations table, so one of them was skipped. It has a version of
  # its own now and only creates what is missing, as databases that ran it
  # under the old version already have the table (possibly altered since).
  def up do
    create_if_not_exists table(:widget_stored_assets, primary_key: false) do
      add(:key, :string, primary_key: true, null: false)
      add(:size, :bigint, null: false)

      add(
        :organization_id,
        references(:organizations, type: :binary_id, on_delete: :delete_all),
        null: false
      )
    end

    create_if_not_exists(index(:widget_stored_assets, [:organization_id]))
  end

  # Keeps the table: it may have been created under the old version, which is
  # still recorded, and dropping it would delete the stored assets' accounting.
  # An unused table is harmless, and running up/0 again changes nothing.
  def down, do: :ok
end

defmodule Castmill.Repo.Migrations.KeepWidgetStoredAssetsOfDeletedOrganizations do
  use Ecto.Migration

  # A widget designer upload may outlive the organization that stored it (a
  # widget moved to network scope keeps using it), so its row is kept until the
  # file is released: the organization is cleared and the network recorded, so
  # the bytes still count toward the network's storage limit.
  def up do
    alter table(:widget_stored_assets) do
      add(:network_id, references(:networks, type: :binary_id, on_delete: :delete_all))
    end

    execute("""
    UPDATE widget_stored_assets a SET network_id = o.network_id
    FROM organizations o WHERE o.id = a.organization_id
    """)

    execute("ALTER TABLE widget_stored_assets ALTER COLUMN network_id SET NOT NULL")

    execute(
      "ALTER TABLE widget_stored_assets DROP CONSTRAINT widget_stored_assets_organization_id_fkey"
    )

    alter table(:widget_stored_assets) do
      modify(
        :organization_id,
        references(:organizations, type: :binary_id, on_delete: :nilify_all),
        null: true
      )
    end

    create(index(:widget_stored_assets, [:network_id]))
  end

  def down do
    drop(index(:widget_stored_assets, [:network_id]))
    execute("DELETE FROM widget_stored_assets WHERE organization_id IS NULL")

    execute(
      "ALTER TABLE widget_stored_assets DROP CONSTRAINT widget_stored_assets_organization_id_fkey"
    )

    alter table(:widget_stored_assets) do
      modify(
        :organization_id,
        references(:organizations, type: :binary_id, on_delete: :delete_all),
        null: false
      )

      remove(:network_id)
    end
  end
end

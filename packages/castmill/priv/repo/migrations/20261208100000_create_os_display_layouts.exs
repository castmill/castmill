defmodule Castmill.Repo.Migrations.CreateOsDisplayLayouts do
  use Ecto.Migration

  # Video walls on Castmill OS devices, set up from the dashboard
  # (castmill-os ADR-0013). A PC with several outputs runs one Castmill
  # device per output. A row is the walls one organization has on one PC.
  def change do
    create table(:os_display_layouts, primary_key: false) do
      add(:id, :uuid, primary_key: true)

      add(:organization_id, references(:organizations, type: :uuid, on_delete: :delete_all),
        null: false
      )

      # The PC: the machine ID its devices registered with
      # (devices.hardware_id is "<machine ID>-<output>").
      add(:host, :string, null: false)
      # Raised with every change; the PC ignores a revision that isn't newer.
      add(:revision, :bigint, null: false, default: 0)
      # [%{"grid" => "2x1", "outputs" => [...], "bezel" => [h, v]}]
      add(:walls, {:array, :map}, null: false, default: [])
      # Why the PC refused the revision: %{"revision" => ..., "error" => ...}
      add(:error, :map)

      timestamps()
    end

    create(unique_index(:os_display_layouts, [:organization_id, :host]))

    # One revision counter per PC, shared by the organizations on it: the PC
    # takes a layout only if its revision is newer than the last one.
    create table(:os_display_revisions, primary_key: false) do
      add(:host, :string, primary_key: true)
      add(:revision, :bigint, null: false)
    end

    alter table(:devices) do
      # Last displays:report from the device: the PC's outputs and walls.
      add(:displays_report, :map)
    end
  end
end

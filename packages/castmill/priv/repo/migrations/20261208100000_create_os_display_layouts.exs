defmodule Castmill.Repo.Migrations.CreateOsDisplayLayouts do
  use Ecto.Migration

  # Video walls on Castmill OS devices, set up from the dashboard
  # (castmill-os ADR-0013). A PC with several outputs runs one Castmill
  # device per output; its layout (which outputs form a wall) belongs to the
  # PC.
  def change do
    create table(:os_display_layouts, primary_key: false) do
      add(:id, :uuid, primary_key: true)
      # The PC: the machine ID its devices registered with
      # (devices.hardware_id is "<machine ID>-<output>").
      add(:host, :string, null: false)
      # Raised with every change; the PC ignores a revision that isn't newer.
      add(:revision, :bigint, null: false, default: 0)
      # [%{"grid" => "2x1", "outputs" => [...], "bezel" => [h, v]}]
      add(:walls, {:array, :map}, null: false, default: [])

      timestamps()
    end

    create(unique_index(:os_display_layouts, [:host]))

    alter table(:devices) do
      # Last displays:report from the device: the PC's outputs and walls.
      add(:displays_report, :map)
    end
  end
end

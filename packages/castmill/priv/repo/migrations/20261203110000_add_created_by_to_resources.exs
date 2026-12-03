defmodule Castmill.Repo.Migrations.AddCreatedByToResources do
  @moduledoc """
  Records which user created a media, playlist, channel or layout, or
  registered a device, so that the dashboard can show it. Existing resources
  have no creator. Deleting a user keeps their resources and clears the
  creator.

  The indexes keep that clearing (and any lookup by creator) from scanning
  whole tables. They are built concurrently so that large tables are not
  locked.
  """
  use Ecto.Migration

  @disable_ddl_transaction true
  @disable_migration_lock true

  @tables [:medias, :playlists, :channels, :layouts, :devices]

  def up do
    for table <- @tables do
      alter table(table) do
        add_if_not_exists(
          :created_by_id,
          references(:users, type: :uuid, on_delete: :nilify_all)
        )
      end

      create_if_not_exists(index(table, [:created_by_id], concurrently: true))
    end
  end

  def down do
    for table <- @tables do
      drop_if_exists(index(table, [:created_by_id], concurrently: true))

      alter table(table) do
        remove_if_exists(:created_by_id, :uuid)
      end
    end
  end
end

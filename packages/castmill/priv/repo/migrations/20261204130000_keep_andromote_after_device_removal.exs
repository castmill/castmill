defmodule Castmill.Repo.Migrations.KeepAndromoteAfterDeviceRemoval do
  @moduledoc """
  Keeps Andromote installations, sessions and audit events when their device
  is removed, so an unregistered device stays reachable by its last
  organization and its history is preserved. Sessions and events are keyed by
  installation and organization; `device_id` becomes optional.
  """
  use Ecto.Migration

  def up do
    alter table(:andromote_installations) do
      modify(:device_id, references(:devices, type: :binary_id, on_delete: :nilify_all),
        null: true,
        from: {references(:devices, type: :binary_id, on_delete: :delete_all), null: false}
      )

      add(
        :organization_id,
        references(:organizations, type: :binary_id, on_delete: :delete_all)
      )

      add(:hardware_id, :string)
      add(:device_name, :string)
      add(:unregistered_at, :utc_datetime)
    end

    alter table(:andromote_sessions) do
      modify(:device_id, references(:devices, type: :binary_id, on_delete: :nilify_all),
        null: true,
        from: {references(:devices, type: :binary_id, on_delete: :delete_all), null: false}
      )

      add(
        :installation_id,
        references(:andromote_installations, type: :binary_id, on_delete: :nilify_all)
      )

      add(
        :organization_id,
        references(:organizations, type: :binary_id, on_delete: :delete_all)
      )
    end

    alter table(:andromote_events) do
      modify(:device_id, references(:devices, type: :binary_id, on_delete: :nilify_all),
        null: true,
        from: {references(:devices, type: :binary_id, on_delete: :delete_all), null: false}
      )

      add(
        :installation_id,
        references(:andromote_installations, type: :binary_id, on_delete: :nilify_all)
      )

      add(
        :organization_id,
        references(:organizations, type: :binary_id, on_delete: :delete_all)
      )
    end

    flush()

    execute("""
    UPDATE andromote_installations i
    SET organization_id = d.organization_id, hardware_id = d.hardware_id, device_name = d.name
    FROM devices d WHERE d.id = i.device_id
    """)

    for table <- ["andromote_sessions", "andromote_events"] do
      execute("""
      UPDATE #{table} t
      SET installation_id = i.id, organization_id = i.organization_id
      FROM andromote_installations i WHERE i.device_id = t.device_id
      """)

      execute("""
      UPDATE #{table} t SET organization_id = d.organization_id
      FROM devices d WHERE t.organization_id IS NULL AND d.id = t.device_id
      """)
    end

    drop(index(:andromote_sessions, [:device_id], name: :andromote_sessions_one_open_per_device))

    create(
      unique_index(:andromote_sessions, [:installation_id],
        where: "status IN ('requested', 'active')",
        name: :andromote_sessions_one_open_per_installation
      )
    )

    create(index(:andromote_sessions, [:installation_id, :started_at]))
    create(index(:andromote_events, [:installation_id, :inserted_at]))
    create(index(:andromote_installations, [:organization_id, :unregistered_at]))
    create(index(:andromote_installations, [:hardware_id]))
  end

  def down do
    drop(index(:andromote_installations, [:hardware_id]))
    drop(index(:andromote_installations, [:organization_id, :unregistered_at]))
    drop(index(:andromote_events, [:installation_id, :inserted_at]))
    drop(index(:andromote_sessions, [:installation_id, :started_at]))

    drop(
      index(:andromote_sessions, [:installation_id],
        name: :andromote_sessions_one_open_per_installation
      )
    )

    # Records of removed devices cannot be kept with a required device_id.
    execute("DELETE FROM andromote_events WHERE device_id IS NULL")
    execute("DELETE FROM andromote_sessions WHERE device_id IS NULL")
    execute("DELETE FROM andromote_installations WHERE device_id IS NULL")

    create(
      unique_index(:andromote_sessions, [:device_id],
        where: "status IN ('requested', 'active')",
        name: :andromote_sessions_one_open_per_device
      )
    )

    for table <- [:andromote_events, :andromote_sessions] do
      alter table(table) do
        remove(:organization_id)
        remove(:installation_id)

        modify(:device_id, references(:devices, type: :binary_id, on_delete: :delete_all),
          null: false,
          from: {references(:devices, type: :binary_id, on_delete: :nilify_all), null: true}
        )
      end
    end

    alter table(:andromote_installations) do
      remove(:unregistered_at)
      remove(:device_name)
      remove(:hardware_id)
      remove(:organization_id)

      modify(:device_id, references(:devices, type: :binary_id, on_delete: :delete_all),
        null: false,
        from: {references(:devices, type: :binary_id, on_delete: :nilify_all), null: true}
      )
    end
  end
end

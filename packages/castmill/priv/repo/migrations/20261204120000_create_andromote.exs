defmodule Castmill.Repo.Migrations.CreateAndromote do
  use Ecto.Migration

  # Originally versioned 20261202120000, which collided with
  # add_emailed_at_to_notifications. Databases that ran it under the old
  # version already have these tables, so every step is idempotent.
  def change do
    create_if_not_exists table(:andromote_installations, primary_key: false) do
      add(:id, :binary_id, primary_key: true)

      add(:device_id, references(:devices, type: :binary_id, on_delete: :delete_all), null: false)

      # pending | active | revoked
      add(:status, :string, null: false, default: "pending")
      # player_token | approval
      add(:enrollment_method, :string)
      # SHA-256 hex digests; the raw values are only known to the device.
      add(:token_hash, :string)
      add(:enrollment_secret_hash, :string)
      add(:approved_by_user_id, references(:users, type: :binary_id, on_delete: :nilify_all))
      add(:approved_at, :utc_datetime)
      add(:app_version, :string)
      add(:agent_version, :string)
      add(:android_version, :string)
      add(:sdk_int, :integer)
      add(:model, :string)
      add(:root_mode, :string)
      add(:id_source, :string)
      add(:capabilities, :map, null: false, default: %{})
      add(:screen, :map, null: false, default: %{})
      add(:last_seen_at, :utc_datetime)
      add(:last_ip, :string)

      timestamps()
    end

    create_if_not_exists(unique_index(:andromote_installations, [:device_id]))
    create_if_not_exists(unique_index(:andromote_installations, [:token_hash]))

    create_if_not_exists table(:andromote_sessions, primary_key: false) do
      add(:id, :binary_id, primary_key: true)

      add(:device_id, references(:devices, type: :binary_id, on_delete: :delete_all), null: false)

      add(:user_id, references(:users, type: :binary_id, on_delete: :nilify_all))
      # requested | active | ended
      add(:status, :string, null: false, default: "requested")
      add(:end_reason, :string)
      add(:video, :map, null: false, default: %{})
      add(:client_ip, :string)
      # Bridge address (or boot id) of the web node that hosts the relay.
      add(:relay_node, :string)
      add(:relay_seen_at, :utc_datetime)
      add(:started_at, :utc_datetime)
      add(:ended_at, :utc_datetime)

      timestamps()
    end

    create_if_not_exists(index(:andromote_sessions, [:device_id, :status]))
    create_if_not_exists(index(:andromote_sessions, [:status, :inserted_at]))

    # At most one open (requested/active) session per device.
    create_if_not_exists(
      unique_index(:andromote_sessions, [:device_id],
        where: "status IN ('requested', 'active')",
        name: :andromote_sessions_one_open_per_device
      )
    )

    create_if_not_exists table(:andromote_events, primary_key: false) do
      add(:id, :binary_id, primary_key: true)

      add(:device_id, references(:devices, type: :binary_id, on_delete: :delete_all), null: false)

      add(:session_id, references(:andromote_sessions, type: :binary_id, on_delete: :nilify_all))
      add(:user_id, references(:users, type: :binary_id, on_delete: :nilify_all))
      add(:event_type, :string, null: false)
      add(:metadata, :map, null: false, default: %{})
      add(:ip, :string)

      timestamps(type: :utc_datetime_usec, updated_at: false)
    end

    create_if_not_exists(index(:andromote_events, [:device_id, :inserted_at]))
    create_if_not_exists(index(:andromote_events, [:session_id]))
  end
end

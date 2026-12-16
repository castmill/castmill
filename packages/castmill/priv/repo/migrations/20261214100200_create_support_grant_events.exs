defmodule Castmill.Repo.Migrations.CreateSupportGrantEvents do
  use Ecto.Migration

  # Append-only audit log of support grants. The trigger rejects UPDATE and
  # DELETE statements; changes made by foreign key actions (a grant deleted
  # with its network, an actor nilified when their account is deleted) run
  # one trigger level deeper and are allowed.
  def up do
    create table(:support_grant_events, primary_key: false) do
      add :id, :binary_id, primary_key: true

      add :grant_id, references(:support_grants, type: :binary_id, on_delete: :delete_all),
        null: false

      add :organization_id, references(:organizations, type: :uuid, on_delete: :nilify_all)
      add :actor_id, references(:users, type: :uuid, on_delete: :nilify_all)
      add :actor_name, :string
      add :actor_type, :string, null: false
      add :event, :string, null: false
      add :data, :map, null: false, default: %{}

      add :inserted_at, :utc_datetime_usec, null: false, default: fragment("now()")
    end

    create index(:support_grant_events, [:grant_id, :inserted_at])
    create index(:support_grant_events, [:organization_id, :inserted_at])

    execute("""
    CREATE OR REPLACE FUNCTION castmill_append_only() RETURNS trigger AS $$
    BEGIN
      IF pg_trigger_depth() > 1 THEN
        IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
        RETURN NEW;
      END IF;
      RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
    END;
    $$ LANGUAGE plpgsql
    """)

    execute("""
    CREATE TRIGGER support_grant_events_append_only
    BEFORE UPDATE OR DELETE ON support_grant_events
    FOR EACH ROW EXECUTE FUNCTION castmill_append_only()
    """)
  end

  def down do
    drop table(:support_grant_events)
    execute("DROP FUNCTION IF EXISTS castmill_append_only()")
  end
end

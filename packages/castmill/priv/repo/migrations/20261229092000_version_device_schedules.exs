defmodule Castmill.Repo.Migrations.VersionDeviceSchedules do
  use Ecto.Migration

  def up do
    create table(:device_schedule_history) do
      add :device_id, references(:devices, type: :uuid, on_delete: :delete_all), null: false
      add :effective_ms, :bigint, null: false
      add :timezone, :text
      add :schedule, :map
    end

    create index(:device_schedule_history, [:device_id, :effective_ms])

    # Capture every write path, including timezone changes not made by the editor.
    execute """
    CREATE FUNCTION record_device_schedule() RETURNS trigger AS $$
    BEGIN
      IF TG_OP = 'UPDATE' AND OLD.schedule IS NOT DISTINCT FROM NEW.schedule
         AND OLD.timezone IS NOT DISTINCT FROM NEW.timezone THEN RETURN NULL; END IF;
      INSERT INTO device_schedule_history(device_id, effective_ms, timezone, schedule)
      VALUES (NEW.id, floor(extract(epoch FROM clock_timestamp()) * 1000), NEW.timezone,
              CASE WHEN octet_length(NEW.schedule::text) <= 32768 THEN NEW.schedule END);

      DELETE FROM device_schedule_history WHERE id IN (
        SELECT id FROM (
          SELECT id, sum(pg_column_size(h)+48) OVER (ORDER BY id DESC) AS bytes
          FROM device_schedule_history h WHERE device_id = NEW.id
        ) sizes WHERE bytes > 65536
      );
      RETURN NULL;
    END;
    $$ LANGUAGE plpgsql
    """

    execute """
    CREATE TRIGGER device_schedule_version AFTER INSERT OR UPDATE OF schedule, timezone ON devices
    FOR EACH ROW EXECUTE FUNCTION record_device_schedule()
    """

    execute """
    INSERT INTO device_schedule_history(device_id, effective_ms, timezone, schedule)
    SELECT id, floor(extract(epoch FROM statement_timestamp()) * 1000), timezone, schedule
    FROM devices WHERE schedule IS NOT NULL AND octet_length(schedule::text) <= 32768
    """
  end

  def down do
    execute "DROP TRIGGER device_schedule_version ON devices"
    execute "DROP FUNCTION record_device_schedule()"
    drop table(:device_schedule_history)
  end
end

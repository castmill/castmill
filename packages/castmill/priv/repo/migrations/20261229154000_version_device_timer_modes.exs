defmodule Castmill.Repo.Migrations.VersionDeviceTimerModes do
  use Ecto.Migration

  def up do
    execute "ALTER TABLE devices ADD COLUMN timer_mode text"
    execute "ALTER TABLE device_schedule_history ADD COLUMN timer_mode text"
    install_trigger(true)

    # The first migration only seeded devices with a configured schedule.
    execute """
    INSERT INTO device_schedule_history(device_id, effective_ms, timezone, schedule)
    SELECT id, floor(extract(epoch FROM statement_timestamp()) * 1000), timezone, NULL
    FROM devices d WHERE schedule IS NULL AND NOT EXISTS
      (SELECT 1 FROM device_schedule_history h WHERE h.device_id = d.id)
    """
  end

  def down do
    install_trigger(false)
    execute "ALTER TABLE device_schedule_history DROP COLUMN timer_mode"
    execute "ALTER TABLE devices DROP COLUMN timer_mode"
  end

  defp install_trigger(with_mode) do
    column = if with_mode, do: ", timer_mode", else: ""
    value = if with_mode, do: ", NEW.timer_mode", else: ""

    predicate =
      if with_mode, do: "AND OLD.timer_mode IS NOT DISTINCT FROM NEW.timer_mode", else: ""

    execute "DROP TRIGGER device_schedule_version ON devices"

    execute """
    CREATE OR REPLACE FUNCTION record_device_schedule() RETURNS trigger AS $$
    BEGIN
      IF TG_OP = 'UPDATE' AND OLD.schedule IS NOT DISTINCT FROM NEW.schedule
         AND OLD.timezone IS NOT DISTINCT FROM NEW.timezone #{predicate} THEN RETURN NULL; END IF;
      INSERT INTO device_schedule_history(device_id, effective_ms, timezone, schedule#{column})
      VALUES (NEW.id, floor(extract(epoch FROM clock_timestamp()) * 1000), NEW.timezone,
              CASE WHEN NEW.schedule IS NULL OR octet_length(NEW.schedule::text) <= 32768
                   THEN NEW.schedule ELSE '{}'::jsonb END#{value});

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
    CREATE TRIGGER device_schedule_version AFTER INSERT OR UPDATE OF schedule, timezone#{column} ON devices
    FOR EACH ROW EXECUTE FUNCTION record_device_schedule()
    """
  end
end

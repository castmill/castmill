defmodule Castmill.Repo.Migrations.SeparateTimerTimezone do
  use Ecto.Migration

  def up do
    # NULL inherits the device timezone. An empty override means the player
    # reported an offset we cannot represent as an IANA zone.
    execute "ALTER TABLE devices ADD COLUMN timer_timezone_override text"

    execute """
    CREATE FUNCTION reset_timer_timezone_override() RETURNS trigger AS $$
    BEGIN
      NEW.timer_timezone_override := NULL;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql
    """

    execute """
    CREATE TRIGGER reset_timer_timezone BEFORE UPDATE OF timezone ON devices
    FOR EACH ROW WHEN (OLD.timezone IS DISTINCT FROM NEW.timezone)
    EXECUTE FUNCTION reset_timer_timezone_override()
    """

    install_trigger(true)
  end

  def down do
    execute "UPDATE devices SET timer_timezone_override = NULL WHERE timer_timezone_override IS NOT NULL"
    install_trigger(false)
    execute "DROP TRIGGER reset_timer_timezone ON devices"
    execute "DROP FUNCTION reset_timer_timezone_override()"
    execute "ALTER TABLE devices DROP COLUMN timer_timezone_override"
  end

  defp install_trigger(separate) do
    column = if separate, do: ", timer_timezone_override", else: ""

    predicate =
      if separate,
        do: "AND OLD.timer_timezone_override IS NOT DISTINCT FROM NEW.timer_timezone_override",
        else: ""

    zone =
      if separate,
        do: "NULLIF(COALESCE(NEW.timer_timezone_override, NEW.timezone), '')",
        else: "NEW.timezone"

    execute "DROP TRIGGER device_schedule_version ON devices"

    execute """
    CREATE OR REPLACE FUNCTION record_device_schedule() RETURNS trigger AS $$
    BEGIN
      IF TG_OP = 'UPDATE' AND OLD.schedule IS NOT DISTINCT FROM NEW.schedule
         AND OLD.timezone IS NOT DISTINCT FROM NEW.timezone
         AND OLD.timer_mode IS NOT DISTINCT FROM NEW.timer_mode
         #{predicate}
         THEN RETURN NULL; END IF;
      INSERT INTO device_schedule_history(device_id, effective_ms, timezone, schedule, timer_mode)
      VALUES (NEW.id, floor(extract(epoch FROM clock_timestamp()) * 1000), #{zone},
              CASE WHEN NEW.schedule IS NULL OR octet_length(NEW.schedule::text) <= 32768
                   THEN NEW.schedule ELSE '{}'::jsonb END, NEW.timer_mode);
      RETURN NULL;
    END;
    $$ LANGUAGE plpgsql
    """

    execute """
    CREATE TRIGGER device_schedule_version AFTER INSERT OR UPDATE OF schedule, timezone, timer_mode#{column} ON devices
    FOR EACH ROW EXECUTE FUNCTION record_device_schedule()
    """
  end
end

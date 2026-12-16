defmodule Castmill.Repo do
  use Ecto.Repo,
    otp_app: :castmill,
    adapter: Ecto.Adapters.Postgres

  @doc """
  The database clock (`statement_timestamp()`), to the second, as stored
  timestamps are. Use it for anything compared with timestamps the database
  judges (membership and grant expiry, `ended_at`), so a skewed app node
  clock cannot put one before or after the other.
  """
  def db_now do
    %{rows: [[now]]} = query!("SELECT statement_timestamp()")
    DateTime.truncate(now, :second)
  end

  @doc """
  Whether `expires_at` (`nil`: never) has passed by the database clock, read
  by this call. Call it after taking the locks a decision waits for, so the
  time spent waiting for them counts.
  """
  def expired?(nil), do: false
  def expired?(%DateTime{} = expires_at), do: DateTime.compare(db_now(), expires_at) != :lt

  @doc """
  SQL that takes the `tables` in `mode` all at once or not at all: it tries
  `LOCK TABLE ... NOWAIT` and, when any of them is taken, releases the ones
  it got and retries shortly (raising `lock_not_available` after `timeout`).

  A migration changing several tables runs it first. Taking them one by one,
  in any order, it could hold one while waiting for another that a
  transaction holds while waiting for the first (transactions touch the
  tables in different orders): a deadlock. Holding none while it waits, it
  can't be part of one.
  """
  def lock_tables_sql(tables, mode \\ "ACCESS EXCLUSIVE", timeout \\ "5 minutes") do
    names = tables |> Enum.map(&to_string/1) |> Enum.uniq() |> Enum.map_join(", ", &~s("#{&1}"))

    """
    DO $$
    DECLARE deadline timestamptz := clock_timestamp() + interval '#{timeout}';
    BEGIN
      LOOP
        BEGIN
          LOCK TABLE #{names} IN #{mode} MODE NOWAIT;
          RETURN;
        EXCEPTION WHEN lock_not_available THEN
          IF clock_timestamp() > deadline THEN RAISE; END IF;
          PERFORM pg_sleep(0.05 + random() * 0.05);
        END;
      END LOOP;
    END $$
    """
  end
end

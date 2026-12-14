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
end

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
end

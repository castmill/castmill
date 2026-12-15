defmodule Castmill.Repo.Migrations.CloseUnboundedDeviceRecoveryWindows do
  use Ecto.Migration

  # Batches, each in its own transaction, so a large devices table is not
  # locked for the whole update (players write their row all the time).
  @disable_ddl_transaction true

  @batch_size 5000

  # Devices used to be created with recovery allowed until 9999-12-31, and
  # any role that could edit a device could set a window, "forever"
  # included. Recovery windows are now opened only by an admin or device
  # manager, for at most 24 hours (Castmill.Devices.open_recovery_window/3);
  # none of the windows that exist was, so all are closed.
  def close_unbounded_sql do
    """
    UPDATE devices SET autorecover_until = NULL
    WHERE id IN (
      SELECT id FROM devices WHERE autorecover_until IS NOT NULL LIMIT #{@batch_size}
    )
    """
  end

  def up, do: close_in_batches()

  # A data fix: the closed windows are not reopened.
  def down, do: :ok

  defp close_in_batches do
    case repo().query!(close_unbounded_sql(), [], log: false) do
      %{num_rows: 0} -> :ok
      _ -> close_in_batches()
    end
  end
end

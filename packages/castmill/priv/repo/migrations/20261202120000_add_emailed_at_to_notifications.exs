defmodule Castmill.Repo.Migrations.AddEmailedAtToNotifications do
  @moduledoc """
  When an organization notification was emailed to its recipients
  (`Castmill.Notifications.Email`). Notifications that are only shown in the
  dashboard keep it empty.
  """
  use Ecto.Migration

  def change do
    alter table(:notifications) do
      add :emailed_at, :utc_datetime
    end
  end
end

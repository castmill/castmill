defmodule Castmill.Repo.Migrations.IndexChannelLookups do
  @moduledoc """
  Indexes the lookups by channel: a channel's schedule entries (what it plays
  now) and the devices that use a channel. Without them both scan the whole
  table. Built concurrently so that large tables are not locked.
  """
  use Ecto.Migration

  @disable_ddl_transaction true
  @disable_migration_lock true

  def change do
    create_if_not_exists index(:channel_entries, [:channel_id, :start], concurrently: true)
    create_if_not_exists index(:devices_channels, [:channel_id], concurrently: true)
  end
end

defmodule Castmill.Repo.Migrations.AddReservedUntilToMedias do
  use Ecto.Migration

  # Until when an upload reserves storage (`Castmill.Quotas.reserving_uploads/1`).
  # Only the upload and its transcoder set it, so other media edits (which bump
  # `updated_at`) cannot extend or bring back a reservation.
  def up do
    alter table(:medias) do
      add(:reserved_until, :utc_datetime)
    end

    execute("""
    UPDATE medias SET reserved_until = updated_at + interval '24 hours'
    WHERE status IN ('uploading', 'transcoding')
    """)
  end

  def down do
    alter table(:medias) do
      remove(:reserved_until)
    end
  end
end

defmodule Castmill.Repo.Migrations.AddUploadUriToMedias do
  use Ecto.Migration

  # Where an upload's input was staged for transcoding, so job recovery
  # (`Castmill.Workers.JobRecovery`) can queue it again. Set only by the server.
  def change do
    alter table(:medias) do
      add(:upload_uri, :text)
    end
  end
end

defmodule Castmill.Repo.Migrations.AddTokenHashToDeviceRegistrationClaims do
  use Ecto.Migration

  # Existing handoff rows receive NULL and fail the generation check closed.
  # They expire normally; backfilling from devices.token_hash could revive a
  # claim after credentials have already been rotated.
  def change do
    alter table(:devices_registration_claims) do
      add :token_hash, :string
    end
  end
end

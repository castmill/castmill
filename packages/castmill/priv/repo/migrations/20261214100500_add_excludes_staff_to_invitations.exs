defmodule Castmill.Repo.Migrations.AddExcludesStaffToInvitations do
  use Ecto.Migration

  # Whether network staff of the organization's network may not accept an
  # organization invitation (`Organizations.accept_invitation/2`): set on
  # the invitations network managers send from the network dashboard, as
  # they may not give staff a permanent membership (staff use support
  # access instead).
  def change do
    alter table(:organizations_invitations) do
      add :excludes_staff, :boolean, null: false, default: false
    end
  end
end

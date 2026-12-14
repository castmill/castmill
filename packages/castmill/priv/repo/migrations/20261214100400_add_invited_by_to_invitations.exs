defmodule Castmill.Repo.Migrations.AddInvitedByToInvitations do
  use Ecto.Migration

  # Who sent an organization or team invitation: its sender may not accept
  # it (an invitation gives access to someone else, see
  # `Organizations.accept_invitation/2` and `Teams.accept_invitation/2`).
  # Older invitations have none. A plain uuid, not a foreign key: writing an
  # invitation must not lock the sender's users row, which account deletion
  # locks before the sender's memberships (the invitation already holds
  # one). A deleted sender's id matches no account.
  def change do
    for table <- [:organizations_invitations, :invitations] do
      alter table(table) do
        add :invited_by_id, :uuid
      end
    end
  end
end

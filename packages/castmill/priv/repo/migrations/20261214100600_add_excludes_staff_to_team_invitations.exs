defmodule Castmill.Repo.Migrations.AddExcludesStaffToTeamInvitations do
  use Ecto.Migration

  # Whether network staff of the organization's network without a permanent
  # membership may not accept a team invitation (`Teams.accept_invitation/2`):
  # set on the invitations support members and network managers send, as they
  # may not give staff a standalone team membership (staff use support access
  # instead). Pending invitations such senders sent earlier are flagged too.
  def up do
    alter table(:invitations) do
      add :excludes_staff, :boolean, null: false, default: false
    end

    flush()

    execute("""
    UPDATE invitations AS i
    SET excludes_staff = true
    FROM teams AS t
    JOIN organizations AS o ON o.id = t.organization_id
    WHERE t.id = i.team_id
      AND i.status = 'invited'
      AND (i.expires_at IS NULL OR i.expires_at > now())
      AND i.invited_by_id IS NOT NULL
      AND (
        EXISTS (
          SELECT 1 FROM organizations_users AS ou
          WHERE ou.organization_id = t.organization_id
            AND ou.user_id = i.invited_by_id
            AND ou.support_grant_id IS NOT NULL
        )
        OR EXISTS (
          SELECT 1 FROM networks_users AS nu
          WHERE nu.network_id = o.network_id
            AND nu.user_id = i.invited_by_id
            AND nu.role = 'manager'
        )
      )
    """)
  end

  def down do
    alter table(:invitations) do
      remove :excludes_staff
    end
  end
end

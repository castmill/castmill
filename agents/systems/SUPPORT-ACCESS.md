# Support Access (time-limited staff access to organizations)

Network staff (network admins and **network managers**) can work inside a
customer's organization for a limited time, to onboard it or give support.
Issue: castmill/castmill#732. This document covers PR 1 (enforceable
time-limited access). PR 2 adds customer consent agreements, a "Get help"
request button and a request queue; PR 3 adds reminders and exports.

## Model

| Table | Purpose |
| --- | --- |
| `support_grants` | The audited, time-boxed grant. `status` is `requested` (PR 2), `active` or `ended`. Keeps snapshots (`organization_name`, `user_name`, `user_email`) so it survives deletion of the organization (FK nilified) or the user. |
| `support_grant_events` | Append-only audit log (`activated`, `extended`, `expired`, `left`, `revoked`, `converted`, `staff_removed`, `account_deleted`, `cancelled`, ...). A trigger rejects `UPDATE`/`DELETE`; foreign key actions (cascades, nilify) are allowed. |
| `organizations_users.support_grant_id` | While a grant is active it is materialized as a normal membership row with `support_grant_id` and a mandatory `expires_at` (CHECK constraint). Deleting the grant deletes the row. |

Constraints on `support_grants`: one active grant per (organization, user)
(partial unique index), an active grant has a user and an expiry, the role
is never `admin`.

Code: `Castmill.SupportAccess` (context), `SupportAccess.SupportGrant`,
`SupportAccess.SupportGrantEvent`, `SupportAccess.Notifier`,
`Castmill.Workers.SupportAccessExpiry`, `CastmillWeb.SupportAccessController`.

## Least privilege without a new role

A grant carries any organization role **except admin** (nor an addon role
whose permissions are admin's); the default is `:manager`, which has full
content, devices, channels, teams and automations. Every `is_admin?` check,
addon role check and billing check therefore denies support staff with no
extra code. Onboarding work that needs admin powers (inviting the
customer's users and choosing their admins) is done from the **network
dashboard's invite endpoint**, which managers may use only for organizations
where they hold an active grant or that they created as onboarding support.
The dashboard's compulsory first-run dialog for an organization created at
sign-up (`onboarding_completed: false`) is for its admins, who alone may
complete it: `Organizations.list_user_organizations/2` reports onboarding
pending only to admins, so support staff joining such an organization are
not blocked by a dialog they cannot complete.
Because an accepted invitation is a permanent membership, a manager may not
invite network staff (themselves included; `Networks.staff_email?/2`,
case-insensitive, 403 `staff_invitee`), and a manager's invite response has
no `token`: only the invitee gets the link, by email. Otherwise a manager
could invite an address and accept the link with their own account. Organization
invitations (dashboard members page and network dashboard) and team
invitations record their sender (`invited_by_id`, a nullable plain uuid with
no foreign key, see the lock order below), and `Organizations.accept_invitation/2`
and `Teams.accept_invitation/2` refuse it to its sender
(`{:error, :own_invitation}`), whatever the sender's email is by then: an
invitation gives access to someone else, so changing one's account email
to the invited address does not turn it into one's own access.
For the same reason a manager's invitation excludes network staff
(`excludes_staff`, set by `SupportAccess.onboard_invite_opts/3` for the
`:manager` role): `Organizations.accept_invitation/2` refuses it to anyone
who is an admin or manager of the organization's network
(`{:error, :staff_invitee}`, 403), whatever their account's email is now.
It reads the accepting user's role with `Networks.lock_network_role/2`
before the members lock (the global lock order below), so a promotion
waits for the acceptance or commits first and refuses it. Staff join with
support access or, as network admins, permanently (`Organizations.join/3`);
network admins' invitations do not exclude staff.
Organization and team invitations are accepted only by the account whose
current email is the one they were sent to (`Accounts.invitation_email?/2`,
case-insensitive; `{:error, :email_mismatch}`), as network invitations are.
Acceptance locks the user row `FOR SHARE` first (`Accounts.lock_user_email/1`),
and an email change (`Accounts.update_user/2`, `verify_email_token/2`)
locks the user row first (`Accounts.lock_user/1`), builds the change from
that row and deletes the pending organization and team invitations sent to
the email it replaces, in the same transaction; concurrent changes run one
after the other, each dropping the invitations of the email it actually
replaced. Revoking access deletes the team invitations sent
to the user's email at that time, so changing it before and back after the
revocation brings none back. Dashboard users change their email only
through verification of the new address (`PUT /dashboard/users/:id` ignores
`email`), so they can only drop invitations sent to a mailbox they control.
The verification token (`UserToken.build_email_change_token/2`) records the
new address and the email it was issued for (`"change:" <> email`): it sets
exactly that address, only while the account still has that email (checked
under the row lock, so of two links used at once the second is refused),
and a change ends the user's other pending change tokens. The emailed link
opens `/settings/verify-email?token=...` in the dashboard.
Team invitations follow the same rule: one sent by a support member (whose
membership comes from a support grant) or by a manager of the
organization's network is flagged `excludes_staff`
(`Teams.add_invitation_to_team/5`, which locks the sender's networks_users
row before their membership; network admins' invitations do not exclude
staff), and `Teams.accept_invitation/2` refuses it to network admins and
managers without an active permanent membership of the organization
(`{:error, :staff_invitee}`, 403). It locks their networks_users row
(`Networks.lock_network_role/2`), then their membership row, before the
invitation row. Ending a support grant ends only its holder's access, so a
standalone team membership given to other staff would outlive it; staff
with a permanent membership (e.g. of the operator's own organization) add
each other to teams. The migration adding the flag sets it on such senders'
pending invitations.

Other rules:

- A user who already has an active membership is refused
  (`{:error, :already_member}`): a grant never replaces or downgrades one.
- Only staff of the organization's own network can hold a grant, so a
  grant never adds someone from another network. `grant_in_transaction/3`
  reads the role with `Networks.lock_network_role/2` (`FOR SHARE` on the
  networks_users row), so a demotion or removal from the network waits for
  a grant being created (and then ends it) instead of racing it.
  `set_network_role/5` serializes on the network row with
  `FOR NO KEY UPDATE`, not `FOR UPDATE`: inserting the grant takes a
  foreign-key `KEY SHARE` lock on the network, which `FOR UPDATE` would
  block while the role change waits for the membership the grant holds
  (a deadlock).
- The network dashboard's create endpoint takes only `name` from managers.
  Admins may also pass `default_role`, `visibility_mode` and a parent
  (`organization_id`), which must be an organization of their network:
  members of a child organization reach what the parent shares with
  children.
- Support members don't count against the `users` quota and are never
  counted as admins. Account deletion ignores them when deciding whether an
  organization is left empty or without an admin.
- A support member's role cannot be changed (`update_role` returns
  `{:error, :support_member}`); "Make permanent" (`convert/4`) is the way
  to give them another role (admin included). It needs room in the quota.
- The dashboard's member role change (`PUT /dashboard/users/:id` with
  `access`) passes `actor_id:` to `Organizations.update_role/4`: under the
  members lock it locks the actor's membership row and requires them to
  still be an admin (`:forbidden`), and it only changes an active
  membership (`:not_found`), so a member removed or expired meanwhile is
  not added back. The target's membership row is locked `FOR UPDATE`
  after the actor's and only then checked by the database clock
  (`lock_membership_active_at/4` with `:update`): the expiry sweeper does
  not take the members lock but skips locked rows, so it cannot delete the
  membership between the check and the write (which would insert a new
  one without `expires_at`). After the write it checks again, by the
  database clock, that the actor's membership is still active
  (`Organizations.recheck_actor_active!/2`, `:forbidden`): a temporary
  admin's can expire while the change waits for the target's row. It
  checks only the expiry, so a self-demotion still succeeds. A role change only sets `role`, never
  `expires_at` or `support_grant_id`. Without `actor_id` (API, trusted
  callers) it still adds the user. The members page disables a row's role dropdown while its
  change is in flight.
- Blocking: organization blocking ignores support memberships
  (`SessionUtils.check_user_blocked_status/1` looks only at memberships
  without `support_grant_id`), so staff supporting a blocked organization
  keep the dashboard and can still join, help and leave it. Network staff
  (admins and managers) cannot be blocked: they are demoted to member
  first, which ends their grants. `Networks.block_user/4` locks the user's
  networks_users row (`FOR UPDATE`, as role changes do) and refuses
  (`:staff`) unless they are a member; `set_network_role/5` re-reads
  `blocked_at` under the same lock (`:blocked`), so a concurrent block and
  promotion never both commit. After a block the controller calls
  `SessionUtils.disconnect_user/1`: it disconnects `user_socket:<id>` and
  sends `:access_revoked` on `users:<id>`, which open Andromote viewer
  relays answer by re-authorizing (blocked users are refused there and at
  relay connect). `UserSocket.connect/3` refuses blocked users and members
  of blocked organizations, whose dashboard token is still valid.

## How expiry is guaranteed

1. **Read-time scope**: every read of `organizations_users` uses
   `OrganizationsUsers.active/1` (named binding) or the
   `OrganizationsUsers.active_membership?/1` macro (any binding;
   `require Castmill.Organizations.OrganizationsUsers`). It compares with
   the database clock, so access stops at `expires_at` even if no job runs.
2. **Guard test**: `test/castmill/organizations_users_scope_test.exs` fails
   when code in `lib/` reads the table without the scope. It parses each
   file and checks every statement (each expression of a function body,
   block or clause, with aliases resolved), so a read split across lines,
   piped or made through an alias is found, and the scope must be in the
   same statement. Queries that must see expired rows (writes, cleanups,
   account deletion judging all rows at one instant) carry a
   `# membership-scope: all (reason)` comment from three lines above the
   statement up to the read.
3. **Sweeper**: `Castmill.Workers.SupportAccessExpiry`, a BullMQ job on the
   `maintenance` queue every 60 s (scheduled at startup on worker nodes,
   like `FeedMediaCleanup`). `SupportAccess.sweep/0` ends due grants in
   batches of 200 with `FOR UPDATE SKIP LOCKED` (idempotent: only `active`
   rows are touched), deletes their memberships and team memberships,
   notifies, and also deletes expired memberships of time-limited
   invitations. Its lag only delays cleanup and notifications, never access.
4. **Live sessions**: ending a membership (support grant ended, `remove_user`,
   expired row swept, organization deleted) broadcasts
   `{:membership_ended, org_id}` on `users:<user_id>`. `NotificationsChannel`
   unsubscribes from `organization:<org_id>` and pushes `membership_ended`
   (`%{organization_id}`) unless the user has an active membership again
   (a late broadcast after a rejoin is ignored); a grant and an accepted
   invitation broadcast `{:membership_started, org_id}` (pushed as
   `membership_started`). Ending a
   grant broadcasts only when the user has no active membership left (they
   may have accepted an invitation after the grant expired and before the
   sweep, which replaced the support row).
5. **Live grants**: an expired grant stays `active` until the sweeper ends
   it, so every authorization read of grants (`active_grant/2`,
   `active_grants_by_organization/2` and so `can_onboard?/2` and
   `onboardable_organization_ids/2`) uses `SupportGrant.live/1` (active and
   `expires_at` after the database clock). Only cleanup judges by `status`
   alone. Granting again before the sweep ends the expired grant (`expired`
   event, notifications after commit) before inserting the new one.

Locking: writes lock the grant row (`FOR UPDATE`). `grant/3`, `convert/4`
and `Organizations.remove_user/3` also take the organization's members
advisory lock, and take it first, so no transaction waits for the members
lock while holding a grant. Ending a grant locks its membership row before
deleting it, so an invitation accepted meanwhile waits and its replacement
membership is never deleted; it takes that lock before reading `ended_at`.
Issuing a team invitation from the dashboard (`Teams.add_invitation_to_team/5`
with `invited_by:`) locks the inviter's membership row `FOR SHARE` and checks
their admin/manager role again under it (`Organizations.lock_role_in?/3`), so
no invitation is issued after their access ended or their role changed, and
one issued while the grant ends commits before `ended_at` and is revoked with
it. After writing the invitation it calls
`Organizations.lock_membership_active_at/4` (membership still active by the
database clock and lasting past the invitation's `inserted_at`) and rolls
back otherwise, so time passing between the check and the insert cannot
leave an invitation outside the revoked window. That helper is the shared
"lock the caller's membership, then check it" step: it locks the row first
and checks it in a later statement, so the database clock is read after any
wait for the lock. Creating a team from the dashboard (`Teams.create_team/3`
with `authorize: true`, every caller but root) re-runs the dashboard's
`teams:create` check for the creator once the team and the creator's team
membership are written (`Organizations.lock_access?/4`: the membership row
is locked, last as in the lock order, then `has_access/4`, so parent-org
members and explicit grants still pass), so a creator whose access ended
meanwhile creates nothing, and a removal that starts later waits and
deletes the new team membership. Only a creator with a membership of the
team's organization stays in the team as its admin (the team membership is
deleted again otherwise): access through a parent organization or an
explicit grant is not removed with the organization's memberships, so a
team membership derived from it would outlive it. Team invitations and memberships
(`OrganizationsUsers` timestamps autogenerate with `Repo.db_now/0`) are
stamped with the database clock, as `ended_at`, membership expiry and the
window cleanup revokes are, so a skewed app node clock cannot move one
outside the other. Network staff inviting to an organization pass
`SupportAccess.onboard_invite_opts/3` (with the network role the
controller authorized them with) to `Organizations.invite_user/5`: its
`:before_lock` locks the staff networks_users row `FOR SHARE` before the
members lock (the global order below), and its `:authorize` runs
`SupportAccess.lock_can_onboard?/4` once the invitation is written, locking
the support membership of a manager onboarding through a grant via the same
helper, so a demotion or the grant's end either refuses the invitation or
waits for it. It also refuses a network role other than the one the
controller checked (e.g. an admin demoted to manager while waiting for the
lock), since the invitee and token rules followed from that role.
Deleting an invitation from the network dashboard
(`Organizations.delete_invitation_for_network/3`) takes the same options
(`SupportAccess.onboard_opts/3`, which `onboard_invite_opts/3` builds on):
networks_users row, members lock, organization row (`FOR KEY SHARE`), then
the invitation row (`FOR UPDATE`), and `lock_can_onboard?/4` once it is
deleted, so a grant revoked or a role removed meanwhile refuses the deletion
(`:forbidden`) or waits for it.
Joining an organization and creating one from the network dashboard go
through `SupportAccess.staff_join/5` the same way: it locks the caller's
networks_users row `FOR SHARE` first, refuses (`:not_admin`) a role other
than the one the controller checked, then creates the organization (with
its admin-only attributes) and adds the permanent admin membership
(admins only) or the support grant under that lock.
The dashboard's extend, convert and end calls (`SupportAccessController`)
pass `authorize: true` to `extend/4`, `convert/4` and `end_grant/4`: inside
the write's transaction they lock the caller's networks_users row `FOR SHARE`
and the members lock before the grant, then the caller's organizations_users
row `FOR SHARE` (`Organizations.lock_membership/3`) after it, and run
`authorize/3` again (`:forbidden` rolls back), so a caller demoted while the
write waits for its locks cannot still convert, extend or end the grant.
`Organizations.remove_user/3` with an `:actor_id` takes the same locks
(`SupportAccess.lock_actor/3` in place of the members lock, then
`end_grant_in_transaction/4` with `authorize: true`) when it removes a
support member.
`extend/4` and `convert/4` call
`Organizations.broadcast_membership_changed/2` after commit, as role updates
do, so open Andromote relays check access and deadline again. Relays check
them again on `membership_started` too (a grant, an accepted time-limited
invitation): a viewer connected through access without an expiry (e.g. an
explicit `devices:remote_access` grant) who then gets a temporary
membership is limited by its expiry from then on, as `has_access/4` is. The relay
(`CastmillWeb.AndromoteRelaySocket`) reads the deadline together with the
database clock and keeps the remaining time as a deadline on the node's
monotonic clock, which both its expiry timer and its per-frame check use,
so node clock skew neither extends nor shortens remote access. `convert/4` requires the active membership's
`support_grant_id` to be the grant's (`:not_active` otherwise), so an
expired grant whose membership an invitation replaced converts nothing.
`extend/4` and `convert/4` lock that membership row `FOR UPDATE` before
checking it (`lock_membership_active_at/4` with `:update`) and read the
database clock after the lock, so a transaction holding the row (a team
invitation from the member) cannot make them wait past the grant's end and
then extend an expired grant or make an expired membership permanent.

Global lock order: user row (`FOR SHARE` for invitation acceptance; an
email change updates it before deleting invitations; blocking
(`Networks.block_user/4`) and deleting (`Accounts.delete_user/1`) the user
lock it `FOR NO KEY UPDATE` first, `Accounts.lock_user/1`, so they and an
acceptance that excludes staff never wait for each other's networks_users
and user rows in opposite orders) → network row
(`FOR NO KEY UPDATE`, role changes only) →
networks_users rows (several in row id order; a role change locks the
actor's `FOR SHARE` and re-checks it is an admin, and the target's
`FOR UPDATE`) → organization members advisory lock (also taken first by
team creation with `authorize: true`) → grant rows →
organization hierarchy advisory lock (`"organization-hierarchy"`, taken only
by `update_organization/2` when it sets a parent, so parent changes run one
at a time: two organizations moved under each other cannot deadlock in the
parent foreign-key check, and the loop check sees a settled chain) →
organization row (`FOR KEY SHARE`, `Organizations.lock_organization_key/1`,
for grant creation, permanent joins and invitation acceptance and
deletion; `FOR UPDATE` for deletion and updates) →
organizations_invitations and organizations_users rows (the actor's and the
member's, the actor's first, as in `update_role/4`; checks of a row come
after its lock; the sweeper takes no members lock: its expired-membership
sweep takes these rows with `SKIP LOCKED` and never waits for them, while
its grant sweep skips locked grant rows but then waits for each grant's
organizations_users row in `close!/4`) → team row (`FOR KEY SHARE`, also
taken by a foreign key from a team invitation or membership written for
it; `Teams.delete_team/1` deletes it, locking it before its cascade) →
team invitation and team membership rows (`Teams.accept_invitation/2`
locks the team before marking its invitation accepted, so it never holds
the invitation while waiting for a team being deleted). The organization-row step
binds writers that hold no grant row: one that holds a grant row
(`close!/4`, used by the sweeper, `end_grant/3`, `close_user_grants/3` and
deletion) may lock that grant's organizations_users row before its audit
event takes the organization `KEY SHARE`, because deletion locks grant rows
before the organization row, so no deletion can hold the organization while
waiting for that grant. A role change to `:member` and
`remove_user_from_network/2` end the user's grants in the network
(`SupportAccess.close_user_grants/3` with `:network_id`) in the same
transaction, while holding the networks_users row `FOR UPDATE`, and notify
after commit; so a demoted user never keeps organization access, and a
re-promotion followed by a new grant cannot be ended by a stale cleanup.
`Accounts.delete_user/1` follows the same order: it locks the user row
(`FOR NO KEY UPDATE`), then all of the
user's networks_users rows (`Networks.lock_user_networks/1`), then the
members locks of their organizations, then ends their grants, so a demotion
or removal racing the deletion waits on the networks_users row instead of
deadlocking on a grant. The deletion's `DELETE FROM users` locks the users
row before its cascade reaches the user's organizations_users rows, so
nothing that holds one of those rows may then take a `KEY SHARE` lock on a
users row (a foreign key to `users` written in that transaction): a team
invitation holds its sender's membership row while writing the invitation,
which is why `invited_by_id` is not a foreign key, and team creation writes
the creator's `teams_users` row (a foreign key to `users`) before it locks
their organizations_users row. So: users row (`KEY SHARE` from a foreign
key, or the deletion's row lock) → organizations_users rows. Ending a
support member's grants locks their support membership rows before that
`DELETE FROM users`, so team creation with `authorize: true` takes the
organization's members advisory lock first (before its writes, as other
membership writers do) and waits for a deletion holding it instead of
holding the users row while it waits for that membership. The deletion
locks the users row in a mode that conflicts with `KEY SHARE` only at its
`DELETE`, after the organization rows of the organizations it removes with
the user: organization-scoped writes (a resource with `created_by_id`, a
team and its membership) take the organization `KEY SHARE` before the users
`KEY SHARE` without the members lock, so the deletion's first lock on the
users row is `FOR NO KEY UPDATE`, which foreign keys do not wait for.

Grant writers insert an audit event that references the organization (a
foreign-key `KEY SHARE` lock on its row) while holding the grant, so
organization deletion (`Organizations.remove_organization/1`) locks the
organization's feeds and active grants (`SupportAccess.lock_organization_grants/1`)
before the organization row (`FOR UPDATE`): grant rows → organization row.
Grant creation (`grant_in_transaction/3`) locks the user's active grants in
the organization, then the organization row (`FOR KEY SHARE`), and only then
deletes an expired membership and inserts the grant, so it never holds a
membership row while waiting for an organization being deleted.
`Organizations.accept_invitation/2` (after the accepting user's
networks_users row, for an invitation that excludes staff) likewise locks
the organization row after the members lock and before the invitation row, and
`Organizations.join/3` (a permanent join, which may replace an expired,
unswept support membership) before that membership, as deletion's
cascade reaches the invitation and membership rows only after it locks the
organization.
A grant or feed created meanwhile makes the deletion start again
(`:contents_changed`, retried) instead of waiting for it while holding the
organization.

An organization's network is set when it is created and never changes:
`Organization.changeset/2`, which every writer uses
(`Organizations.update_organization/2`, the trusted API and the root
LiveView), refuses a `network_id` change and a parent organization in
another network (also on creation). Access held in a parent reaches its
sub-organizations, so this keeps support access and network staff within
one network, and an organization struct loaded earlier always has its
current network.

Network deletion (`Networks.delete_network/1`) cascades to the network's
memberships, grants and organizations, and fits both this order and the
widget/quota order (agents/systems/QUOTAS.md, WIDGET-AUTHORING.md): it takes
the network's organization-set lock (exclusive), then the network row
`FOR NO KEY UPDATE` (as role changes do; it does not conflict with the
`KEY SHARE` of writers that lock organizations before referencing the
network), its networks_users rows (id order), the organizations' feeds,
their active grants (`SupportAccess.lock_organization_grants/1`), the
organization rows (id order) and only then the network `FOR UPDATE`. A grant,
feed or organization added meanwhile makes it start again
(`:organizations_changed`, retried).

## Ending a grant

`SupportAccess.end_grant(grant, reason, actor_id)` never goes through
`Organizations.remove_user/3`, so the last-organization and last-admin rules
don't apply. `remove_user/3` (and so the existing "Leave" and "Remove member"
routes) routes support members (chosen from the current membership's
`support_grant_id`, under the members lock, so an expired one is included
and a stale grant whose membership was replaced is not) to it (`left` for the user themself,
`revoked` otherwise) and applies `SupportAccess.authorize(grant, actor,
:end)` first, so the members routes follow the same rules as
`DELETE /support-access/grants/:id` (403 `forbidden`; a time-limited admin
may not revoke). Trusted callers that pass no `:actor_id` (the admin
LiveView) revoke without the check. Grants also end when:

- the user stops being network staff (`Networks.set_network_role/5` to
  `:member`) or leaves the network (`remove_user_from_network/2`):
  `staff_removed`, in the same transaction as the change;
- the user's account is deleted: `account_deleted`;
- the organization is deleted: `cancelled` (the grant is kept with its
  snapshots, `organization_id` becomes NULL).

`Organizations.delete_membership/3` is the shared helper that deletes a
membership with its team memberships and explicit access grants. Ending a
grant passes `revoke_team_invitations_sent: {starts_at, min(expires_at,
ended_at)}`; every other removal (`remove_user/3`, the sweeper, and a grant
or an invitation replacing an expired membership) passes `:membership`, the
window from the membership's `inserted_at` until it expired (or now). It
then also deletes the pending team invitations of the organization
addressed to the user (by email, case-insensitive) that were sent while
they had access; invitations sent before the access started or after it
expired are kept. Team invitations can be accepted without an organization
membership (team-only access), which is why they are revoked rather than
gated on one. With a revoke window the helper locks the membership row
before the invitations, the order the sweeper uses (it locks expired
memberships first), so concurrent removals of one membership cannot
deadlock. Organization
invitations are never touched: a member cannot be invited to the
organization, and accepting one locks the invitation before the membership,
the opposite of ending a grant. Team invitations go before the team
memberships, and `Teams.accept_invitation/2` marks a pending, unexpired
invitation accepted (locking its row) before adding the team membership, so
an acceptance racing the end either finds its invitation gone or has its
team membership deleted afterwards. A team invitation is accepted once only.

## Who may do what

| Action | Who |
| --- | --- |
| Create a grant | Network staff, from the network dashboard (create or join an organization) |
| View (`GET support-access`) | Members of the organization, network admins |
| Extend | Permanent organization admins; network admins only while the organization has no permanent admin |
| End | The grantee (leave), permanent organization admins, network admins |
| Make permanent | Permanent organization admins |

A *permanent admin* is an admin membership with no `expires_at` and no
`support_grant_id` (`Organizations.permanent_admin?/2`).

### Credentials that outlive access

Time-limited access (a support grant or a time-limited invitation) may not
create credentials that authenticate without the user and would outlive
their access. `Organizations.access_duration/3` locks the user's
membership rows of the organization and the organizations above it
(`FOR SHARE`, expired or not), then runs the access check it is given and
reads the membership the access comes from (the organization's or the
closest one above it) by the database clock: `:temporary` with an expiry,
`:none` when unauthorized or when that membership has expired or is gone
(never taken for permanent), `:permanent` without an expiry or without any
membership in the hierarchy (explicit grants, which do not expire). Only
`:permanent` may create them: the controller's access check refuses others
with 403, and `Organizations.create_credential/4` writes the credential and
runs the same check again in that transaction, after the write (the
organizations_users rows last, as in the lock order), rolling back with
`{:error, :forbidden}` (403), so access ending between the two checks
creates nothing. This covers feed tokens (`FeedController.create_token`) and agent credentials
(`AgentController.create` and `rotate_credentials`; agents are admin-only,
so this applies to time-limited admins). Support staff keep managing
feeds, listing and revoking tokens, and agents they may see; a permanent
member creates the credential. Nothing is revoked when access ends, as no
such credential can be created under it. Other things support staff create
are organization resources the customer sees and manages, not personal
credentials: widget integration settings and organization invitations
(onboarding, see above). Registered devices are an accepted exception:
registering devices is a core onboarding task, so support staff with
`devices:create` may register any player they control, including one they
run themselves, and that player keeps its device token (and the content it
is sent) after the grant ends. The device is listed in the organization's
devices, so organization admins should review the devices registered during
support access and remove any they do not recognise; removing a device
ends its token. User access tokens, Andromote relay
tokens and dashboard sessions check the user's membership on every use.
Any new credential that authenticates without its creator must apply the
same check.

Durations: default 14 days, max 30 (`SupportAccess.limits/1`), never above
90. Requested days are clamped. An extension adds days to the current end,
capped at `max_days` from now. Per-network settings arrive in PR 2.

## Network roles

`networks_users.role` is `:admin | :manager | :member` (a string column, no
migration needed). `Networks.network_role/2`, `is_network_staff?/2`,
`list_network_staff/1` and `set_network_role/5` (actor must be an admin; a
network keeps one admin; admins can't change their own role).
`promote_to_network_admin` and `demote_from_network_admin` wrap it.
`SessionUtils.is_network_admin?` stays admin-only.

Network managers may use, in `NetworkDashboardController`
(`get_staff_network_id/1`): `GET /network/admin-status`,
`GET /network/organizations`, `POST /network/organizations` (always timed),
`POST /network/organizations/:id/join` (always timed),
`GET /network/roles` (the role catalog, `Role.catalog/0`: core and addon
roles, also served as `addon_roles` by the permissions endpoint) and, for organizations
they may onboard, `POST /network/organizations/:id/invitations`,
`GET /network/invitations` (filtered) and `DELETE /network/invitations/:id`.
Everything else is admin-only.

## API

Organization side (`/dashboard/organizations/:organization_id`):

- `GET /support-access` → `{active: [grant], history: [grant], limits:
  {default_days, max_days}, permissions: {extend, end, convert}}`.
- `PATCH /support-access/grants/:id` with `{days}` (extend) or
  `{convert: role}` → `{data: grant}`. Errors: 403 `forbidden`,
  403 `quota_exceeded`, 404 `not_found`, 409 `not_active`,
  409 `limit_reached`, 422 `invalid_role`, 422 `days_or_convert_required`.
- `DELETE /support-access/grants/:id` → `{data: grant}` (left or revoked).
- `GET /permissions` adds `support_access: {grant_id, expires_at, origin} | nil`.
- `GET /members` rows add `support` (bool) and `support_grant_id`.

Network side (`/dashboard/network`):

- `GET /admin-status` adds `role` (`"admin"`/`"manager"`); managers get
  `is_admin: false` with their `network_id` and `access: "manager"`.
- `GET /organizations` rows add `support_access` (the caller's active grant
  or null) and `can_onboard`.
- `POST /organizations` takes `support_days`; managers always get a timed
  join (default days when missing), admins get timed with `support_days`,
  permanent with `join: true`, none otherwise. The response adds
  `support_access`.
- `POST /organizations/:id/join` takes `days`; managers are always timed;
  an admin without `days` joins permanently (backward compatible).
- `PUT /users/:user_id/role` with `{role: admin | manager | member}`
  (admin-only). `GET /users` rows have `role` admin/manager/member.

Grant JSON: `id, organization_id, organization_name, network_id, user_id,
user_name, user_email, role, origin (onboarding | network_join |
customer_request), status, starts_at, expires_at, ended_at, end_reason,
granted_by_id, ended_by_id, message, inserted_at, updated_at`.

## Notifications

Types `support_access_granted`, `support_access_extended` and
`support_access_ended` (`metadata.reason`) are `:security` level: in-app for
the organization and emailed to its admins (`Notifications.Email`). The
support person also gets an in-app notification (`...titleSelf` /
`...descriptionSelf` keys) and a direct email when someone else extended or
ended their access. The organization notification then lists them in
`metadata.excluded_user_ids`, so a support person who is still a member
(after an extension or a conversion) gets one notification and one email
per event, not two. Translation keys:
`organizations.notifications.types.supportAccess{Granted,Extended,Ended}.{title,description,titleSelf,descriptionSelf}`.
Metadata: `grant_id, organization_id, organization_name, user_name,
user_email, role, origin, expires_at, reason`.

The dashboard formats `metadata.expires_at` in the user's locale before
interpolating it (`notification-dialog.tsx`).

## Dashboard

Code lives in `packages/dashboard/src`:

- **Network role.** `store.network.role` (`admin | manager | member`) comes
  from `GET /network/admin-status`; `store.network.isAdmin` is derived from
  it. Use `isNetworkStaff()` (`utils/network-staff.ts`) for "admin or
  manager". Managers see a single Network link (to `/network/organizations`)
  in the side panel; `NetworkProvider managerAccess` opens a page to them
  without loading the admin-only settings and stats, and other network pages
  redirect them to Organizations. `RootRedirect` sends staff without
  organizations to `/network/organizations`.
- **Network → Organizations.** The create form has a "Your access" picker:
  support access for 1/3/7/14/30 days (default 14, `utils/support-access.ts`)
  and, for admins only, "No access" or "Permanent administrator" (behind a
  confirm). Rows offer "Join temporarily" (duration modal), "Join
  permanently" (admins, confirm), and "Invite user" when the row's
  `can_onboard` is true (admins always). Block, delete and integration
  settings are admin-only. The caller's own grant shows as a `SupportBadge`
  ("Support until {date}") in the table and on phone cards. Admins also get
  a "Support access" action that opens `SupportGrantsModal`
  (`components/support-access/`): every active grant of the organization
  with Extend / End access per `GET /support-access` `permissions`, so they
  can manage other staff's grants without joining the organization.
- **Network → Users.** "Change network role" opens a modal with
  member/manager/admin (blocked users: member only) and calls
  `PUT /network/users/:id/role`. The invite modal
  (`pages/network/network-invite-modal.tsx`, shared with Organizations)
  offers every core and addon role (`utils/organization-roles.ts`), the
  addon roles loaded from `GET /network/roles` so staff without any
  organization membership can invite with them.
- **Organization → Members.** Support rows show their fixed role with a
  `SupportBadge`; the role is not editable and "Remove" is replaced by
  "Extend", "Make permanent" and "End access", shown per
  `GET /support-access` `permissions`. The support person leaves with the
  usual Leave button (no "last organization deletes your account" warning).
- **Banner.** `SupportAccessBanner` (in the dashboard layout, organization
  routes only) tells the support person until when their access lasts, from
  `permissions.support_access`, with a Leave action. The design's
  informational banner for customer admins ("support staff have access
  until ...") is deferred to PR 2 (it fits the consent and request UI);
  in PR 1 customer admins see support members by their badge in Members,
  and get notifications and emails.
- **Extend form.** `SupportExtendForm` is shared by Members and
  `SupportGrantsModal`.
- **Live updates.** The notification bell's channel handles
  `membership_ended` (drop the organization; `ProtectedRoute` then leaves its
  URL), `membership_started` (reload the organizations) and
  `membership_changed` (a role or expiry change: `refreshOrganizationAccess`),
  through `utils/organization-membership.ts`. `NotificationsChannel` pushes
  `membership_changed` for the `{:membership_changed, org_id}` broadcasts of
  `update_role`, `extend/4` and `convert/4`. Events sent before the channel
  subscribes are lost: those sent while the dashboard loads its access over
  HTTP and before the first join, and those sent while the socket is
  disconnected. So every join of the channel, the first one and every
  rejoin (Phoenix re-runs the join's `ok` hook), calls
  `refreshOrganizationAccess()` without an organization: it reloads the
  organizations and the selected organization's permissions. The server
  side needs no resync: a join is a new channel process that subscribes to
  the user's active organizations.
- **Network role.** `utils/network-staff.ts` `loadNetworkStatus()` loads the
  user's network role into `store.network` once per sign-in
  (`resetSession()` clears it with the organizations). `Networks`
  broadcasts `{:network_role_changed, network_id}` to `users:<id>` after
  `set_network_role` and `remove_user_from_network` commit;
  `NotificationsChannel` pushes `network_role_changed` and the bell calls
  `loadNetworkStatus({ refresh: true })`, as every channel join does. The
  server checks the role on every request, so this only updates the UI.
- **Organization dialogs.** Dialogs that act on an organization (remove a
  member, leave, delete) pin it with `useOrganizationConfirmation` when they
  open: deleting an organization ends the deleter's membership, and its
  `membership_ended` push (which moves the selection) usually arrives before
  the HTTP response.
- **Organization list writes.** Every write of a fetched organization list
  goes through `reloadOrganizations()` (ProtectedRoute's initial load, which
  passes a selection function; leave, banner Leave and delete, through
  `reloadAfterLeaving()`). It applies only the newest reload, refetches
  when an organization was dropped meanwhile, and ignores answers for a
  sign-in session that has ended (`getAuthSession()`); a superseded call
  resolves with the newer call's list. `resetSession()` clears
  `store.organizations`.
- **After leaving or deleting.** Requests that end the user's own
  membership pin the session (`pinAuthSession()`) before the request and
  do nothing (no toast, drop or navigation) once it changed. They then call
  `reloadAfterLeaving()`, which reloads instead of dropping so the server's
  current memberships win (access granted again before the response stays
  listed); it drops the organization only when the reload fails. Only the
  role-checked `membership_ended` push drops without reloading.
- **Members page loads.** The page stays mounted when the organization
  changes, so the members, users quota and support loaders each keep only
  their latest response for the current organization (`useDialogSession`
  keyed on the organization id) and reset when it changes.
- **Network → Users (role dialog).** The role dialog uses
  `useDialogSession`, so a late response does not close a dialog opened
  since; Block is hidden for network staff.
- **Access-removal confirmations** (banner Leave, member Remove, End
  access, leave warning) use `useOrganizationConfirmation`: opening pins
  the organization (id + name), so a membership notification or reconnect
  refresh that changes the selection cannot retarget the message or the
  request. The dialog closes if that organization leaves the user's list.
- i18n: `organization.supportAccess.*`, `network.organizations.joinTemporary*`
  / `joinPermanent*`, `network.users.roles.*`, `network.users.changeRole*`.

- **Network organizations list.** `NetworkDashboardController` serializes every organization through one `organization_to_json/1`, which always includes `blocked_at` and `blocked_reason`, so list, show, create, block and unblock return the same shape and a reload never shows a blocked organization as active.

## Verification

How this feature is checked, so review questions are answered here rather than in PR comments:

- **Concurrency.** The global lock order above is the contract; every change to a locking path updates it. Locking tests open real, separate database sessions through `Castmill.LockingHelpers` (`session_async/1`, `await_waiting/1`), wait for their own sessions' backend pids to block, and fail with a deadlock if two paths take locks in opposite orders: `support_access_locking_test.exs`, `invitation_user_locking_test.exs`, `organizations_invitation_locking_test.exs`, `organization_deletion_locking_test.exs`, `organization_hierarchy_locking_test.exs`, `network_deletion_locking_test.exs`.
- **Expiry.** Time checks after a lock use the database clock (`Repo.db_now/0`, `Repo.expired?/1`); tests expire memberships by that clock, including while a request waits for a lock.
- **Membership reads.** `organizations_users_scope_test.exs` parses `lib/` and fails on any read of the membership table that doesn't use the expiry-aware scope or carry a `membership-scope: all` marker.
- **Migrations** (`20261214100100` to `20261214100600`) were rolled back and migrated again on the test database with no errors. The `organizations_users` constraint and index are created without `CONCURRENTLY`, which is acceptable at current table sizes; a large installation should apply them in a maintenance window.
- **Reviews** are done by adversarial review agents (security, locking, migrations), not by a manual sign-off; their findings become fixes and tests.

## Addons and castmill-saas

Code outside this repository that reads `organizations_users` directly is
not covered by the guard test and must apply `OrganizationsUsers.active/1`
(or use `Organizations.get_user_role/2`). castmill-saas billing does
(`castmill_billing/controller.ex` and `castmill_billing.ex`); because a
grant's role is never admin this is defense in depth, but an expired,
not-yet-swept admin membership of a time-limited invitation would otherwise
still pass its check.

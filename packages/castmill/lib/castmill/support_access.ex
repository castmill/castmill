defmodule Castmill.SupportAccess do
  @moduledoc """
  Time-limited access of network staff (network admins and managers) to a
  customer's organization, for onboarding and support. See
  `agents/systems/SUPPORT-ACCESS.md`.

  A `SupportGrant` is the audited record. While it is active it is
  materialized as an organizations_users row with `support_grant_id` and a
  mandatory `expires_at`, so:

    * access stops at `expires_at` on every path, because every membership
      read uses `OrganizationsUsers.active/1` (judged by the database clock);
    * the sweeper (`Castmill.Workers.SupportAccessExpiry`) only cleans up:
      it ends expired grants, deletes their memberships and team
      memberships, notifies and tells open dashboards;
    * the grant's role is never admin, so every admin check (organization
      settings, member management, billing in addons) denies support staff
      with no extra code.

  Grants never go through `Organizations.remove_user/3`: ending one is not
  subject to the last-organization or last-admin rules.

  Locking: writes lock the grant row (`FOR UPDATE`). `grant/3`, `convert/4`
  and `Organizations.remove_user/3` also take the organization's members
  lock, and they take it first, so nothing waits for the members lock while
  holding a grant. Ending a grant locks its membership row before deleting
  it. Losing network staff status ends the user's grants in the same
  transaction, under their networks_users row lock (`close_user_grants/3`).
  Writes made with `authorize: true` (and `Organizations.remove_user/3` with
  an actor) check the actor's right again: they lock the actor's
  networks_users row and the members lock before the grant (`lock_actor/3`),
  and the actor's organizations_users row after it. `convert/4` locks the
  member's organizations_users row `FOR UPDATE` before checking it is still
  active, so a wait for that row cannot outlast the grant unnoticed.
  Lock order: network row, networks_users row, members lock, grants,
  organizations_users rows (account deletion takes the user's networks_users
  rows first too, `Networks.lock_user_networks/1`). Organization deletion
  and moves to another network lock the organization's grants before its
  row, because grant writers reference the organization (audit events)
  while holding a grant; grant creation re-reads the organization's network
  under its row lock, so it never grants after a move.
  """

  import Ecto.Query, warn: false

  alias Castmill.Accounts.User
  alias Castmill.Networks
  alias Castmill.Organizations
  alias Castmill.Organizations.{Organization, OrganizationsUsers, Role}
  alias Castmill.Repo
  alias Castmill.SupportAccess.{Notifier, SupportGrant, SupportGrantEvent}

  @default_days 14
  @max_days 30
  # No network setting may allow longer grants (PR 2 adds per-network limits).
  @hard_cap_days 90
  @sweep_batch 200

  @doc """
  The durations a network allows, in days: `%{default_days, max_days}`.
  Defaults to 14 and 30; never above #{@hard_cap_days} days.
  """
  def limits(_network_id) do
    %{default_days: @default_days, max_days: min(@max_days, @hard_cap_days)}
  end

  @doc """
  The number of days to grant: `days` (an integer or a numeric string)
  clamped to 1..max_days, or the network's default when it is missing or
  invalid.
  """
  def clamp_days(days, network_id) do
    %{default_days: default, max_days: max} = limits(network_id)

    case parse_days(days) do
      nil -> default
      days -> days |> max(1) |> min(max)
    end
  end

  defp parse_days(days) when is_integer(days), do: days

  defp parse_days(days) when is_binary(days) do
    case Integer.parse(days) do
      {days, ""} -> days
      _ -> nil
    end
  end

  defp parse_days(_days), do: nil

  # ---------------------------------------------------------------------------
  # Reads
  # ---------------------------------------------------------------------------

  @doc "The user's live (active and unexpired) grant in the organization, or nil."
  def active_grant(organization_id, user_id) do
    with {:ok, organization_id} <- Ecto.UUID.cast(organization_id),
         {:ok, user_id} <- Ecto.UUID.cast(user_id) do
      Repo.one(
        from(g in SupportGrant.live(),
          where: g.organization_id == ^organization_id and g.user_id == ^user_id
        )
      )
    else
      _ -> nil
    end
  end

  @doc """
  The grant that gave the user's current membership of the organization
  (expired or not), or nil when the membership is not a support membership.
  Call it under `Organizations.lock_members/1` to act on the answer.
  """
  def membership_grant(organization_id, user_id) do
    with {:ok, organization_id} <- Ecto.UUID.cast(organization_id),
         {:ok, user_id} <- Ecto.UUID.cast(user_id) do
      # membership-scope: all (an expired support membership is still its grant's)
      Repo.one(
        from(g in SupportGrant,
          join: ou in OrganizationsUsers,
          on: ou.support_grant_id == g.id,
          where: ou.organization_id == ^organization_id and ou.user_id == ^user_id
        )
      )
    else
      _ -> nil
    end
  end

  @doc "A grant of the organization, or nil."
  def get_grant(organization_id, grant_id) do
    with {:ok, organization_id} <- Ecto.UUID.cast(organization_id),
         {:ok, grant_id} <- Ecto.UUID.cast(grant_id) do
      Repo.one(
        from(g in SupportGrant,
          where: g.id == ^grant_id and g.organization_id == ^organization_id
        )
      )
    else
      _ -> nil
    end
  end

  @doc """
  The organization's grants: `%{active: [...], history: [...]}`, newest
  first. The history holds the last `:history_limit` (default 50) ended or
  pending grants.
  """
  def list_for_org(organization_id, opts \\ []) do
    limit = Keyword.get(opts, :history_limit, 50)

    active =
      from(g in SupportGrant,
        where: g.organization_id == ^organization_id and g.status == "active",
        order_by: [asc: g.expires_at]
      )
      |> Repo.all()

    history =
      from(g in SupportGrant,
        where: g.organization_id == ^organization_id and g.status != "active",
        order_by: [desc: g.inserted_at],
        limit: ^limit
      )
      |> Repo.all()

    %{active: active, history: history}
  end

  @doc "The audit events of a grant, oldest first."
  def list_events(grant_id) do
    from(e in SupportGrantEvent, where: e.grant_id == ^grant_id, order_by: [asc: e.inserted_at])
    |> Repo.all()
  end

  @doc "The user's live grants in a network's organizations, by organization ID."
  def active_grants_by_organization(user_id, network_id) do
    from(g in SupportGrant.live(),
      where: g.user_id == ^user_id and g.network_id == ^network_id
    )
    |> Repo.all()
    |> Map.new(&{&1.organization_id, &1})
  end

  @doc """
  The organizations of the network the user created as onboarding support
  (any status): a network manager may invite their users.
  """
  def onboarded_organization_ids(user_id, network_id) do
    from(g in SupportGrant,
      where:
        g.granted_by_id == ^user_id and g.network_id == ^network_id and
          g.origin == "onboarding" and not is_nil(g.organization_id),
      distinct: true,
      select: g.organization_id
    )
    |> Repo.all()
  end

  @doc """
  The organizations of the network whose users and invitations the user may
  manage from the network dashboard (see `can_onboard?/2`): `:all` for
  network admins, a `MapSet` of IDs for managers, empty for anyone else.
  """
  def onboardable_organization_ids(user_id, network_id) do
    case Networks.network_role(user_id, network_id) do
      :admin ->
        :all

      :manager ->
        MapSet.new(
          Map.keys(active_grants_by_organization(user_id, network_id)) ++
            onboarded_organization_ids(user_id, network_id)
        )

      _ ->
        MapSet.new()
    end
  end

  @doc "Whether `organization_id` is in `onboardable_organization_ids/2`'s result."
  def onboardable?(:all, _organization_id), do: true
  def onboardable?(%MapSet{} = ids, organization_id), do: MapSet.member?(ids, organization_id)

  @doc """
  `Organizations.invite_user/5` options for network staff with `role` (the
  network role the caller was authorized with) that check `can_onboard?/2`
  again inside the invitation's transaction: the user's network membership
  is locked before the organization members lock, as the global lock order
  requires, and `lock_can_onboard?/4` runs once the invitation is written.
  The invitation records its sender (`invited_by`), who may not accept it,
  and a manager's invitation excludes network staff (`excludes_staff`), who
  may not accept it either: managers give staff support access only.
  """
  def onboard_invite_opts(user_id, %Organization{} = organization, role) do
    [invited_by: user_id, excludes_staff: role == :manager] ++
      onboard_opts(user_id, organization.network_id, role)
  end

  @doc """
  The `before_lock:` and `authorize:` options of `onboard_invite_opts/3`, for
  any invitation write in the network `network_id` made by network staff
  with `role` (`Organizations.invite_user/5`,
  `Organizations.delete_invitation_for_network/3`): `authorize` checks
  `lock_can_onboard?/4` for the invitation's organization.
  """
  def onboard_opts(user_id, network_id, role) do
    [
      before_lock: fn -> Networks.lock_network_role(user_id, network_id) end,
      authorize: fn invitation ->
        organization = %Organization{id: invitation.organization_id, network_id: network_id}

        # Both writers hold the organization's row lock already (the
        # invitation's foreign key, `lock_organization_key/1`), so its
        # network cannot change before they commit.
        Organizations.locked_network_id(organization.id) == network_id and
          lock_can_onboard?(user_id, organization, Repo.db_now(), role)
      end
    ]
  end

  @doc """
  `can_onboard?/2` again inside the caller's transaction, after what it
  authorized was written at `at` (database clock), for a user authorized
  earlier with network role `role`: a role that changed since refuses it, as
  what the caller allowed (e.g. a manager's invitee and response rules)
  followed from that role. Locks the user's network membership
  (`Networks.lock_network_role/2`; take it before the members lock, see
  `onboard_invite_opts/3`) and, for a manager onboarding through a grant,
  its support membership (`Organizations.lock_membership_active_at/4`), so
  a demotion or the grant's end either commits first and refuses it, or
  waits for it.
  """
  def lock_can_onboard?(user_id, %Organization{} = organization, %DateTime{} = at, role) do
    case {Networks.lock_network_role(user_id, organization.network_id), role} do
      {:admin, :admin} ->
        true

      {:manager, :manager} ->
        organization.id in onboarded_organization_ids(user_id, organization.network_id) or
          match?(
            %OrganizationsUsers{support_grant_id: grant_id} when not is_nil(grant_id),
            Organizations.lock_membership_active_at(organization.id, user_id, at)
          )

      _ ->
        false
    end
  end

  @doc """
  Whether a network staff member may manage the users and invitations of an
  organization from the network dashboard: network admins always; network
  managers while they hold an active grant in it or for organizations they
  created as onboarding support.
  """
  def can_onboard?(user_id, %Organization{} = organization) do
    case Networks.network_role(user_id, organization.network_id) do
      :admin ->
        true

      :manager ->
        not is_nil(active_grant(organization.id, user_id)) or
          organization.id in onboarded_organization_ids(user_id, organization.network_id)

      _ ->
        false
    end
  end

  # ---------------------------------------------------------------------------
  # Authorization
  # ---------------------------------------------------------------------------

  @doc """
  Whether `actor_id` may perform `action` on the grant:

    * `:view` - members of the organization and admins of its network;
    * `:end` - the grantee (leaving), permanent organization admins and
      network admins; returns `{:ok, :left | :revoked}`;
    * `:extend` - permanent organization admins; network admins only while
      the organization has no permanent admin;
    * `:convert` - permanent organization admins.

  Returns `:ok` (`{:ok, reason}` for `:end`) or `{:error, :forbidden}`.
  """
  def authorize(%SupportGrant{} = grant, actor_id, action) do
    org_id = grant.organization_id
    network_admin? = Networks.is_network_admin?(actor_id, grant.network_id)

    allowed =
      case action do
        :view ->
          network_admin? or not is_nil(Organizations.get_user_role(org_id, actor_id))

        :end ->
          cond do
            grant.user_id == actor_id -> {:ok, :left}
            network_admin? or Organizations.permanent_admin?(org_id, actor_id) -> {:ok, :revoked}
            true -> false
          end

        :extend ->
          Organizations.permanent_admin?(org_id, actor_id) or
            (network_admin? and not Organizations.has_permanent_admin?(org_id))

        :convert ->
          Organizations.permanent_admin?(org_id, actor_id)
      end

    case allowed do
      true -> :ok
      {:ok, reason} -> {:ok, reason}
      false -> {:error, :forbidden}
    end
  end

  # `authorize: true` (`extend/4`, `convert/4`, `end_grant/4`): the actor's
  # right (`authorize/3`) is checked again inside the write's transaction, so
  # a check made before it cannot be outdated by a role change that commits
  # while the write waits for its locks. `lock_authority/3` runs first: it
  # locks the actor's network membership (`lock_actor/3`) and the members lock, in the lock
  # order. `reauthorize!/4` runs once the grant is locked: it locks the
  # actor's membership row (after the grants, as the lock order requires),
  # so a demotion either commits first and is seen, or waits for the write.
  defp lock_authority(%SupportGrant{} = grant, actor_id, opts) do
    if Keyword.get(opts, :authorize, false),
      do: lock_actor(grant.network_id, grant.organization_id, actor_id)

    :ok
  end

  @doc false
  # The first half of `authorize: true` for writes outside this module that
  # end grants with `end_grant_in_transaction/4` (`Organizations.remove_user/3`
  # with an actor): call it first in the transaction, in place of
  # `Organizations.lock_members/1`.
  def lock_actor(network_id, organization_id, actor_id) do
    Networks.lock_network_role(actor_id, network_id)
    Organizations.lock_members(organization_id)
  end

  defp reauthorize!(%SupportGrant{} = grant, actor_id, action, opts) do
    if Keyword.get(opts, :authorize, false) do
      Organizations.lock_membership(grant.organization_id, actor_id)

      case authorize(grant, actor_id, action) do
        {:error, reason} -> Repo.rollback(reason)
        _ -> :ok
      end
    end

    :ok
  end

  # ---------------------------------------------------------------------------
  # Writes
  # ---------------------------------------------------------------------------

  @doc """
  Grants `user` (staff of the organization's network) access to the
  organization for `days:` days (clamped to the network's limits).

  Options: `:role` (default `:manager`; never admin), `:origin`
  (`:onboarding`, `:network_join` (default) or `:customer_request`),
  `:days`, `:actor_id` (who granted it) and `:message`.

  Returns `{:ok, grant}` or `{:error, reason}`: `:invalid_role`,
  `:not_staff` (not staff of the organization's network), `:already_member`
  (a grant never replaces or downgrades a membership), `:not_found` (the
  organization was deleted meanwhile) or a changeset.
  """
  def grant(%Organization{} = organization, %User{} = user, opts \\ []) do
    case Repo.transaction(fn -> grant_in_transaction(organization, user, opts) end) do
      {:ok, {grant, _ended} = granted} ->
        after_granted(granted)
        {:ok, grant}

      error ->
        error
    end
  end

  @doc """
  Network staff `user`, authorized with network role `role`, join an
  organization of the network `network_id` from the network dashboard:
  `:permanent` makes them a permanent organization admin (network admins
  only), `{:support, opts}` grants them support access (`grant/3` options)
  and `:none` adds nothing. `organization` may be a function returning
  `{:ok, organization}` that creates it in the same transaction.

  The role is checked again first, under the user's networks_users row lock
  (the lock order): what the caller allowed (a permanent join, the
  admin-only attributes of a new organization) follows from it, so a
  demotion either commits first and refuses it with `{:error, :not_admin}`,
  or waits for it.

  Returns `{:ok, organization, grant | nil}` or `{:error, reason}`.
  """
  def staff_join(organization, %User{} = user, network_id, role, join) do
    Repo.transaction(fn ->
      locked = Networks.lock_network_role(user.id, network_id)

      if locked != role or (join == :permanent and locked != :admin),
        do: Repo.rollback(:not_admin)

      organization = if is_function(organization), do: organization.(), else: {:ok, organization}

      with {:ok, organization} <- organization,
           {:ok, granted} <- staff_join_as(join, organization, user) do
        # The organization may have moved to another network since the
        # caller loaded it; its row lock is held now (the membership or
        # grant written references it), so the network read here stays.
        if Organizations.locked_network_id(organization.id) != network_id,
          do: Repo.rollback(:not_staff)

        {organization, granted}
      else
        {:error, reason} -> Repo.rollback(reason)
      end
    end)
    |> case do
      {:ok, {organization, nil}} ->
        {:ok, organization, nil}

      {:ok, {organization, {grant, _ended} = granted}} ->
        after_granted(granted)
        {:ok, organization, grant}

      error ->
        error
    end
  end

  defp staff_join_as(:none, _organization, _user), do: {:ok, nil}

  defp staff_join_as(:permanent, organization, user) do
    with {:ok, _} <- Organizations.join(organization.id, user.id, :admin), do: {:ok, nil}
  end

  defp staff_join_as({:support, opts}, organization, user),
    do: {:ok, grant_in_transaction(organization, user, Keyword.put(opts, :actor_id, user.id))}

  @doc false
  # The database part of `grant/3`, inside the caller's transaction (rolls
  # back on error). Returns `{grant, ended}`, `ended` being the user's
  # expired grants in the organization it closed; once committed, pass it to
  # `after_granted/1`.
  def grant_in_transaction(%Organization{} = organization, %User{} = user, opts) do
    role = Keyword.get(opts, :role, :manager)

    cond do
      not SupportGrant.allowed_role?(role) ->
        Repo.rollback(:invalid_role)

      # Locked, so a demotion or removal from the network cannot commit
      # between this check and the grant (it ends the grant afterwards).
      Networks.lock_network_role(user.id, organization.network_id) not in [:admin, :manager] ->
        Repo.rollback(:not_staff)

      true ->
        :ok
    end

    Organizations.lock_members(organization.id)

    if Organizations.get_organizations_user(organization.id, user.id),
      do: Repo.rollback(:already_member)

    # An expired grant the sweeper has not ended yet is ended now (with its
    # membership), so the new grant can replace it.
    expired =
      from(g in SupportGrant,
        where: g.organization_id == ^organization.id and g.user_id == ^user.id
      )
      |> lock_active()

    # The lock order of organization deletion: grants, then the organization
    # row, then its memberships. The grant and its event reference the
    # organization (their foreign keys take this lock anyway), so take it
    # before the memberships below: a deletion either commits first or
    # waits for this grant (and then starts again, see
    # `Organizations.remove_organization/1`).
    # The row lock also blocks a move to another network
    # (`Organizations.update_organization/2` locks it `FOR UPDATE`), so the
    # network read here stays the organization's until this commits: the
    # caller's struct may predate a move, and then the user (checked as
    # staff of the former network) is refused.
    case Organizations.locked_network_id(organization.id) do
      nil -> Repo.rollback(:not_found)
      network_id when network_id == organization.network_id -> :ok
      _other -> Repo.rollback(:not_staff)
    end

    ended = Enum.map(expired, &close!(&1, :expired, nil))

    # An expired membership left by an earlier invitation goes (with what it
    # gave); without one, the user's other access in the organization stays.
    Organizations.delete_membership(organization.id, user.id,
      revoke_team_invitations_sent: :membership
    )

    days = clamp_days(Keyword.get(opts, :days), organization.network_id)
    now = Repo.db_now()
    expires_at = DateTime.add(now, days * 86_400, :second)
    actor_id = Keyword.get(opts, :actor_id)

    grant =
      %SupportGrant{}
      |> SupportGrant.create_changeset(%{
        organization_id: organization.id,
        organization_name: organization.name,
        network_id: organization.network_id,
        user_id: user.id,
        user_name: user.name,
        user_email: user.email,
        role: role,
        origin: to_string(Keyword.get(opts, :origin, :network_join)),
        status: "active",
        starts_at: now,
        expires_at: expires_at,
        granted_by_id: actor_id,
        message: Keyword.get(opts, :message)
      })
      |> Repo.insert()
      |> ok_or_rollback()

    %OrganizationsUsers{}
    |> OrganizationsUsers.changeset(%{
      organization_id: organization.id,
      user_id: user.id,
      role: grant.role,
      expires_at: expires_at,
      support_grant_id: grant.id
    })
    |> Repo.insert()
    |> ok_or_rollback()

    record_event!(grant, "activated", actor_id, %{days: days, expires_at: expires_at})
    {grant, ended}
  end

  @doc false
  # What `grant/3` does once committed.
  def after_granted({%SupportGrant{} = grant, ended}) do
    after_grants_ended(ended)
    Organizations.broadcast_membership_started(grant.user_id, grant.organization_id)
    Notifier.granted(grant)
    :ok
  end

  @doc """
  Ends an active grant: deletes its membership and the team memberships it
  gave, records why (`:expired`, `:left`, `:revoked`, `:staff_removed`, `:account_deleted`,
  `:cancelled`, ...), notifies and tells the user's open dashboards.
  `actor_id` is nil for the system.

  Idempotent: returns `{:error, :not_active}` when the grant had already
  ended. With `authorize: true`, `{:error, :forbidden}` when the actor may
  no longer end it (checked under the write's locks).
  """
  def end_grant(%SupportGrant{} = grant, reason, actor_id, opts \\ []) do
    Repo.transaction(fn ->
      lock_authority(grant, actor_id, opts)
      end_grant_in_transaction(grant, reason, actor_id, opts)
    end)
    |> case do
      {:ok, grant} ->
        after_grants_ended([grant])
        {:ok, grant}

      error ->
        error
    end
  end

  @doc false
  # The database part of `end_grant/3`, inside the caller's transaction
  # (rolls back with `:not_active`). Once committed, pass the ended grant to
  # `after_grants_ended/1`.
  def end_grant_in_transaction(%SupportGrant{id: id}, reason, actor_id, opts \\ []) do
    case lock_active(from(g in SupportGrant, where: g.id == ^id)) do
      [grant] ->
        reauthorize!(grant, actor_id, :end, opts)
        close!(grant, reason, actor_id)

      [] ->
        Repo.rollback(:not_active)
    end
  end

  @doc """
  Extends an active, unexpired grant by `days` (clamped to the network's
  limits); the end is never more than `max_days` from now. Returns
  `{:ok, grant}`, `{:error, :not_active}` or `{:error, :limit_reached}`
  (`{:error, :forbidden}` with `authorize: true`, see `end_grant/4`).
  """
  def extend(%SupportGrant{id: id} = grant, days, actor_id, opts \\ []) do
    Repo.transaction(fn ->
      lock_authority(grant, actor_id, opts)

      grant =
        case lock_active(from(g in SupportGrant, where: g.id == ^id)) do
          [grant] -> grant
          [] -> Repo.rollback(:not_active)
        end

      reauthorize!(grant, actor_id, :extend, opts)
      lock_own_active_membership!(grant)

      now = Repo.db_now()
      if DateTime.compare(grant.expires_at, now) != :gt, do: Repo.rollback(:not_active)

      days = clamp_days(days, grant.network_id)
      %{max_days: max_days} = limits(grant.network_id)
      latest = DateTime.add(now, max_days * 86_400, :second)

      expires_at =
        Enum.min([DateTime.add(grant.expires_at, days * 86_400, :second), latest], DateTime)

      if DateTime.compare(expires_at, grant.expires_at) != :gt,
        do: Repo.rollback(:limit_reached)

      updated = grant |> Ecto.Changeset.change(expires_at: expires_at) |> Repo.update!()

      # membership-scope: all (the grant's own membership)
      from(ou in OrganizationsUsers, where: ou.support_grant_id == ^grant.id)
      |> Repo.update_all(set: [expires_at: expires_at])

      record_event!(updated, "extended", actor_id, %{
        from: grant.expires_at,
        to: expires_at,
        days: days
      })

      updated
    end)
    |> case do
      {:ok, grant} ->
        Organizations.broadcast_membership_changed(grant.user_id, grant.organization_id)
        Notifier.extended(grant, actor_id)
        {:ok, grant}

      error ->
        error
    end
  end

  @doc """
  Makes the support member a permanent member of the organization with
  `role` (any role, admin included): the grant ends as `converted` and the
  membership stays, without expiry. The member must fit in the `users`
  quota. Returns `{:ok, grant}` or `{:error, :invalid_role | :not_active |
  :quota_exceeded}` (`:forbidden` with `authorize: true`, see `end_grant/4`).
  """
  def convert(
        %SupportGrant{id: id, organization_id: organization_id} = grant,
        role,
        actor_id,
        opts \\ []
      ) do
    with {:ok, role} <- cast_role(role) do
      Repo.transaction(fn ->
        lock_authority(grant, actor_id, opts)
        Organizations.lock_members(organization_id)

        grant =
          case lock_active(from(g in SupportGrant, where: g.id == ^id)) do
            [grant] -> grant
            [] -> Repo.rollback(:not_active)
          end

        reauthorize!(grant, actor_id, :convert, opts)
        lock_own_active_membership!(grant)

        unless Organizations.room_for_member?(grant.organization_id),
          do: Repo.rollback(:quota_exceeded)

        # membership-scope: all (the grant's own membership)
        from(ou in OrganizationsUsers, where: ou.support_grant_id == ^grant.id)
        |> Repo.update_all(set: [role: role, expires_at: nil, support_grant_id: nil])

        close!(grant, :converted, actor_id, %{role: role})
      end)
      |> case do
        {:ok, grant} ->
          # The membership stays, with another role and no expiry.
          Organizations.broadcast_membership_changed(grant.user_id, grant.organization_id)
          after_grants_ended([grant])
          {:ok, grant}

        error ->
          error
      end
    end
  end

  defp cast_role(role) do
    case Role.cast(role) do
      {:ok, role} -> {:ok, role}
      :error -> {:error, :invalid_role}
    end
  end

  @doc false
  # Ends the user's active grants inside the caller's transaction: all of
  # them (the account is being deleted) or, with `:network_id`, those in the
  # network's organizations (the user stops being its staff; call it while
  # holding their network membership row, see `Networks.set_network_role/5`).
  # `:actor_id` records who ended them. Pass the result to
  # `after_grants_ended/1` once committed.
  def close_user_grants(user_id, reason, opts \\ []) do
    query = from(g in SupportGrant, where: g.user_id == ^user_id)

    query =
      case Keyword.get(opts, :network_id) do
        nil -> query
        network_id -> from(g in query, where: g.network_id == ^network_id)
      end

    query
    |> lock_active()
    |> Enum.map(&close!(&1, reason, Keyword.get(opts, :actor_id)))
  end

  @doc false
  # Locks the active grants of organizations being deleted (`organizations`
  # is a query selecting their ids), in id order, before their rows (grant
  # writers hold the grant while their audit event references the
  # organization). Pass them to `end_organization_grants/1`.
  def lock_organization_grants(organizations) do
    from(g in SupportGrant,
      where: g.organization_id in subquery(organizations),
      order_by: g.id
    )
    |> lock_active()
  end

  @doc false
  # Whether the organizations (a query selecting their ids) have active
  # grants other than `grant_ids`.
  def other_active_grants?(organizations, grant_ids) do
    Repo.exists?(
      from(g in SupportGrant,
        where:
          g.organization_id in subquery(organizations) and g.status == "active" and
            g.id not in ^grant_ids
      )
    )
  end

  @doc false
  # Ends the locked grants of an organization being deleted (`:cancelled`)
  # or moved to another network (`:network_changed`, see
  # `Organizations.update_organization/2`), inside the caller's transaction.
  # The grants stay as the audit record.
  def end_organization_grants(grants, reason \\ :cancelled),
    do: Enum.map(grants, &close!(&1, reason, nil))

  @doc """
  Ends up to `limit` active grants whose time is up (or whose organization
  was deleted), skipping grants another transaction holds, and deletes up
  to `limit` expired memberships of time-limited invitations. Run by the
  sweeper; safe to run concurrently. Returns how many it ended and deleted.
  Ending either revokes the pending team invitations sent to the user while
  they had access.
  """
  def expire_due(limit \\ @sweep_batch) do
    {:ok, grants} =
      Repo.transaction(fn ->
        from(g in SupportGrant,
          where:
            g.expires_at <= fragment("(statement_timestamp() AT TIME ZONE 'UTC')") or
              is_nil(g.organization_id),
          order_by: [asc: g.expires_at],
          limit: ^limit
        )
        |> lock_active_skip_locked()
        |> Enum.map(fn grant ->
          reason = if is_nil(grant.organization_id), do: :cancelled, else: :expired
          close!(grant, reason, nil)
        end)
      end)

    after_grants_ended(grants)

    {:ok, memberships} =
      Repo.transaction(fn ->
        # membership-scope: all (finds the expired memberships to delete)
        from(ou in OrganizationsUsers,
          where:
            is_nil(ou.support_grant_id) and not is_nil(ou.expires_at) and
              ou.expires_at <= fragment("(statement_timestamp() AT TIME ZONE 'UTC')"),
          limit: ^limit,
          lock: "FOR UPDATE SKIP LOCKED",
          select: {ou.organization_id, ou.user_id}
        )
        |> Repo.all()
        |> Enum.map(fn {organization_id, user_id} = membership ->
          Organizations.delete_membership(organization_id, user_id,
            revoke_team_invitations_sent: :membership
          )

          membership
        end)
      end)

    Enum.each(memberships, fn {organization_id, user_id} ->
      Organizations.broadcast_membership_ended(user_id, organization_id)
    end)

    %{grants: length(grants), memberships: length(memberships)}
  end

  @doc """
  Runs `expire_due/1` until nothing is left (at most `max_rounds` batches).
  """
  def sweep(max_rounds \\ 50) do
    Enum.reduce_while(1..max_rounds, %{grants: 0, memberships: 0}, fn _round, total ->
      %{grants: grants, memberships: memberships} = expire_due(@sweep_batch)
      total = %{grants: total.grants + grants, memberships: total.memberships + memberships}

      if grants < @sweep_batch and memberships < @sweep_batch,
        do: {:halt, total},
        else: {:cont, total}
    end)
  end

  @doc false
  # What ending grants does once committed: tells the members' open
  # dashboards and notifies.
  def after_grants_ended(grants) do
    Enum.each(grants, fn grant ->
      # The user may have become a member again (an invitation accepted
      # after the grant expired, before the sweep): then they keep it.
      if grant.organization_id && grant.user_id && grant.end_reason != "converted" &&
           is_nil(Organizations.get_user_role(grant.organization_id, grant.user_id)) do
        Organizations.broadcast_membership_ended(grant.user_id, grant.organization_id)
      end

      Notifier.ended(grant)
    end)
  end

  # ---------------------------------------------------------------------------
  # Helpers
  # ---------------------------------------------------------------------------

  defp lock_active(query) do
    from(g in query, where: g.status == "active", lock: "FOR UPDATE")
    |> Repo.all()
  end

  # For the sweeper: grants another transaction is ending or extending are
  # left for the next run.
  defp lock_active_skip_locked(query) do
    from(g in query, where: g.status == "active", lock: "FOR UPDATE SKIP LOCKED")
    |> Repo.all()
  end

  # Marks a locked active grant ended, deletes its membership (unless it was
  # converted) and records the event.
  defp close!(%SupportGrant{} = grant, reason, actor_id, data \\ %{}) do
    reason = to_string(reason)
    deletes_membership? = grant.organization_id && reason != "converted"

    # Locked until commit, and before `ended_at` is read: an invitation
    # accepted meanwhile waits instead of replacing it between this check and
    # the delete, and a team invitation issued under the membership (see
    # `Teams.add_invitation_to_team/5`) commits before `ended_at`, so it falls
    # in the window revoked below.
    own_membership = if deletes_membership?, do: lock_grant_membership(grant), else: []

    ended =
      grant
      |> Ecto.Changeset.change(
        status: "ended",
        ended_at: Repo.db_now(),
        end_reason: reason,
        ended_by_id: actor_id
      )
      |> Repo.update!()

    # Only team invitations sent while the grant was live: earlier or later
    # ones were not sent with it.
    if own_membership != [],
      do:
        Organizations.delete_membership(grant.organization_id, grant.user_id,
          revoke_team_invitations_sent:
            {grant.starts_at, Enum.min([grant.expires_at, ended.ended_at], DateTime)}
        )

    record_event!(ended, reason, actor_id, data)
    ended
  end

  # Before a write to a locked active grant's membership (extend, convert):
  # the active membership must be the grant's own, as an expired grant's may
  # have been replaced by an accepted invitation. It is locked for the write
  # before its expiry is checked, by the database clock after any wait for
  # the row (e.g. a team invitation holding it), so the grant cannot expire
  # between the check and the write. Rolls back with `:not_active`.
  defp lock_own_active_membership!(%SupportGrant{id: id} = grant) do
    case Organizations.lock_membership_active_at(
           grant.organization_id,
           grant.user_id,
           nil,
           :update
         ) do
      %OrganizationsUsers{support_grant_id: ^id} -> :ok
      _ -> Repo.rollback(:not_active)
    end
  end

  defp lock_grant_membership(%SupportGrant{id: id}) do
    # membership-scope: all (the grant's own membership, expired or not)
    from(ou in OrganizationsUsers,
      where: ou.support_grant_id == ^id,
      lock: "FOR UPDATE",
      select: ou.user_id
    )
    |> Repo.all()
  end

  defp record_event!(%SupportGrant{} = grant, event, actor_id, data) do
    actor_name =
      if actor_id, do: Repo.one(from(u in User, where: u.id == ^actor_id, select: u.name))

    %SupportGrantEvent{}
    |> SupportGrantEvent.changeset(%{
      grant_id: grant.id,
      organization_id: grant.organization_id,
      actor_id: actor_id,
      actor_name: actor_name,
      actor_type: if(actor_id, do: "user", else: "system"),
      event: event,
      data: data
    })
    |> Repo.insert!()
  end

  defp ok_or_rollback({:ok, value}), do: value
  defp ok_or_rollback({:error, reason}), do: Repo.rollback(reason)
end

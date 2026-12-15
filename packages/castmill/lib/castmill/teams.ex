defmodule Castmill.Teams do
  @moduledoc """
  The Teams context.
  """

  import Ecto.Query, warn: false

  require Castmill.Organizations.OrganizationsUsers
  alias Ecto.Multi

  alias Swoosh.Email

  alias Castmill.EmailDelivery
  alias Castmill.Repo

  alias Castmill.Organizations.Organization
  alias Castmill.Automations.Automation

  alias Castmill.Teams.{
    Team,
    TeamsUsers,
    TeamsMedias,
    TeamsPlaylists,
    TeamsChannels,
    TeamsDevices,
    TeamsLayouts,
    TeamsAutomations,
    Invitation
  }

  alias Castmill.Resources.{Media, Playlist, Channel, Layout}
  alias Castmill.Devices.Device
  alias Castmill.QueryHelpers

  @doc """
  Returns the list of teams.

  ## Examples

      iex> list_teams()
      [%Team{}, ...]

  """
  def list_teams(
        %{
          organization_id: organization_id,
          search: search,
          page: page,
          page_size: page_size
        } = params
      ) do
    offset = if page_size == nil, do: 0, else: max((page - 1) * page_size, 0)

    Team.base_query()
    |> Organization.where_org_id(organization_id)
    |> QueryHelpers.where_name_like(search)
    |> apply_sorting(params)
    |> Ecto.Query.limit(^page_size)
    |> Ecto.Query.offset(^offset)
    |> Repo.all()
  end

  def list_teams(%{search: _search, page: _page, page_size: _page_size} = params) do
    list_teams(Map.put(params, :organization_id, nil))
  end

  def list_teams(organization_id) do
    Team.base_query()
    |> Organization.where_org_id(organization_id)
    |> Ecto.Query.order_by([t], desc: t.id)
    |> Repo.all()
  end

  # Helper function to apply sorting to a query based on params
  defp apply_sorting(query, params) do
    sort_key = Map.get(params, :key)
    sort_direction = Map.get(params, :direction, "ascending")

    sort_dir =
      case sort_direction do
        "ascending" -> :asc
        "descending" -> :desc
        _ -> :asc
      end

    sort_field =
      case sort_key do
        "name" -> :name
        "inserted_at" -> :inserted_at
        "updated_at" -> :updated_at
        _ -> :name
      end

    Ecto.Query.order_by(query, [{^sort_dir, ^sort_field}])
  end

  def count_teams(%{organization_id: organization_id, search: search}) do
    Team.base_query()
    |> Organization.where_org_id(organization_id)
    |> QueryHelpers.where_name_like(search)
    |> Repo.aggregate(:count, :id)
  end

  def count_teams(%{search: search}) do
    count_teams(%{organization_id: nil, search: search})
  end

  @doc """
  Gets a single network.

  Raises `Ecto.NoResultsError` if the Network does not exist.

  ## Examples

      iex> get_network!(123)
      %Network{}

      iex> get_network!(456)
      ** (Ecto.NoResultsError)

  """
  def get_team(id), do: Repo.get(Team, id)

  @doc """
  Creates a team; `creator` (a user or id) becomes its admin. With
  `authorize: true` (a creator who is not root), the creator's right to
  create teams is checked again once the team is written, under their
  membership row lock (`Organizations.lock_access?/4`), as for team
  invitations: if their access ended meanwhile, nothing is created
  (`{:error, :forbidden}`); if it ends later, the removal waits and takes
  the team membership with it. A creator who is not a member of the
  organization (a parent organization's member or an explicit grant) does
  not join the team.

  ## Examples

      iex> create_network(%{field: value})
      {:ok, %Network{}}

      iex> create_network(%{field: bad_value})
      {:error, %Ecto.Changeset{}}

  """
  def create_team(attrs \\ %{}, creator \\ nil, opts \\ []) do
    organization_id = Map.get(attrs, "organization_id") || Map.get(attrs, :organization_id)
    creator_id = normalize_creator(creator)

    # Check quota before creating the team
    with :ok <- check_team_quota(organization_id) do
      authorize? = creator_id && opts[:authorize]

      # The members lock first (the global lock order): account deletion
      # holds it while it ends the creator's grants (locking a support
      # membership) before its `DELETE FROM users`, so team creation, which
      # locks that membership while holding the users row through its team
      # membership, waits for the whole deletion instead of deadlocking.
      multi =
        if authorize?,
          do:
            Multi.run(Multi.new(), :members_lock, fn _repo, _changes ->
              {:ok, Castmill.Organizations.lock_members(organization_id)}
            end),
          else: Multi.new()

      multi = Multi.insert(multi, :team, Team.changeset(%Team{}, attrs))

      multi =
        if creator_id,
          do: Multi.insert(multi, :membership, &creator_membership(&1.team, creator_id)),
          else: multi

      # Checked after the writes, so the membership row is locked last (the
      # lock order: the team membership's foreign key takes a `KEY SHARE`
      # lock on the users row, which account deletion's `DELETE FROM users`
      # locks before its cascade reaches the memberships) and its expiry
      # read by the database clock. Only a
      # member of the organization stays in the team: access inherited from
      # a parent organization (or an explicit grant) is not taken away with
      # the organization's memberships, so a team membership from it would
      # outlive it.
      multi =
        if authorize?,
          do:
            Multi.run(multi, :creator_access, check_creator_access(organization_id, creator_id)),
          else: multi

      case Repo.transaction(multi) do
        {:ok, %{team: team}} -> {:ok, team}
        {:error, _step, :forbidden, _changes_so_far} -> {:error, :forbidden}
        {:error, :team, changeset, _changes_so_far} -> {:error, changeset}
        {:error, :membership, changeset, _changes_so_far} -> {:error, changeset}
      end
    else
      {:error, :quota_exceeded} -> {:error, :quota_exceeded}
    end
  end

  # Removes the creator's team membership again when their access is not a
  # membership of the organization.
  defp check_creator_access(organization_id, creator_id) do
    fn repo, %{membership: membership} ->
      cond do
        not Castmill.Organizations.lock_access?(organization_id, creator_id, "teams", :create) ->
          {:error, :forbidden}

        Castmill.Organizations.get_user_role(organization_id, creator_id) ->
          {:ok, :member}

        true ->
          with {:ok, _} <- repo.delete(membership), do: {:ok, :not_member}
      end
    end
  end

  defp creator_membership(team, creator_id) do
    TeamsUsers.changeset(%TeamsUsers{}, %{team_id: team.id, user_id: creator_id, role: :admin})
  end

  defp normalize_creator(nil), do: nil
  defp normalize_creator(%{id: id}) when is_binary(id), do: id
  defp normalize_creator(id) when is_binary(id), do: id

  defp normalize_creator(other) do
    raise ArgumentError,
          "expected creator to be a user struct with an :id or a UUID string, got: #{inspect(other)}"
  end

  defp check_team_quota(organization_id) do
    current_count = get_quota_used_for_organization(organization_id, Team)
    max_quota = Castmill.Quotas.get_quota_for_organization(organization_id, :teams)

    if current_count < max_quota do
      :ok
    else
      {:error, :quota_exceeded}
    end
  end

  defp get_quota_used_for_organization(organization_id, schema_module) do
    from(r in schema_module,
      where: r.organization_id == ^organization_id,
      select: count(r.id)
    )
    |> Repo.one()
  end

  @doc """
  Updates a team.

  ## Examples

      iex> update_network(network, %{field: new_value})
      {:ok, %Network{}}

      iex> update_network(network, %{field: bad_value})
      {:error, %Ecto.Changeset{}}

  """
  def update_team(%Team{} = team, attrs) do
    team
    |> Team.changeset(attrs)
    |> Repo.update()
  end

  @doc """
  Deletes a team.

  ## Examples

      iex> delete_network(network)
      {:ok, %Network{}}

      iex> delete_network(network)
      {:error, %Ecto.Changeset{}}
  """
  def delete_team(%Team{} = team) do
    Repo.delete(team)
  end

  @doc """
    Add a user to a team with a given role.
  """
  def add_user_to_team(team_id, user_id, role) do
    %TeamsUsers{}
    |> TeamsUsers.changeset(%{team_id: team_id, user_id: user_id, role: role})
    |> Repo.insert()
  end

  def add_resource_to_team(team_id, resource_type, resource_id, access) do
    case Map.get(resources_map(), resource_type) do
      {join_mod, foreign_key, _resource_mod, _assoc_field} ->
        with :ok <- validate_team_automation_organization(team_id, resource_type, resource_id) do
          # Build the attributes, dynamically inserting the correct resource_id key
          attrs =
            %{
              team_id: team_id,
              access: access
            }
            |> Map.put(foreign_key, resource_id)

          # Create a struct for the join table
          record = struct(join_mod, attrs)

          # Build the changeset (each join schema should define its own changeset/2)
          changeset = join_mod.changeset(record, attrs)

          # Insert into the DB (returns {:ok, record} or {:error, changeset})
          Repo.insert(changeset)
        end

      nil ->
        {:error, {:unsupported_resource_type, resource_type}}
    end
  end

  defp validate_team_automation_organization(_team_id, resource_type, _resource_id)
       when resource_type != "automations",
       do: :ok

  defp validate_team_automation_organization(team_id, "automations", automation_id) do
    with {:ok, team_id} <- Ecto.Type.cast(:id, team_id),
         {:ok, automation_id} <- Ecto.Type.cast(:id, automation_id),
         %Team{organization_id: organization_id} <- Repo.get(Team, team_id),
         %Automation{organization_id: ^organization_id} <- Repo.get(Automation, automation_id) do
      :ok
    else
      _ -> {:error, :invalid_resource}
    end
  end

  def remove_resource_from_team(team_id, resource_type, resource_id) do
    case Map.get(resources_map(), resource_type) do
      {join_mod, foreign_key, _resource_mod, _assoc_field} ->
        # Build a keyword list for Repo.get_by
        fields = [team_id: team_id] |> Keyword.put(foreign_key, resource_id)

        case Repo.get_by(join_mod, fields) do
          nil ->
            # Record doesn't exist, so nothing to remove
            {:error, :not_found}

          record ->
            Repo.delete(record)
        end

      nil ->
        {:error, {:unsupported_resource_type, resource_type}}
    end
  end

  @doc """
    Update access for a resource in a team.
  """
  def update_resource_access(team_id, resource_type, resource_id, access) do
    case Map.get(resources_map(), resource_type) do
      {join_mod, foreign_key, _resource_mod, _assoc_field} ->
        from(j in join_mod,
          where: j.team_id == ^team_id and field(j, ^foreign_key) == ^resource_id
        )
        |> Repo.update_all(set: [access: access])

      nil ->
        {:error, :unsupported_resource_type}
    end
  end

  def remove_user_from_team(team_id, user_id) do
    case Repo.get_by(TeamsUsers, team_id: team_id, user_id: user_id) do
      nil ->
        {:error, :not_found}

      %TeamsUsers{role: :admin} = teams_user ->
        # An admin whose organization membership expired is not among the
        # counted admins, so removing them takes no admin away.
        if counted_team_admin?(team_id, user_id) and count_team_admins(team_id) <= 1 do
          {:error, :last_admin}
        else
          result = Repo.delete(teams_user)

          # Send notifications after successful removal
          with {:ok, _} <- result do
            team = get_team(team_id)
            user = Castmill.Accounts.get_user(user_id)

            if user && team do
              Castmill.Notifications.Events.notify_team_member_removed(
                user_id,
                user.name,
                team_id,
                team.name
              )
            end
          end

          result
        end

      teams_user ->
        result = Repo.delete(teams_user)

        # Send notifications after successful removal
        with {:ok, _} <- result do
          team = get_team(team_id)
          user = Castmill.Accounts.get_user(user_id)

          if user && team do
            Castmill.Notifications.Events.notify_team_member_removed(
              user_id,
              user.name,
              team_id,
              team.name
            )
          end
        end

        result
    end
  end

  defp count_team_admins(team_id) do
    team_id |> team_admins() |> Repo.aggregate(:count, :user_id)
  end

  defp counted_team_admin?(team_id, user_id) do
    team_id
    |> team_admins()
    |> where([teams_users: tu], tu.user_id == ^user_id)
    |> Repo.exists?()
  end

  defp team_admins(team_id) do
    TeamsUsers.base_query()
    |> TeamsUsers.where_team_id(team_id)
    |> TeamsUsers.without_expired_organization()
    |> where([teams_users: tu], tu.role == :admin)
  end

  @doc """
  Returns an `%Ecto.Changeset{}` for tracking team changes.

  ## Examples

      iex> change_team(team)
      %Ecto.Changeset{data: %Team{}}

  """
  def change_team(%Team{} = team, attrs \\ %{}) do
    Team.changeset(team, attrs)
  end

  defp maybe_search_by_user_name(query, nil), do: query
  defp maybe_search_by_user_name(query, ""), do: query

  defp maybe_search_by_user_name(query, search) do
    from [user: u] in query,
      where: ilike(u.name, ^"%#{search}%")
  end

  def list_users(params) when is_map(params) do
    # define sensible defaults for all these optional params
    defaults = %{
      team_id: nil,
      page: 1,
      page_size: 10,
      search: nil,
      filters: nil
    }

    # merge the defaults with whatever keys are passed in params
    merged_params = Map.merge(defaults, params)

    do_list_users(merged_params)
  end

  def do_list_users(
        %{
          team_id: team_id,
          search: search,
          page: page,
          page_size: page_size
        } = params
      ) do
    offset = if page_size == nil, do: 0, else: max((page - 1) * page_size, 0)

    users =
      TeamsUsers.base_query()
      |> TeamsUsers.where_team_id(team_id)
      |> TeamsUsers.without_expired_organization()
      |> join(:inner, [tu], u in assoc(tu, :user), as: :user)
      |> maybe_search_by_user_name(search)
      |> order_by([teams_users: _tu, user: u], asc: u.name)
      |> QueryHelpers.maybe_sort_by_updated_at(params)
      |> Ecto.Query.limit(^page_size)
      |> Ecto.Query.offset(^offset)
      |> select([teams_users: tu, user: u], %{
        user_id: tu.user_id,
        role: tu.role,
        inserted_at: tu.inserted_at,
        user: %{
          id: u.id,
          name: u.name,
          email: u.email,
          avatar: u.avatar
        }
      })
      |> Repo.all()

    users
  end

  def count_users(%{
        team_id: team_id,
        search: search
      }) do
    TeamsUsers.base_query()
    |> Team.where_team_id(team_id)
    |> TeamsUsers.without_expired_organization()
    # |> QueryHelpers.where_name_like(search)
    |> join(:inner, [tu], u in assoc(tu, :user), as: :user)
    |> maybe_search_by_user_name(search)
    |> Repo.aggregate(:count, :user_id)
  end

  @doc """
  Returns a list of resources for the given `resource_type` and parameters.

  ## Parameters

    - `resource_type`: An atom representing which resource to fetch
      (e.g., `:media`, `:playlist`, `:channel`, etc.).
    - `%{team_id: integer(), search: String.t(), page: integer(), page_size: integer()}`:
      A map containing the relevant parameters.

  ## Examples

      iex> list_resources(:media, %{team_id: 1, search: "demo", page: 1, page_size: 10})
      [%Media{}, ...]

  """
  def list_resources(resource_type, params) when is_map(params) do
    defaults = %{
      team_id: nil,
      search: nil,
      page: 1,
      page_size: 10
    }

    merged_params = Map.merge(defaults, params)

    do_list_resources(resource_type, merged_params)
  end

  def do_list_resources(
        resource_type,
        %{
          team_id: team_id,
          search: search,
          page: page,
          page_size: page_size
        }
      ) do
    case Map.get(resources_map(), resource_type) do
      {join_mod, foreign_key, resource_mod, assoc_field} ->
        resource_preloads =
          if function_exported?(resource_mod, :preloads, 0) do
            apply(resource_mod, :preloads, [])
          else
            []
          end

        join_mod.bare_query()
        |> join(:inner, [j], r in ^resource_mod.bare_query(), on: field(j, ^foreign_key) == r.id)
        |> where([j], j.team_id == ^team_id)
        |> where([_, r], like(r.name, ^"%#{search}%"))
        |> paginate(page, page_size)
        |> Repo.all()
        |> Repo.preload([{assoc_field, resource_preloads}])

      nil ->
        IO.inspect("Unsupported resource type: #{resource_type}")
        default_fallback()
    end
  end

  def count_resources(resource_type, %{team_id: team_id, search: search}) do
    case Map.get(resources_map(), resource_type) do
      {join_mod, foreign_key, resource_mod, _assoc_field} ->
        join_mod.bare_query()
        |> join(:inner, [j], r in ^resource_mod.bare_query(), on: field(j, ^foreign_key) == r.id)
        |> where([j], j.team_id == ^team_id)
        |> where([_, r], like(r.name, ^"%#{search}%"))
        |> Repo.aggregate(:count)

      nil ->
        IO.inspect("Unsupported resource type: #{resource_type}")
        default_fallback()
    end
  end

  defp default_fallback do
    {:error, :unsupported_resource_type}
  end

  defp paginate(query, page, page_size) do
    offset = (page - 1) * page_size

    query
    |> limit(^page_size)
    |> offset(^offset)
  end

  # A simple map describing each resource’s join schema, foreign key, resource schema, and preload field
  defp resources_map do
    %{
      "medias" => {
        # join schema module
        TeamsMedias,
        # foreign key in join schema
        :media_id,
        # resource schema module
        Media,
        # association name in join schema
        :media
      },
      "playlists" => {
        TeamsPlaylists,
        :playlist_id,
        Playlist,
        :playlist
      },
      "channels" => {
        TeamsChannels,
        :channel_id,
        Channel,
        :channel
      },
      "devices" => {
        TeamsDevices,
        :device_id,
        Device,
        :device
      },
      "layouts" => {
        TeamsLayouts,
        :layout_id,
        Layout,
        :layout
      },
      "automations" => {
        TeamsAutomations,
        :automation_id,
        Castmill.Automations.Automation,
        :automation
      }
    }
  end

  @doc """
    Checks if a given user has access to a given resource. A given resource can be a media, a playlist, a channel, a device or a team.
    The resource belongs to the proxy table Resource, and is part of a Team through the proxy table TeamsResources, which
    includes an access field of type array that can include accesses such as read, write or delete.

    Any user belonging to a given team will have access to a given resource based on the access field of the TeamsResources table
    for the given resource.
  """
  def has_access_to_resource_legacy(user_id, resource_id, access) do
    query =
      from(
        tr in Castmill.Teams.TeamsResources,
        where: tr.resource_id == ^resource_id and ^access in tr.access,
        join: tu in Castmill.Teams.TeamsUsers,
        on: tu.team_id == tr.team_id,
        join: t in Team,
        on: t.id == tu.team_id,
        left_join: ou in Castmill.Organizations.OrganizationsUsers,
        on: ou.organization_id == t.organization_id and ou.user_id == tu.user_id,
        where: tu.user_id == ^user_id,
        where:
          is_nil(ou.user_id) or Castmill.Organizations.OrganizationsUsers.active_membership?(ou),
        select: tr.access
      )

    Repo.one(query) != nil
  end

  def resource_in_team?(team_id, resource_type, resource_id) do
    case Map.get(resources_map(), resource_type) do
      {join_mod, foreign_key, _resource_mod, _assoc_field} ->
        from(j in join_mod,
          where: j.team_id == ^team_id and field(j, ^foreign_key) == ^resource_id
        )
        |> Repo.exists?()

      nil ->
        false
    end
  end

  def has_access_to_resource(actor_id, resource_type, resource_id, access) do
    case Map.get(resources_map(), resource_type) do
      {join_mod, foreign_key, _resource_mod, _assoc_field} ->
        query =
          from(j in join_mod,
            where:
              j.team_id in subquery(
                TeamsUsers.base_query()
                |> TeamsUsers.without_expired_organization()
                |> where([teams_users: tu], tu.user_id == ^actor_id)
                |> select([teams_users: tu], tu.team_id)
              ),
            where: field(j, ^foreign_key) == ^resource_id,
            where: ^access in j.access
          )

        Repo.exists?(query)

      nil ->
        false
    end
  end

  @doc """
  Invites `email` to the team. With `invited_by: user_id` (an inviter who
  is not root), the inviter's membership of the team's organization is
  locked and their admin or manager role checked again in the transaction
  (`Organizations.lock_role_in?/3`): no invitation is issued after their
  access ended or their role changed, so ending their membership revokes
  every invitation they sent themselves. Once written, the invitation is
  rolled back if their membership expired meanwhile, by the database clock
  (`Organizations.lock_membership_active_at/4`). Returns `{:error, :unauthorized}`
  when they may not invite any more.

  An invitation sent by a support member (a membership from a support
  grant) or by a manager of the organization's network excludes network
  staff (`excludes_staff`): `accept_invitation/2` refuses it to network
  admins and managers without an active permanent membership of the
  organization, who reach it with support access, not through a standalone
  team membership. The inviter's networks_users
  row is locked before their membership, as the global lock order requires.
  """
  def add_invitation_to_team(_organization_id, team_id, email, role \\ :member, opts \\ []) do
    token =
      :crypto.strong_rand_bytes(16)
      |> Base.url_encode64(padding: false)

    Ecto.Multi.new()
    # 0a) The inviter's network role, locked before their membership
    |> Ecto.Multi.run(:inviter_network_role, fn _repo, _changes ->
      {:ok, opts[:invited_by] && lock_network_role(team_id, opts[:invited_by])}
    end)
    # 0) The inviter may still invite
    |> Ecto.Multi.run(:check_inviter, fn _repo, _changes ->
      inviter_id = opts[:invited_by]
      team = inviter_id && get_team(team_id)

      cond do
        is_nil(inviter_id) ->
          {:ok, :no_inviter_check}

        team &&
            Castmill.Organizations.lock_role_in?(team.organization_id, inviter_id, [
              :admin,
              :manager
            ]) ->
          {:ok, :authorized}

        true ->
          {:error, :unauthorized}
      end
    end)
    # 1) Check if the user is already in the team
    |> Ecto.Multi.run(:check_membership, fn _repo, _changes ->
      if user_in_team?(team_id, email) do
        {:error, :already_member}
      else
        {:ok, :no_conflict}
      end
    end)
    # 2) Check if there's already an active "invited" row
    |> Ecto.Multi.run(:check_existing_invite, fn _repo, _changes ->
      existing =
        Repo.get_by(Invitation,
          team_id: team_id,
          email: email,
          status: "invited"
        )

      if existing do
        {:error, :already_invited}
      else
        {:ok, :no_conflict}
      end
    end)
    # 3) Insert the new invitation row
    |> Ecto.Multi.insert(:invitation, fn changes ->
      %Invitation{}
      |> Invitation.changeset(%{
        team_id: team_id,
        email: email,
        token: token,
        role: role
        # status defaults to "invited", unless you override it
      })
      # On the database clock, as membership expiry and `ended_at` are, so
      # cleanup's revoked window holds it whatever the app node's clock says
      |> Ecto.Changeset.put_change(:inserted_at, Repo.db_now())
      |> Ecto.Changeset.put_change(:invited_by_id, opts[:invited_by])
      |> Ecto.Changeset.put_change(
        :excludes_staff,
        excludes_staff?(team_id, opts[:invited_by], changes)
      )
    end)
    # 3b) The inviter's membership did not expire before the invitation was
    #     written (cleanup revokes only invitations sent while it lasted)
    |> Ecto.Multi.run(:check_inviter_deadline, fn _repo, changes ->
      case changes do
        %{check_inviter: :authorized, invitation: invitation} ->
          team = get_team(team_id)

          if Castmill.Organizations.lock_membership_active_at(
               team.organization_id,
               opts[:invited_by],
               invitation.inserted_at
             ),
             do: {:ok, :authorized},
             else: {:error, :unauthorized}

        _ ->
          {:ok, :no_inviter_check}
      end
    end)
    # 4) Execute the DB transaction
    |> Repo.transaction()
    # 5) Send the invitation email only if the transaction succeeds
    |> case do
      {:ok, %{invitation: invitation}} ->
        # Transaction committed successfully;
        # now we can send the email outside the transaction.
        # Get team info for email
        team = get_team(team_id)
        organization = Castmill.Organizations.get_organization(team.organization_id)
        network = Castmill.Networks.get_network(organization.network_id)

        send_invitation_email(network, team.name, email, token)

        # Send notification if user exists
        case Castmill.Accounts.get_user_by_email(email) do
          nil ->
            # User doesn't exist yet, no notification to send
            :ok

          user ->
            # User exists, send notification
            Castmill.Notifications.Events.notify_team_invitation(
              user.id,
              team.name,
              team_id,
              token
            )
        end

        {:ok, invitation.token}

      {:error, step, :unauthorized, _changes}
      when step in [:check_inviter, :check_inviter_deadline] ->
        {:error, :unauthorized}

      # If membership check failed:
      {:error, :check_membership, :already_member, _changes} ->
        {:error, :already_member}

      # If there's already an active invitation:
      {:error, :check_existing_invite, :already_invited, _changes} ->
        {:error, :already_invited}

      # If inserting the invitation failed (e.g. a constraint error):
      {:error, :invitation, changeset, _changes} ->
        {:error, changeset}
    end
  end

  def user_in_team?(team_id, email) do
    # Suppose you can map email -> user.id, then check teams_users to see if
    # that user already exists for the given team:
    from(tu in TeamsUsers,
      as: :teams_users,
      join: u in "users",
      on: u.id == tu.user_id,
      where: tu.team_id == ^team_id and u.email == ^email
    )
    |> TeamsUsers.without_expired_organization()
    |> Repo.exists?()
  end

  defp send_invitation_email(network, team_name, email, token) do
    brand = Castmill.EmailBrand.for_network(network)
    subject = "You have been invited to a Team on #{brand.name}"

    {html_body, text_body} =
      Castmill.EmailRenderer.render_team_invite(
        team_name,
        email,
        token,
        brand.dashboard_url || network.domain,
        brand
      )

    deliver(email, subject, html_body, text_body, brand)
  end

  # Delivers the email using the application mailer, sent as `brand`.
  defp deliver(recipient, subject, html_body, text_body, brand) do
    email =
      Email.new()
      |> Email.to(recipient)
      |> Castmill.EmailBrand.put_sender(brand)
      |> Email.subject(subject)
      |> Email.html_body(html_body)
      |> Email.text_body(text_body)

    EmailDelivery.deliver(email, context: "teams.invitation")
  end

  def get_invitation(token) do
    from(i in Invitation,
      where: i.token == ^token,
      join: t in assoc(i, :team),
      join: o in assoc(t, :organization),
      preload: [team: {t, organization: o}]
    )
    |> Repo.one()
  end

  def get_invitation_by_email(email) do
    from(i in Invitation,
      where: i.email == ^email,
      join: t in assoc(i, :team),
      preload: [team: t]
    )
    |> Repo.one()
  end

  # Accepts an invitation by updating the status of the invitation to accepted and
  # adding the user to the team.
  #
  # Only a pending, unexpired invitation is accepted. The team row is locked
  # (`FOR KEY SHARE`) first, then the invitation is marked accepted (locking
  # its row) before the team membership is added, so ending the
  # user's organization access, which deletes their pending invitations and
  # then their team memberships, never leaves a membership behind.
  def accept_invitation(token, user_id) do
    Repo.transaction(fn ->
      # Locked first, so the email cannot change until this commits.
      email = Castmill.Accounts.lock_user_email(user_id)

      # For an invitation that excludes staff, whether the user is staff
      # without a permanent membership, read from rows locked before the
      # invitation row (the global lock order) so it holds until this commits.
      staff_invitee? =
        case Repo.one(
               from(i in Invitation,
                 where: i.token == ^token,
                 select: {i.excludes_staff, i.team_id}
               )
             ) do
          {excludes_staff, team_id} ->
            staff_invitee? =
              excludes_staff and staff_without_permanent_membership?(team_id, user_id)

            # The team row before the invitation row (the lock order): the
            # team membership's foreign key takes this `KEY SHARE` lock, and
            # team deletion locks the team before its cascade reaches the
            # invitation, so taking it after the invitation could deadlock.
            lock_team_key(team_id)
            staff_invitee?

          nil ->
            false
        end

      case Repo.update_all(
             from(i in Invitation,
               where: i.token == ^token and i.status == "invited",
               select: i
             ),
             set: [status: "accepted"]
           ) do
        {1, [invitation]} ->
          cond do
            # Judged once every lock is held, so waiting for them counts.
            Repo.expired?(invitation.expires_at) ->
              Repo.rollback("Invalid token")

            # Only the account with the email it was sent to may accept it.
            not Castmill.Accounts.invitation_email?(invitation.email, email) ->
              Repo.rollback(:email_mismatch)

            # An invitation gives access to someone else: its sender may not
            # accept it, whatever their account's email is now.
            invitation.invited_by_id == user_id ->
              Repo.rollback(:own_invitation)

            # Staff join with support access, never through an invitation
            # that excludes them, whatever their account's email is now.
            invitation.excludes_staff and staff_invitee? ->
              Repo.rollback(:staff_invitee)

            true ->
              # Convert atom role to string for add_user_to_team
              role = Atom.to_string(invitation.role)

              case add_user_to_team(invitation.team_id, user_id, role) do
                {:ok, _} -> invitation
                {:error, changeset} -> Repo.rollback(changeset)
              end
          end

        _ ->
          Repo.rollback("Invalid token")
      end
    end)
    |> case do
      {:error, reason} ->
        {:error, reason}

      {:ok, invitation} ->
        # Send notification to team members that invitation was accepted
        user = Castmill.Accounts.get_user(user_id)
        team = get_team(invitation.team_id)

        if user && team do
          Castmill.Notifications.Events.notify_invitation_accepted(
            user.name,
            user_id,
            nil,
            invitation.team_id
          )
        end

        {:ok, invitation}
    end
  end

  # Locks the team row `FOR KEY SHARE` (what a foreign key to it takes)
  # until the transaction commits, so a deletion of the team waits for it.
  defp lock_team_key(team_id) do
    Repo.one(from(t in Team, where: t.id == ^team_id, select: t.id, lock: "FOR KEY SHARE"))
  end

  # The team's organization and its network.
  defp team_organization(team_id) do
    Repo.one(
      from(t in Team,
        join: o in assoc(t, :organization),
        where: t.id == ^team_id,
        select: {o.id, o.network_id}
      )
    ) || {nil, nil}
  end

  # The user's role in the network of the team's organization, locked
  # (`Networks.lock_network_role/2`) until the transaction commits.
  defp lock_network_role(team_id, user_id) do
    {_organization_id, network_id} = team_organization(team_id)
    network_id && Castmill.Networks.lock_network_role(user_id, network_id)
  end

  # Whether the user is an admin or manager of the network of the team's
  # organization without an active permanent membership of it. Their
  # networks_users row, then their membership row, are locked (the global
  # lock order) until the transaction commits.
  defp staff_without_permanent_membership?(team_id, user_id) do
    {organization_id, network_id} = team_organization(team_id)

    network_id != nil and
      Castmill.Networks.lock_network_role(user_id, network_id) in [:admin, :manager] and
      not Castmill.Organizations.OrganizationsUsers.permanent?(
        Castmill.Organizations.lock_membership_active_at(organization_id, user_id)
      )
  end

  # Whether the invitation's sender (authorized, so their membership row is
  # locked) is a network manager or a support member: its invitation then
  # excludes network staff, as a manager's organization invitation does.
  defp excludes_staff?(_team_id, _inviter_id, %{check_inviter: :no_inviter_check}), do: false

  defp excludes_staff?(team_id, inviter_id, %{inviter_network_role: network_role}) do
    network_role == :manager or
      Repo.exists?(
        # membership-scope: all (the locked row whose role was just checked)
        from(ou in Castmill.Organizations.OrganizationsUsers,
          join: t in Team,
          on: t.organization_id == ou.organization_id,
          where: t.id == ^team_id and ou.user_id == ^inviter_id,
          where: not is_nil(ou.support_grant_id)
        )
      )
  end

  # Rejects an invitation by updating the status to rejected
  def reject_invitation(token) do
    case get_invitation(token) do
      nil ->
        {:error, "Invalid token"}

      invitation ->
        if invitation.status != "invited" do
          {:error, "Invitation already #{invitation.status}"}
        else
          from(i in Invitation,
            where: i.token == ^token
          )
          |> Repo.update_all(set: [status: "rejected"])

          {:ok, invitation}
        end
    end
  end

  # List invitations for a given team, we need to support pagination, and search
  def list_invitations(
        %{
          team_id: team_id,
          search: search,
          page: page,
          page_size: page_size
        } = params
      ) do
    offset = if page_size == nil, do: 0, else: max((page - 1) * page_size, 0)

    from(i in Invitation,
      where: i.team_id == ^team_id,
      where: ilike(i.email, ^"%#{search}%"),
      order_by: [desc: i.inserted_at],
      limit: ^page_size,
      offset: ^offset
    )
    |> QueryHelpers.maybe_sort_by_updated_at(params)
    |> Repo.all()
  end

  def count_invitations(%{team_id: team_id, search: search}) do
    from(i in Invitation,
      where: i.team_id == ^team_id,
      where: ilike(i.email, ^"%#{search}%")
    )
    |> Repo.aggregate(:count, :id)
  end

  def remove_invitation_from_team(team_id, invitation_id) do
    case Repo.get_by(Invitation, id: invitation_id, team_id: team_id) do
      nil ->
        {:error, :not_found}

      invitation ->
        Repo.delete(invitation)
    end
  end
end

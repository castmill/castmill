defmodule Castmill.Organizations do
  @moduledoc """
  The Organizations context.
  """

  import Ecto.Query, warn: false
  alias Castmill.Repo

  alias Castmill.Organizations.Organization
  alias Castmill.Organizations.OrganizationsUsersAccess
  alias Castmill.Organizations.OrganizationsUsers
  alias Castmill.Organizations.OrganizationsInvitation
  alias Castmill.Organizations.ResourceSharing
  alias Castmill.Protocol.Access
  alias Castmill.QueryHelpers
  alias Castmill.EmailDelivery

  alias Swoosh.Email

  require Logger

  defimpl Access, for: Organization do
    def canAccess(organization, user, _action) do
      if is_nil(user) do
        {:error, "No user provided"}
      else
        network_admin = Castmill.Organizations.get_organizations_user(organization.id, user.id)

        if network_admin !== nil do
          # TODO: check if the user has access for the action
          {:ok, true}
        else
          {:ok, false}
        end
      end
    end
  end

  @doc """
  Returns the list of organizations.

  ## Examples

      iex> list_organizations()
      [%Organization{}, ...]

  """
  def list_organizations(%{search: search, page: page, page_size: page_size} = params) do
    offset = if is_nil(page_size), do: 0, else: max((page - 1) * page_size, 0)

    Organization.base_query()
    |> QueryHelpers.where_name_like(search)
    |> apply_sorting(params)
    |> Ecto.Query.limit(^page_size)
    |> Ecto.Query.offset(^offset)
    |> Repo.all()
  end

  def list_organizations(organization_id) do
    query =
      from(organization in Organization,
        where: organization.organization_id == ^organization_id,
        select: organization
      )

    Repo.all(query)
  end

  def list_organizations do
    Repo.all(Organization)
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

  def count_organizations(%{search: search}) do
    Organization.base_query()
    |> QueryHelpers.where_name_like(search)
    |> Repo.aggregate(:count, :id)
  end

  @doc """
  List all organizations a user is part of.

  When `network_id` is provided, only returns organizations belonging to that network.
  This is used to scope results to the network the user is currently accessing
  (determined by the request's Origin domain).
  """
  def list_user_organizations(user_id, network_id \\ nil) do
    query =
      from(ou in OrganizationsUsers,
        join: o in Organization,
        on: ou.organization_id == o.id,
        where: ou.user_id == ^user_id,
        where:
          is_nil(ou.expires_at) or
            ou.expires_at > fragment("(statement_timestamp() AT TIME ZONE 'UTC')"),
        select: o
      )

    query =
      if network_id do
        from([ou, o] in query, where: o.network_id == ^network_id)
      else
        query
      end

    Repo.all(query)
  end

  @doc """
  Gets a single organization.

  Raises `Ecto.NoResultsError` if the Organization does not exist.

  ## Examples

      iex> get_organization!(123)
      %Organization{}

      iex> get_organization!(456)
      ** (Ecto.NoResultsError)

  """
  def get_organization!(id), do: Repo.get!(Organization, id)

  @doc """
  Gets a single organization.

  Returns nil if the Organization does not exist.

  ## Examples

      iex> get_organization(123)
      %Organization{}

      iex> get_organization(456)
      nil
  """
  def get_organization(id), do: Repo.get(Organization, id)

  @doc """
  Creates a organization.

  ## Examples

      iex> create_organization(%{field: value})
      {:ok, %Organization{}}

      iex> create_organization(%{field: bad_value})
      {:error, %Ecto.Changeset{}}

  """
  def create_organization(attrs \\ %{}) do
    network_id = attrs["network_id"] || attrs[:network_id]
    name = attrs["name"] || attrs[:name]

    Repo.transaction(fn ->
      # Lock existing organizations with the same name_lower in this network
      # This prevents race conditions when creating organizations with the same case-insensitive name
      if network_id && name do
        name_lower = String.downcase(String.trim(name))

        from(o in Organization,
          where: o.network_id == ^network_id and o.name_lower == ^name_lower,
          lock: "FOR UPDATE"
        )
        |> Repo.all()
      end

      # Now insert - if there was a conflict, the lock ensures we see it
      case %Organization{}
           |> Organization.changeset(attrs)
           |> Repo.insert() do
        {:ok, organization} -> organization
        {:error, changeset} -> Repo.rollback(changeset)
      end
    end)
  end

  @doc """
  Updates a organization.

  ## Examples

      iex> update_organization(organization, %{field: new_value})
      {:ok, %Organization{}}

      iex> update_organization(organization, %{field: bad_value})
      {:error, %Ecto.Changeset{}}

  """
  def update_organization(%Organization{} = organization, attrs) do
    Repo.transaction(fn ->
      # Lock the organization and read its current network: `organization`
      # may be stale (e.g. it moved to another network since it was loaded).
      network_id = lock_organization_network(organization.id, attrs["name"] || attrs[:name])

      # Now update - if there was a conflict, the lock ensures we see it
      case organization
           |> Organization.changeset(attrs)
           |> Repo.update() do
        {:ok, updated_organization} ->
          move_stored_assets(organization.id, network_id)
          updated_organization

        {:error, changeset} ->
          Repo.rollback(changeset)
      end
    end)
  end

  # Locks the organization and, when it is being renamed, the organization
  # holding the new name in its network, in one statement in id order: two
  # organizations renamed to each other's names lock the same rows in the
  # same order instead of each holding its own row and waiting for the
  # other's (a deadlock). The unique name index still decides the conflict.
  defp lock_organization_network(id, name) do
    query =
      from(o in Organization,
        where: o.id == ^id,
        order_by: o.id,
        lock: "FOR UPDATE",
        select: {o.id, o.network_id}
      )

    query =
      if is_binary(name) do
        name_lower = String.downcase(String.trim(name))
        network = from(o in Organization, where: o.id == ^id, select: o.network_id)

        or_where(
          query,
          [o],
          o.name_lower == ^name_lower and o.network_id in subquery(network)
        )
      else
        query
      end

    Enum.find_value(Repo.all(query), fn {row_id, network_id} -> row_id == id && network_id end)
  end

  # Widget designer uploads record their organization's network (they outlive
  # the organization, counting there), so they follow it to another network.
  # The network is read from the organization's row as just written (the
  # updated struct keeps a stale network when the update did not set it).
  defp move_stored_assets(id, previous_network_id) do
    network_id = Repo.one(from(o in Organization, where: o.id == ^id, select: o.network_id))

    if network_id != previous_network_id do
      Repo.update_all(
        from(a in Castmill.Widgets.WidgetStoredAsset, where: a.organization_id == ^id),
        set: [network_id: network_id]
      )
    end
  end

  @doc """
  Deletes an organization and everything in it, for good:

    * its devices are removed first, and their players are told to reset
      once the deletion is committed;
    * its copied feed media and their stored files are deleted (files other
      records still use are kept);
    * the organization and all its resources are deleted (database cascade),
      with its agents' users;
    * once committed, its former members are notified, its media files are
      deleted from storage and the `:organization_deleted` hook runs (e.g.
      to cancel a subscription).

  Organizations with child organizations are refused
  (`{:error, :has_child_organizations}`): delete the children first.
  `opts` may give the `:actor_id` for device removal notifications.
  """
  def delete_organization(%Organization{} = organization, opts \\ []),
    do: delete_organization(organization, opts, 3)

  defp delete_organization(%Organization{} = organization, opts, attempts) do
    case Repo.transaction(fn -> remove_organization(organization) end) do
      {:ok, removed} ->
        {:ok, after_organization_removed(organization, removed, opts)}

      {:error, :feeds_changed} when attempts > 1 ->
        delete_organization(organization, opts, attempts - 1)

      error ->
        error
    end
  end

  @doc false
  # The database part of `delete_organization/2`, inside the caller's
  # transaction (account deletion uses it too). Rolls back with
  # `:not_found`, `:feeds_changed` (retry) or `:has_child_organizations`.
  # Once committed, pass the result to `after_organization_removed/3`.
  def remove_organization(%Organization{id: id} = organization) do
    # Feed media downloads store their object and record its key under the
    # feed's lock (`Feeds.Media`): lock the feeds so no download records a
    # key after the stored objects are collected. A download finishing
    # afterwards finds its media gone and deletes its own object.
    organizations = from(o in Organization, where: o.id == ^id, select: o.id)
    feed_ids = lock_feeds(organizations)

    # Lock the organization so no child organization, file, device or feed
    # can be added while it is checked and its contents are collected.
    Repo.one(from(o in Organization, where: o.id == ^id, lock: "FOR UPDATE")) ||
      Repo.rollback(:not_found)

    if feeds_changed?(organizations, feed_ids), do: Repo.rollback(:feeds_changed)

    if Repo.exists?(from(o in Organization, where: o.organization_id == ^id)),
      do: Repo.rollback(:has_child_organizations)

    devices = Repo.all(from(d in Castmill.Devices.Device, where: d.organization_id == ^id))
    members = member_ids(id)

    cleanups =
      stored_objects(
        [id],
        from(w in Castmill.Widgets.Widget, where: w.organization_id == ^id),
        from(a in Castmill.Widgets.WidgetStoredAsset, where: a.organization_id == ^id)
      )

    Enum.each(devices, &Repo.delete!/1)

    delete_feed_media([id])

    # Agent users belong to exactly one organization, remove them too
    from(u in Castmill.Accounts.User,
      join: a in Castmill.Agents.Agent,
      on: a.user_id == u.id,
      where: a.organization_id == ^id
    )
    |> Repo.delete_all()

    case Repo.delete(organization) do
      {:ok, deleted} ->
        %{
          deleted: deleted,
          devices: devices,
          members: members,
          cleanup_ids: Castmill.StorageCleanups.record(cleanups)
        }

      {:error, changeset} ->
        Repo.rollback(changeset)
    end
  end

  @doc false
  # What `delete_organization/2` does once the removal is committed.
  # Returns the deleted organization.
  def after_organization_removed(%Organization{} = organization, removed, opts \\ []) do
    # Players reset now that their devices are gone.
    Enum.each(removed.devices, &Castmill.Devices.broadcast_removal/1)

    # Organization notifications cannot reference the deleted
    # organization: each former member is told directly instead.
    Enum.each(
      removed.members,
      &Castmill.Notifications.Events.notify_organization_deleted(
        &1,
        organization.name,
        length(removed.devices),
        Keyword.get(opts, :actor_id)
      )
    )

    # Delete the stored objects now; anything that fails stays recorded
    # and is retried by the daily maintenance job.
    Castmill.StorageCleanups.run_soon(removed.cleanup_ids)

    Castmill.Hooks.trigger_hook(:organization_deleted, %{
      organization_id: organization.id,
      network_id: organization.network_id
    })

    removed.deleted
  end

  @doc false
  # Deleting organizations (`remove_organization/1`, `Networks.delete_network/1`)
  # locks their feeds first, in id order, then the organizations: feed media
  # downloads (`Feeds.Media`) hold the feed's lock before they lock the
  # organization (storage reservation), so the reverse order could deadlock.
  # `organizations` is a query selecting organization ids. Returns the ids of
  # the locked feeds.
  def lock_feeds(organizations) do
    from(f in Castmill.Feeds.Feed,
      where: f.organization_id in subquery(organizations),
      order_by: f.id,
      lock: "FOR UPDATE",
      select: f.id
    )
    |> Repo.all()
  end

  @doc false
  # Whether, once the organizations are locked, they have a feed that
  # `lock_feeds/1` did not lock (created in between). Feed writers lock the
  # feed and then reference the organization, so waiting for it now could
  # deadlock: the caller starts again instead, locking it first.
  def feeds_changed?(organizations, feed_ids) do
    Repo.exists?(
      from(f in Castmill.Feeds.Feed,
        where: f.organization_id in subquery(organizations) and f.id not in ^feed_ids
      )
    )
  end

  # Members to notify (agents' users are deleted with the organization).
  defp member_ids(organization_id) do
    from(ou in OrganizationsUsers,
      left_join: a in Castmill.Agents.Agent,
      on: a.user_id == ou.user_id and a.organization_id == ^organization_id,
      where: ou.organization_id == ^organization_id and is_nil(a.id),
      select: ou.user_id
    )
    |> Repo.all()
  end

  @doc false
  # The stored objects to record (`Castmill.StorageCleanups`) before deleting
  # the organizations `organization_ids` (alone or with their network): their
  # media files, copied feed media, the staged inputs of their unfinished
  # media uploads (ready and failed medias' were recorded when they ended),
  # and the widget assets of `widgets` and `stored_assets`
  # (`widget_stored_objects/2`).
  def stored_objects(organization_ids, widgets, stored_assets) do
    files =
      from(f in Castmill.Files.File,
        where: f.organization_id in ^organization_ids,
        select: {f.uri, f.organization_id}
      )
      |> Repo.all()
      |> Enum.map(fn {uri, org_id} ->
        {"file", %{"uri" => uri, "organization_id" => org_id}}
      end)

    feed_media =
      from(m in Castmill.Feeds.FeedMedia,
        where: m.organization_id in ^organization_ids and not is_nil(m.storage_key),
        distinct: true,
        select: m.storage_key
      )
      |> Repo.all()
      |> Enum.map(&{"feed_media", %{"key" => &1}})

    staged_uploads =
      from(m in Castmill.Resources.Media,
        where:
          m.organization_id in ^organization_ids and m.status in [:uploading, :transcoding] and
            not is_nil(m.upload_uri),
        select: m.upload_uri
      )
      |> Repo.all()
      |> Enum.map(&{"staged_upload", %{"uri" => &1}})

    files ++ feed_media ++ widget_stored_objects(widgets, stored_assets) ++ staged_uploads
  end

  @doc false
  # Feed media records are kept (unlinked) when their organization goes:
  # deletes those of `organization_ids`, whose stored objects
  # `stored_objects/3` recorded.
  def delete_feed_media(organization_ids) do
    Repo.delete_all(
      from(m in Castmill.Feeds.FeedMedia, where: m.organization_id in ^organization_ids)
    )
  end

  @doc false
  # The stored objects to record (`Castmill.StorageCleanups`) before deleting
  # the widgets of the query `widgets` and the widget designer uploads of the
  # query `stored_assets` (e.g. with their organization or network): the
  # widgets' assets, and the uploads and their version/draft assets. Those may
  # be shared with widgets that outlive them, so they are released by
  # reference (`Castmill.Widgets.Packages.release_assets/3`).
  def widget_stored_objects(widgets, stored_assets) do
    widgets = widgets |> select([w], {w.id, w.slug}) |> Repo.all()
    widget_assets = Enum.map(widgets, fn {_id, slug} -> {"widget_assets", %{"slug" => slug}} end)

    designer_assets =
      stored_assets
      |> select([a], a.key)
      |> Repo.all()
      |> Kernel.++(
        Enum.flat_map(widgets, fn {id, _slug} -> Castmill.Widgets.Packages.asset_keys(id) end)
      )
      |> Enum.uniq()
      |> Enum.group_by(&Castmill.Widgets.Packages.key_owner/1)
      |> Enum.reject(fn {slug, _keys} -> is_nil(slug) end)
      |> Enum.map(fn {slug, keys} -> {"widget_asset_keys", %{"slug" => slug, "keys" => keys}} end)

    widget_assets ++ designer_assets
  end

  @doc """
  Blocks an organization with an optional reason.

  ## Examples

      iex> block_organization(organization, "Violation of terms")
      {:ok, %Organization{}}

      iex> block_organization(organization, "Violation of terms")
      {:error, %Ecto.Changeset{}}

  """
  def block_organization(%Organization{} = organization, reason \\ nil) do
    organization
    |> Organization.block_changeset(%{
      blocked_at: DateTime.utc_now(),
      blocked_reason: reason
    })
    |> Repo.update()
  end

  @doc """
  Unblocks an organization.

  ## Examples

      iex> unblock_organization(organization)
      {:ok, %Organization{}}

      iex> unblock_organization(organization)
      {:error, %Ecto.Changeset{}}

  """
  def unblock_organization(%Organization{} = organization) do
    organization
    |> Organization.block_changeset(%{
      blocked_at: nil,
      blocked_reason: nil
    })
    |> Repo.update()
  end

  @doc """
  Returns an `%Ecto.Changeset{}` for tracking organization changes.

  ## Examples

      iex> change_organization(organization)
      %Ecto.Changeset{data: %Organization{}}

  """
  def change_organization(%Organization{} = organization, attrs \\ %{}) do
    Organization.changeset(organization, attrs)
  end

  @doc """
    Complete the onboarding process for an organization by setting its name
    and marking onboarding as completed.
  """
  def complete_onboarding(organization_id, name) do
    case get_organization(organization_id) do
      nil ->
        {:error, :not_found}

      organization ->
        update_organization(organization, %{
          name: name,
          onboarding_completed: true
        })
    end
  end

  @doc """
    Sets the role of a user in an organization.
  """
  def set_user_role(organization_id, user_id, role) do
    update_role(organization_id, user_id, role)
  end

  @doc """
    Returns the role of a given user in an organization.

    ## Examples

        iex> get_user_role(organization_id, user_id)
        "admin"
  """
  def get_user_role(organization_id, user_id) do
    organization_user = get_organizations_user(organization_id, user_id)

    if organization_user != nil do
      organization_user.role
    else
      nil
    end
  end

  def is_admin?(organization_id, user_id) do
    role = get_user_role(organization_id, user_id)
    role == :admin
  end

  def is_manager?(organization_id, user_id) do
    role = get_user_role(organization_id, user_id)
    role == :manager
  end

  # An addon role also matches the core role whose permissions it has.
  def has_any_role?(organization_id, user_id, roles) do
    role = get_user_role(organization_id, user_id)
    roles = Enum.map(roles, &normalize_role_input/1)

    role != nil and
      (role in roles or Castmill.Organizations.Role.permissions_role(role) in roles)
  end

  defp normalize_role_input(nil), do: nil

  # Core and addon role names; unknown names match no role.
  defp normalize_role_input(role) when is_binary(role) do
    case Castmill.Organizations.Role.cast(role) do
      {:ok, role} -> role
      :error -> role
    end
  end

  defp normalize_role_input(role), do: role

  @doc """
    Gives access for a given resource type and action
  """
  def give_access(organization_id, user_id, resource_type, action) do
    Repo.insert!(
      %OrganizationsUsersAccess{
        access: "#{resource_type}:#{action}",
        organization_id: organization_id,
        user_id: user_id
      },
      on_conflict: :nothing
    )
  end

  @doc """
    Removes access for a given resource type and action
  """
  def remove_access(organization_id, user_id, resource_type, action) do
    Repo.delete_all(
      from(oua in OrganizationsUsersAccess,
        where:
          oua.organization_id == ^organization_id and oua.user_id == ^user_id and
            oua.access == ^"#{resource_type}:#{action}"
      )
    )
  end

  @doc """
    Checks if the user has access to a fiven resource type and action in the given
    organization or in any of its parents organizations hierarchy
  """
  def has_access(organization_id, user_id, resource_type, action) do
    if expired_membership?(organization_id, user_id) do
      false
    else
      do_has_access(organization_id, user_id, resource_type, action)
    end
  end

  defp expired_membership?(organization_id, user_id) do
    from(ou in OrganizationsUsers,
      where: ou.organization_id == ^organization_id and ou.user_id == ^user_id,
      where:
        not is_nil(ou.expires_at) and
          ou.expires_at <= fragment("(statement_timestamp() AT TIME ZONE 'UTC')")
    )
    |> Repo.exists?()
  end

  defp do_has_access(organization_id, user_id, resource_type, action) do
    # Get user's role in the organization
    role = get_user_role(organization_id, user_id)

    # Convert string resource_type to atom for permission matrix
    resource_atom =
      case resource_type do
        "playlists" -> :playlists
        "medias" -> :medias
        "channels" -> :channels
        "devices" -> :devices
        "teams" -> :teams
        "widgets" -> :widgets
        "layouts" -> :layouts
        "feeds" -> :feeds
        "automations" -> :automations
        _ -> nil
      end

    # Convert action to atom safely and map controller actions to permission matrix actions
    action_atom =
      case action do
        # Map controller index action to list permission
        :index -> :list
        :show -> :show
        :create -> :create
        :update -> :update
        :delete -> :delete
        "index" -> :list
        "show" -> :show
        "create" -> :create
        "update" -> :update
        "delete" -> :delete
        # Map device-specific actions to standard permission actions
        :get_channels -> :show
        :add_channel -> :update
        :remove_channel -> :update
        :send_command -> :update
        :get_cache -> :show
        :delete_cache -> :update
        :list_events -> :show
        :delete_events -> :update
        :get_telemetry -> :show
        :get_timers -> :show
        :set_timers -> :update
        :get_schedule -> :show
        :get_automations -> :show
        :set_schedule -> :update
        # Keep other atoms as-is
        a when is_atom(a) -> a
        _ -> :unknown
      end

    # First check the new permission matrix if we have a valid role, resource, and recognized action
    if role != nil and resource_atom != nil and action_atom != :unknown do
      # Use the new centralized permission matrix
      Castmill.Authorization.Permissions.can?(role, resource_atom, action_atom)
    else
      # Fallback to old behavior for legacy resources or explicit database permissions
      cond do
        is_admin?(organization_id, user_id) ->
          true

        resource_type == "teams" and action == :create and is_manager?(organization_id, user_id) ->
          true

        true ->
          query =
            from(oua in OrganizationsUsersAccess,
              join: o in Organization,
              on: oua.organization_id == o.id,
              left_join: ou in OrganizationsUsers,
              on: ou.organization_id == oua.organization_id and ou.user_id == oua.user_id,
              where:
                oua.user_id == ^user_id and oua.access == ^"#{resource_type}:#{action}" and
                  (o.id == ^organization_id or o.organization_id == ^organization_id) and
                  (is_nil(ou.user_id) or is_nil(ou.expires_at) or
                     ou.expires_at > fragment("(statement_timestamp() AT TIME ZONE 'UTC')")),
              select: oua
            )

          if is_nil(Repo.one(query)) do
            # Check if parent organization has access recursively
            organization = Repo.get!(Organization, organization_id)

            if organization.organization_id != nil do
              has_access(organization.organization_id, user_id, resource_type, action)
            else
              false
            end
          else
            true
          end
      end
    end
  end

  # TODO: We need a has_access function that checks if the user has access to an actual resource
  # like for example a specific device, media or playlist. This is not implemented yet.

  alias Castmill.Accounts.User

  @doc """
  Returns the list of users.

  ## Examples

      iex> list_users()
      [%User{}, ...]

  """
  def list_users(params) when is_map(params) do
    # define sensible defaults for all these optional params
    defaults = %{
      organization_id: nil,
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
          organization_id: organization_id,
          search: search,
          page: page,
          page_size: page_size
        } = params
      ) do
    offset = if page_size == nil, do: 0, else: max((page - 1) * page_size, 0)

    users =
      OrganizationsUsers.base_query()
      |> OrganizationsUsers.where_organization_id(organization_id)
      |> OrganizationsUsers.active()
      |> join(:inner, [ou], u in assoc(ou, :user), as: :user)
      |> exclude_agent_users()
      |> maybe_search_by_user_name(search)
      |> apply_users_sorting(params)
      |> Ecto.Query.limit(^page_size)
      |> Ecto.Query.offset(^offset)
      |> select([organizations_users: ou, user: u], %{
        user_id: ou.user_id,
        role: ou.role,
        expires_at: ou.expires_at,
        inserted_at: ou.inserted_at,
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
        organization_id: organization_id,
        search: search
      }) do
    OrganizationsUsers.base_query()
    |> OrganizationsUsers.where_organization_id(organization_id)
    |> OrganizationsUsers.active()
    |> join(:inner, [ou], u in assoc(ou, :user), as: :user)
    |> exclude_agent_users()
    |> maybe_search_by_user_name(search)
    |> Repo.aggregate(:count, :user_id)
  end

  # AI agents are organization members too, but they are managed from the
  # Agents page (see Castmill.Agents) and are not listed as regular members.
  defp exclude_agent_users(query) do
    from([user: u] in query, where: u.is_agent == false)
  end

  defp maybe_search_by_user_name(query, nil), do: query
  defp maybe_search_by_user_name(query, ""), do: query

  defp maybe_search_by_user_name(query, search) do
    from [user: u] in query,
      where: ilike(u.name, ^"%#{search}%")
  end

  # Helper function to apply sorting to organization users query
  defp apply_users_sorting(query, params) do
    sort_key = Map.get(params, :key)
    sort_direction = Map.get(params, :direction, "ascending")

    sort_dir =
      case sort_direction do
        "ascending" -> :asc
        "descending" -> :desc
        _ -> :asc
      end

    case sort_key do
      "user.name" ->
        Ecto.Query.order_by(query, [organizations_users: _ou, user: u], [{^sort_dir, u.name}])

      "role" ->
        Ecto.Query.order_by(query, [organizations_users: ou, user: _u], [{^sort_dir, ou.role}])

      "inserted_at" ->
        Ecto.Query.order_by(query, [organizations_users: ou, user: _u], [
          {^sort_dir, ou.inserted_at}
        ])

      "updated_at" ->
        Ecto.Query.order_by(query, [organizations_users: ou, user: _u], [
          {^sort_dir, ou.updated_at}
        ])

      _ ->
        # Default sorting by user name ascending
        Ecto.Query.order_by(query, [organizations_users: _ou, user: u], asc: u.name)
    end
  end

  def create_organizations_user(attrs) when is_map(attrs) do
    organization_id = Map.get(attrs, :organization_id) || Map.get(attrs, "organization_id")
    user_id = Map.get(attrs, :user_id) || Map.get(attrs, "user_id")
    role = Map.get(attrs, :role) || Map.get(attrs, "role")

    role = normalize_role_value(role, :member)

    add_user(organization_id, user_id, role)
  end

  def get_organizations_user(organization_id, user_id) do
    OrganizationsUsers.base_query()
    |> OrganizationsUsers.active()
    |> where(
      [organizations_users: ou],
      ou.organization_id == ^organization_id and ou.user_id == ^user_id
    )
    |> Repo.one()
  end

  def create_organizations_invitation(attrs) when is_map(attrs) do
    organization_id = Map.get(attrs, :organization_id) || Map.get(attrs, "organization_id")
    email = Map.get(attrs, :email) || Map.get(attrs, "email")
    role = Map.get(attrs, :role) || Map.get(attrs, "role")
    expires_at = Map.get(attrs, :expires_at) || Map.get(attrs, "expires_at")
    status = Map.get(attrs, :status) || Map.get(attrs, "status")
    token = Map.get(attrs, :token) || Map.get(attrs, "token")

    membership_duration_seconds =
      Map.get(attrs, :membership_duration_seconds, Map.get(attrs, "membership_duration_seconds"))

    desired_expires_at =
      case expires_at do
        %DateTime{} = dt ->
          if DateTime.compare(dt, DateTime.utc_now()) == :lt do
            nil
          else
            dt
          end

        other ->
          other
      end

    params =
      %{
        organization_id: organization_id,
        email: email,
        role: normalize_role_value(role, :member),
        token: token || generate_invitation_token(),
        expires_at: desired_expires_at,
        status: status,
        membership_duration_seconds: membership_duration_seconds
      }
      |> Enum.reject(fn {_key, value} -> is_nil(value) end)
      |> Map.new()

    %OrganizationsInvitation{}
    |> OrganizationsInvitation.changeset(params)
    |> Repo.insert()
    |> case do
      {:ok, invitation} ->
        updated_invitation = maybe_override_invitation_expiration(invitation, expires_at)
        {:ok, updated_invitation}

      error ->
        error
    end
  end

  # Under the same lock as resend_invitation/2, so a resend right after the
  # invite cannot replace its link before it is delivered. Returns
  # `{:error, :busy}` while another invite or resend to the email is delivered.
  def invite_user(organization_id, email, role, membership_duration_seconds \\ nil)

  def invite_user(organization_id, email, role, membership_duration_seconds)
      when is_binary(email) do
    with_invitation_lock(organization_id, email, fn ->
      do_invite_user(organization_id, email, role, membership_duration_seconds)
    end)
  end

  def invite_user(organization_id, email, role, membership_duration_seconds),
    do: do_invite_user(organization_id, email, role, membership_duration_seconds)

  # Whether `extra` more people fit in the organization's `users` quota
  # (AI agents do not count as people).
  defp members_room?(organization_id, extra) do
    members =
      Castmill.Quotas.get_quota_used_for_organization(organization_id, OrganizationsUsers)

    members + extra <= Castmill.Quotas.get_quota_for_organization(organization_id, :users)
  end

  @doc """
  Locks an organization's row (`FOR SHARE`) until the current transaction
  ends, before the transaction locks or writes rows that reference it.
  Deleting an organization locks it and then its rows (cascade): writers
  locking it first too are serialized with the deletion instead of
  deadlocking with it, and they read its current network (a network move
  waits for them). Returns `{:ok, network_id}` or `{:error, :not_found}`.
  """
  def lock_organization(organization_id) do
    from(o in Organization,
      where: o.id == ^organization_id,
      lock: "FOR SHARE",
      select: o.network_id
    )
    |> Repo.all()
    |> case do
      [network_id] -> {:ok, network_id}
      [] -> {:error, :not_found}
    end
  end

  # Invitations and acceptances check the `users` quota and then write: a
  # transaction lock per organization, taken before counting and held until
  # the write commits, keeps them from filling the same place together. It
  # is taken before any invitation row lock, so they always lock in the
  # same order.
  @members_lock_namespace 49_202

  @doc false
  def lock_members(organization_id) do
    {_namespace, key} = invitation_lock_key(organization_id, "")

    Repo.query!("SELECT pg_advisory_xact_lock($1, hashtext($2))", [
      @members_lock_namespace,
      key
    ])

    :ok
  end

  defp active_invitation?(%OrganizationsInvitation{} = invitation),
    do: invitation.status == "invited" and not OrganizationsInvitation.expired?(invitation)

  defp count_pending_invitations(organization_id) do
    now = DateTime.utc_now()

    from(i in OrganizationsInvitation,
      where:
        i.organization_id == ^organization_id and i.status == "invited" and
          (is_nil(i.expires_at) or i.expires_at > ^now),
      select: count(i.id)
    )
    |> Repo.one()
  end

  defp do_invite_user(organization_id, email, role, membership_duration_seconds) do
    token = generate_invitation_token()
    normalized_role = normalize_role_value(role, :member)

    Ecto.Multi.new()
    # 0) The organization's `users` quota counts members and pending invitations
    |> Ecto.Multi.run(:check_quota, fn _repo, _changes ->
      lock_members(organization_id)

      if members_room?(organization_id, count_pending_invitations(organization_id) + 1),
        do: {:ok, :room},
        else: {:error, :quota_exceeded}
    end)
    # 1) Check if the user is already in the organization
    |> Ecto.Multi.run(:check_membership, fn _repo, _changes ->
      if user_in_organization?(organization_id, email) do
        {:error, :already_member}
      else
        {:ok, :no_conflict}
      end
    end)
    # 2) Check if there’s already an active “invited” row
    |> Ecto.Multi.run(:check_existing_invite, fn _repo, _changes ->
      existing =
        Repo.get_by(OrganizationsInvitation,
          organization_id: organization_id,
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
    |> Ecto.Multi.insert(:invitation, fn _changes ->
      %OrganizationsInvitation{}
      |> OrganizationsInvitation.changeset(%{
        organization_id: organization_id,
        email: email,
        token: token,
        role: normalized_role,
        membership_duration_seconds: membership_duration_seconds
        # status defaults to "invited", unless you override it
      })
    end)
    # 4) Store the invitee's in-app notification with the invitation, so a
    #    resend that replaces this link also replaces the notification
    |> Ecto.Multi.run(:notification, fn _repo, %{invitation: invitation} ->
      insert_invitation_notification(
        invitation,
        Castmill.Accounts.get_user_by_email(invitation.email)
      )
    end)
    # 5) Execute the DB transaction
    |> Repo.transaction()
    # 6) Broadcast and email only once the invitation is committed
    |> case do
      {:ok, %{invitation: invitation, notification: notification}} ->
        # The invitation exists even if its email could not be queued
        # (dispatch_invitation/2 logs it); admins can resend it.
        dispatch_invitation(invitation, notification)

        {:ok, invitation.token}

      # The organization's users quota is full (members + pending invitations)
      {:error, :check_quota, :quota_exceeded, _changes} ->
        {:error, :quota_exceeded}

      # If membership check failed:
      {:error, :check_membership, :already_member, _changes} ->
        {:error, :already_member}

      # If there's already an active invitation:
      {:error, :check_existing_invite, :already_invited, _changes} ->
        {:error, :already_invited}

      # If inserting the invitation failed (e.g. a constraint error):
      {:error, :invitation, changeset, _changes} ->
        {:error, changeset}

      {:error, :notification, reason, _changes} ->
        {:error, reason}
    end
  end

  def user_in_organization?(organization_id, email) do
    # Suppose you can map email -> user.id, then check organizations_users to see if
    # that user already exists for the given organization:
    from(ou in OrganizationsUsers,
      join: u in "users",
      on: u.id == ou.user_id,
      where: ou.organization_id == ^organization_id and u.email == ^email,
      where:
        is_nil(ou.expires_at) or
          ou.expires_at > fragment("(statement_timestamp() AT TIME ZONE 'UTC')")
    )
    |> Repo.exists?()
  end

  def list_invitations(params) when is_map(params) do
    # define sensible defaults for all these optional params
    defaults = %{
      organization_id: nil,
      page: 1,
      page_size: 10,
      search: nil,
      filters: nil
    }

    # merge the defaults with whatever keys are passed in params
    merged_params = Map.merge(defaults, params)

    do_list_invitations(merged_params)
  end

  def do_list_invitations(
        %{
          organization_id: organization_id,
          search: search,
          page: page,
          page_size: page_size
        } = params
      ) do
    offset = if page_size == nil, do: 0, else: max((page - 1) * page_size, 0)

    invitations =
      OrganizationsInvitation.base_query()
      |> OrganizationsInvitation.where_organization_id(organization_id)
      |> maybe_search_by_email(search)
      |> Ecto.Query.order_by([d], asc: d.email)
      |> QueryHelpers.maybe_sort_by_updated_at(params)
      |> Ecto.Query.limit(^page_size)
      |> Ecto.Query.offset(^offset)
      |> Repo.all()

    invitations
  end

  def count_invitations(%{
        organization_id: organization_id,
        search: search
      }) do
    OrganizationsInvitation.base_query()
    |> OrganizationsInvitation.where_organization_id(organization_id)
    |> maybe_search_by_email(search)
    |> Repo.aggregate(:count, :email)
  end

  @doc """
  Lists all pending organization invitations across all organizations in a network.
  Used by the network admin dashboard.
  """
  def list_invitations_for_network(network_id) do
    from(i in OrganizationsInvitation,
      join: o in Organization,
      on: o.id == i.organization_id,
      where: o.network_id == ^network_id and i.status == "invited",
      order_by: [desc: i.inserted_at],
      preload: [:organization]
    )
    |> Repo.all()
  end

  @doc """
  Deletes an organization invitation by ID, verifying it belongs to the given network.
  Used by the network admin dashboard.
  """
  def delete_invitation_for_network(invitation_id, network_id) do
    case parse_invitation_id(invitation_id) do
      {:error, :not_found} ->
        {:error, :not_found}

      {:ok, id} ->
        query =
          from(i in OrganizationsInvitation,
            join: o in Organization,
            on: o.id == i.organization_id,
            where: i.id == ^id and o.network_id == ^network_id
          )

        case Repo.one(query) do
          nil -> {:error, :not_found}
          invitation -> Repo.delete(invitation)
        end
    end
  end

  defp maybe_search_by_email(query, nil), do: query
  defp maybe_search_by_email(query, ""), do: query

  defp maybe_search_by_email(query, search) do
    from [organizations_invitations: u] in query,
      where: ilike(u.email, ^"%#{search}%")
  end

  @doc """
  Sends an organization invitation again with a new link. Links in earlier
  emails and notifications stop working, the invitation is valid for another
  7 days, and an expired or declined invitation is reopened. People who
  already have an account also get a new in-app notification, which replaces
  the one for the previous link.

  Returns `{:ok, invitation}`, or `{:error, reason}` where reason is
  `:not_found`, `:already_accepted`, `:already_member`, `:already_invited`
  (a newer invitation for the same email is pending), `:busy` (another invite
  or resend to the same email is being delivered; try again), `:email_not_sent`
  or a changeset.
  """
  def resend_invitation(organization_id, invitation_id) do
    with {:ok, id} <- parse_invitation_id(invitation_id),
         %OrganizationsInvitation{} = invitation <-
           Repo.get_by(OrganizationsInvitation, id: id, organization_id: organization_id) ||
             {:error, :not_found} do
      with_invitation_lock(organization_id, invitation.email, fn ->
        with {:ok, {renewed, deleted, notification}} <- renew_and_replace(organization_id, id) do
          Castmill.Notifications.broadcast_notifications_deleted(deleted)

          case dispatch_invitation(renewed, notification) do
            :ok -> {:ok, renewed}
            {:error, reason} -> {:error, reason}
          end
        end
      end)
    end
  end

  # Under the invitation's row lock, so acceptances are serialized with it:
  # rotates the token and replaces the invitation's notification.
  defp renew_and_replace(organization_id, id) do
    Repo.transaction(fn ->
      lock_members(organization_id)

      invitation =
        Repo.one(
          from(i in OrganizationsInvitation,
            where: i.id == ^id and i.organization_id == ^organization_id,
            lock: "FOR UPDATE"
          )
        )

      with %OrganizationsInvitation{} <- invitation,
           :ok <- check_resendable(invitation),
           :ok <- check_reopen_room(invitation),
           {:ok, renewed} <- renew_invitation(invitation) do
        # By token, so the old notification is found even if its recipient has
        # changed their email address since they were invited.
        deleted =
          Castmill.Notifications.delete_notifications_with_token(
            "organization_invitation",
            invitation.token
          )

        user = Castmill.Accounts.get_user_by_email(invitation.email)

        case insert_invitation_notification(renewed, user) do
          {:ok, notification} -> {renewed, deleted, notification}
          {:error, reason} -> Repo.rollback(reason)
        end
      else
        nil -> Repo.rollback(:not_found)
        {:error, reason} -> Repo.rollback(reason)
      end
    end)
  end

  # Publishing an invitation's link (saving it, broadcasting its notification
  # and queueing its email) happens partly after the commit, and the email
  # queue has its own connection. A session advisory lock per organization and
  # email, held on one connection across all of it, keeps a concurrent invite
  # or resend from replacing the link before it is delivered.
  #
  # The lock is only tried, so requests waiting for it do not hold a pool
  # connection: they retry briefly and then report `{:error, :busy}`.
  @invitation_lock_namespace 49_201
  @invitation_lock_attempts 5
  @invitation_lock_retry_ms 100

  @doc false
  # The advisory lock of an organization's invitations to `email`. UUIDs and
  # emails are compared without case, like PostgreSQL and invite_user/3 do.
  def invitation_lock_key(organization_id, email) do
    organization_id =
      case Ecto.UUID.cast(organization_id) do
        {:ok, uuid} -> uuid
        :error -> to_string(organization_id)
      end

    {@invitation_lock_namespace, "#{organization_id}:#{String.downcase(email)}"}
  end

  defp with_invitation_lock(organization_id, email, fun, attempts \\ @invitation_lock_attempts) do
    {namespace, key} = invitation_lock_key(organization_id, email)

    result =
      Repo.checkout(fn ->
        case Repo.query!("SELECT pg_try_advisory_lock($1, hashtext($2))", [namespace, key]) do
          %{rows: [[true]]} ->
            try do
              {:locked, fun.()}
            after
              Repo.query!("SELECT pg_advisory_unlock($1, hashtext($2))", [namespace, key])
            end

          _ ->
            :busy
        end
      end)

    case result do
      {:locked, value} ->
        value

      :busy when attempts > 1 ->
        Process.sleep(@invitation_lock_retry_ms)
        with_invitation_lock(organization_id, email, fun, attempts - 1)

      :busy ->
        {:error, :busy}
    end
  end

  defp check_resendable(%OrganizationsInvitation{status: "accepted"}),
    do: {:error, :already_accepted}

  defp check_resendable(%OrganizationsInvitation{} = invitation) do
    if user_in_organization?(invitation.organization_id, invitation.email),
      do: {:error, :already_member},
      else: :ok
  end

  # Reopening an expired or declined invitation takes a place again; an
  # active one already counts among the pending invitations.
  defp check_reopen_room(%OrganizationsInvitation{} = invitation) do
    cond do
      active_invitation?(invitation) ->
        :ok

      members_room?(
        invitation.organization_id,
        count_pending_invitations(invitation.organization_id) + 1
      ) ->
        :ok

      true ->
        {:error, :quota_exceeded}
    end
  end

  defp renew_invitation(invitation) do
    invitation
    |> Ecto.Changeset.change(%{
      token: generate_invitation_token(),
      status: "invited",
      expires_at: OrganizationsInvitation.default_expires_at()
    })
    |> Ecto.Changeset.unique_constraint([:organization_id, :email],
      name: :unique_organization_email_invite_active
    )
    |> Repo.update()
    |> case do
      {:ok, invitation} ->
        {:ok, invitation}

      {:error, %Ecto.Changeset{errors: errors} = changeset} ->
        if Keyword.has_key?(errors, :organization_id),
          do: {:error, :already_invited},
          else: {:error, changeset}
    end
  end

  # Stores the in-app notification of an invitee who already has an account,
  # without broadcasting it, so it is part of the caller's transaction.
  defp insert_invitation_notification(_invitation, nil), do: {:ok, nil}

  defp insert_invitation_notification(%OrganizationsInvitation{} = invitation, user) do
    organization = get_organization(invitation.organization_id)

    Castmill.Notifications.Events.notify_organization_invitation(
      user.id,
      organization.name,
      organization.id,
      invitation.token,
      nil,
      broadcast: false
    )
  end

  # After the invitation has committed: shows the notification in the
  # invitee's open dashboard and queues the email. The notification does not
  # depend on the email.
  defp dispatch_invitation(%OrganizationsInvitation{} = invitation, notification) do
    if notification, do: Castmill.Notifications.broadcast_created(notification)

    organization = get_organization(invitation.organization_id)
    network = Castmill.Networks.get_network(organization.network_id)

    case send_invitation_email(network, organization.name, invitation.email, invitation.token) do
      {:ok, _} ->
        :ok

      {:error, reason} ->
        Logger.error(
          "Could not queue the email of organization invitation #{invitation.id}: #{inspect(reason)}"
        )

        {:error, :email_not_sent}
    end
  end

  defp parse_invitation_id(id) when is_integer(id), do: {:ok, id}

  defp parse_invitation_id(id) when is_binary(id) do
    case Integer.parse(id) do
      {int_id, ""} -> {:ok, int_id}
      _ -> {:error, :not_found}
    end
  end

  defp parse_invitation_id(_id), do: {:error, :not_found}

  defp send_invitation_email(network, organization_name, email, token) do
    subject = "You have been invited to an Organization on #{network.name}"
    brand = Castmill.EmailBrand.for_network(network)

    {html_body, text_body} =
      Castmill.EmailRenderer.render_organization_invite(
        organization_name,
        network.name,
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

    EmailDelivery.deliver(email, context: "organizations.invitation")
  end

  def get_invitation(token) do
    from(i in OrganizationsInvitation,
      where: i.token == ^token,
      join: o in assoc(i, :organization),
      preload: [organization: o]
    )
    |> Repo.one()
  end

  @doc """
  Gets an invitation by token (alias for get_invitation for consistency)
  """
  def get_invitation_by_token(token), do: get_invitation(token)

  # Accepts an invitation by updating the status of the invitation to accepted and
  # adding the user to the organization.
  def accept_invitation(token, user_id) do
    Repo.transaction(fn ->
      # The organization's members lock comes first (as for invites and
      # resends), then the invitation's row lock.
      organization_id =
        Repo.one(
          from(i in OrganizationsInvitation,
            where: i.token == ^token,
            select: i.organization_id
          )
        )

      if organization_id, do: lock_members(organization_id)

      invitation =
        organization_id &&
          Repo.one(
            from(i in OrganizationsInvitation,
              where: i.token == ^token,
              lock: "FOR UPDATE"
            )
          )

      case invitation do
        nil ->
          Repo.rollback("Invalid token")

        invitation ->
          cond do
            OrganizationsInvitation.expired?(invitation) ->
              Repo.rollback(:expired)

            invitation.status == "accepted" ->
              case get_organizations_user(invitation.organization_id, user_id) do
                nil -> Repo.rollback(:invitation_accepted_by_different_user)
                _org_user -> {invitation, false}
              end

            invitation.status != "invited" ->
              Repo.rollback(:invalid_status)

            # The role's addon may have been removed since the invitation.
            Castmill.Organizations.Role.cast(invitation.role) == :error ->
              Repo.rollback(:invalid_role)

            not members_room?(invitation.organization_id, 1) ->
              Repo.rollback(:quota_exceeded)

            true ->
              # The user may already have an account in another network (for
              # example from before their company got its own network). Joining
              # an organization also makes them a member of its network.
              organization = Repo.get!(Organization, invitation.organization_id)

              with {:error, changeset} <-
                     Castmill.Networks.ensure_member(organization.network_id, user_id) do
                Repo.rollback(changeset)
              end

              case accept_membership(invitation, user_id) do
                {:ok, _} ->
                  case Repo.update_all(
                         from(i in OrganizationsInvitation,
                           where:
                             i.id == ^invitation.id and i.token == ^token and
                               i.status == "invited"
                         ),
                         set: [status: "accepted"]
                       ) do
                    {1, _} -> :ok
                    _ -> Repo.rollback("Invalid token")
                  end

                  {%{invitation | status: "accepted"}, true}

                {:error, changeset} ->
                  Repo.rollback(changeset)
              end
          end
      end
    end)
    |> case do
      {:ok, {invitation, newly_accepted?}} ->
        # Notify members only once the membership is committed.
        if newly_accepted?, do: notify_invitation_accepted(invitation, user_id)
        {:ok, invitation}

      {:error, reason} ->
        {:error, reason}
    end
  end

  defp notify_invitation_accepted(invitation, user_id) do
    case Castmill.Accounts.get_user(user_id) do
      nil ->
        :ok

      user ->
        Castmill.Notifications.Events.notify_invitation_accepted(
          user.name,
          user_id,
          invitation.organization_id
        )
    end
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
          from(i in OrganizationsInvitation,
            where: i.token == ^token
          )
          |> Repo.update_all(set: [status: "rejected"])

          {:ok, invitation}
        end
    end
  end

  @doc """
  Removes an invitation from an organization by invitation ID.
  """
  def remove_invitation_from_organization(organization_id, invitation_id) do
    case Repo.get_by(OrganizationsInvitation, id: invitation_id, organization_id: organization_id) do
      nil ->
        {:error, :not_found}

      invitation ->
        Repo.delete(invitation)
    end
  end

  @doc """
    Returns a list of resources of a given resource type
  """
  def list_resources(%{resources: "medias"} = params) do
    Castmill.Resources.list_resources(
      Castmill.Resources.Media,
      params
    )
  end

  def list_resources(%{resources: "playlists"} = params) do
    Castmill.Resources.list_resources(
      Castmill.Resources.Playlist,
      params
    )
  end

  def list_resources(%{resources: "channels"} = params) do
    Castmill.Resources.list_resources(
      Castmill.Resources.Channel,
      params
    )
    |> Castmill.Resources.add_channel_playlist_names()
  end

  def list_resources(%{resources: "devices"} = params) do
    Castmill.Resources.list_resources(Castmill.Devices.Device, params)
  end

  def list_resources(%{resources: "layouts"} = params) do
    # Use specialized list_layouts to include system layouts
    Castmill.Resources.list_layouts(params)
  end

  def list_resources(%{resources: "teams"} = params) do
    Castmill.Teams.list_teams(params)
  end

  @doc """
    Returns the count of resources of a given resource type
  """
  def count_resources(%{resources: "medias"} = params) do
    Castmill.Resources.count_resources(Castmill.Resources.Media, params)
  end

  def count_resources(%{resources: "playlists"} = params) do
    Castmill.Resources.count_resources(Castmill.Resources.Playlist, params)
  end

  def count_resources(%{resources: "channels"} = params) do
    Castmill.Resources.count_resources(Castmill.Resources.Channel, params)
  end

  def count_resources(%{resources: "devices"} = params) do
    Castmill.Resources.count_resources(Castmill.Devices.Device, params)
  end

  def count_resources(%{resources: "layouts"} = params) do
    # Use specialized count_layouts to include system layouts
    Castmill.Resources.count_layouts(params)
  end

  def count_resources(%{resources: "teams"} = params) do
    Castmill.Teams.count_teams(params)
  end

  @doc """
  Returns the list of medias.

  ## Examples

      iex> list_medias()
      [%Media{}, ...]

  """
  def list_medias(params) do
    Castmill.Resources.list_resources(
      Castmill.Resources.Media,
      params
    )
  end

  @doc """
  Returns number of matching medias.

  ## Examples

      iex> count_medias()
      2

  """
  def count_medias(params) do
    Castmill.Resources.count_resources(Castmill.Resources.Media, params)
  end

  @doc """
  Returns the list of playlists.

  ## Examples

      iex> list_playlists()
      [%Playlist{}, ...]

  """
  def list_playlists(params) do
    Castmill.Resources.list_resources(
      Castmill.Resources.Playlist,
      params
    )
  end

  @doc """
  Returns number of matching playlists.

  ## Examples

      iex> count_playlists()
      2

  """
  def count_playlists(params) do
    Castmill.Resources.count_resources(Castmill.Resources.Playlist, params)
  end

  @doc """
  Returns the list of layouts.
  Includes both organization-specific layouts and system layouts.

  ## Examples

      iex> list_layouts()
      [%Layout{}, ...]

  """
  def list_layouts(params) do
    Castmill.Resources.list_layouts(params)
  end

  @doc """
  Returns number of matching layouts.
  Includes both organization-specific layouts and system layouts.

  ## Examples

      iex> count_layouts()
      2

  """
  def count_layouts(params) do
    Castmill.Resources.count_layouts(params)
  end

  @doc """
  Returns the list of channels.

  ## Examples

      iex> list_channels()
      [%Channel{}, ...]

  """
  def list_channels(params) do
    Castmill.Resources.list_resources(
      Castmill.Resources.Channel,
      params
    )
  end

  @doc """
  Returns number of matching channels.

  ## Examples

      iex> count_channels()
      2

  """
  def count_channels(params) do
    Castmill.Resources.count_resources(Castmill.Resources.Channel, params)
  end

  @doc """
  Returns the list of devices.

  ## Examples

      iex> list_devices()
      [%Device{}, ...]

  """
  def list_devices(params) do
    Castmill.Resources.list_resources(
      Castmill.Devices.Device,
      params
    )
  end

  @doc """
  Returns number of matching devices.

  ## Examples

      iex> count_devices()
      2

  """
  def count_devices(params) do
    Castmill.Resources.count_resources(Castmill.Devices.Device, params)
  end

  @doc """
    Update the role for a member of an organization.
  """
  def update_role(organization_id, user_id, role) when is_binary(role) do
    # Convert string role to atom (e.g., "editor" -> :editor)
    role_atom = String.to_existing_atom(role)
    update_role(organization_id, user_id, role_atom)
  end

  def update_role(organization_id, user_id, role) when is_atom(role) do
    Repo.transaction(fn ->
      lock_members(organization_id)

      existing =
        Repo.get_by(OrganizationsUsers, organization_id: organization_id, user_id: user_id)

      if existing && role != :admin do
        case ensure_additional_org_admins(organization_id, existing) do
          :ok -> :ok
          {:error, reason} -> Repo.rollback(reason)
        end
      end

      case Repo.insert(
             %OrganizationsUsers{role: role, user_id: user_id, organization_id: organization_id},
             on_conflict: [set: [role: role]],
             conflict_target: [:organization_id, :user_id]
           ) do
        {:ok, membership} -> membership
        {:error, reason} -> Repo.rollback(reason)
      end
    end)
  end

  @doc """
    Add a user to an organization.
  """
  def add_user(organization_id, user_id, role) do
    %Castmill.Organizations.OrganizationsUsers{
      role: role,
      user_id: user_id,
      organization_id: organization_id
    }
    |> Castmill.Repo.insert()
  end

  @doc """
  Makes a user a permanent member of an organization with `role`. A
  membership that expired is replaced, without the grants it had.

  Returns `{:ok, membership}`, `{:error, :already_member}` or
  `{:error, %Ecto.Changeset{}}`.
  """
  def join(organization_id, user_id, role) do
    Repo.transaction(fn ->
      lock_members(organization_id)

      case accept_membership(
             %{organization_id: organization_id, role: role, membership_duration_seconds: nil},
             user_id
           ) do
        {:ok, membership} -> membership
        {:error, changeset} -> Repo.rollback(changeset)
      end
    end)
  end

  # Replace only an expired membership, clearing all grants before rejoining.
  # The organization members lock held by accept_invitation serializes this
  # operation with invitation quota checks and other acceptances.
  defp accept_membership(invitation, user_id) do
    organization_id = invitation.organization_id
    existing = Repo.get_by(OrganizationsUsers, organization_id: organization_id, user_id: user_id)

    if existing do
      if get_organizations_user(organization_id, user_id), do: Repo.rollback(:already_member)

      delete_member_grants(organization_id, user_id)
      Repo.delete!(existing)
    end

    expires_at =
      if invitation.membership_duration_seconds do
        DateTime.utc_now()
        |> DateTime.add(invitation.membership_duration_seconds, :second)
        |> DateTime.truncate(:second)
      end

    %OrganizationsUsers{}
    |> OrganizationsUsers.changeset(%{
      organization_id: organization_id,
      user_id: user_id,
      role: invitation.role,
      expires_at: expires_at
    })
    |> Repo.insert()
  end

  defp delete_member_grants(organization_id, user_id) do
    team_ids =
      from(t in Castmill.Teams.Team,
        where: t.organization_id == ^organization_id,
        select: t.id
      )

    Repo.delete_all(
      from(tu in Castmill.Teams.TeamsUsers,
        where: tu.user_id == ^user_id and tu.team_id in subquery(team_ids)
      )
    )

    Repo.delete_all(
      from(a in OrganizationsUsersAccess,
        where: a.user_id == ^user_id and a.organization_id == ^organization_id
      )
    )
  end

  @doc """
  Adds the user with `attrs["email"]` to `organization` with `role`. Creates
  the user when there is none (named `attrs["name"]`, or the email) and adds
  them to the organization's network when they are not in it yet.

  Returns `{:ok, user}`, `{:error, :already_member}` or
  `{:error, %Ecto.Changeset{}}` for an invalid new user.
  """
  def add_member_by_email(%Organization{} = organization, attrs, role) do
    email = String.trim(attrs["email"] || "")

    Repo.transaction(fn ->
      lock_members(organization.id)
      user = get_or_create_member(email, attrs["name"])

      if get_user_role(organization.id, user.id), do: Repo.rollback(:already_member)

      {:ok, _} = Castmill.Networks.ensure_member(organization.network_id, user.id)

      {:ok, _} =
        accept_membership(
          %{organization_id: organization.id, role: role, membership_duration_seconds: nil},
          user.id
        )

      user
    end)
  end

  defp get_or_create_member(email, name) do
    with nil <- Castmill.Accounts.get_user_by_email(email) do
      name = if name in [nil, ""], do: String.slice(email, 0, 50), else: name

      case Castmill.Accounts.create_user(%{"email" => email, "name" => name}) do
        {:ok, user} -> user
        {:error, changeset} -> Repo.rollback(changeset)
      end
    end
  end

  @doc """
    Remove a user from an organization.
    If this is the user's last organization, their account will be deleted automatically.

    `actor_id:` in `opts` is the user who removed them, shown in the notification.
  """
  def remove_user(organization_id, user_id, opts \\ []) do
    Repo.transaction(fn ->
      lock_members(organization_id)

      case do_remove_user(organization_id, user_id) do
        {:ok, result} -> result
        {:error, reason} -> Repo.rollback(reason)
      end
    end)
    |> case do
      {:ok, result} ->
        # Notify members only once the removal is committed.
        if user = Castmill.Accounts.get_user(user_id) do
          Castmill.Notifications.Events.notify_member_removed(
            user.name,
            organization_id,
            Keyword.get(opts, :actor_id)
          )
        end

        {:ok, result}

      {:error, reason} ->
        {:error, reason}
    end
  end

  defp do_remove_user(organization_id, user_id) do
    with %OrganizationsUsers{} = org_user <-
           Repo.get_by(OrganizationsUsers,
             organization_id: organization_id,
             user_id: user_id
           ),
         :ok <- ensure_additional_org_admins(organization_id, org_user),
         :ok <- ensure_user_has_other_organizations(user_id, organization_id),
         {:ok, _} <- Repo.delete(org_user) do
      delete_member_grants(organization_id, user_id)
      {:ok, "User successfully removed."}
    else
      nil ->
        {:error, :not_found}

      {:error, :last_admin} ->
        {:error, :last_admin}

      {:error, :last_organization} ->
        {:error, :last_organization}

      {:error, %Ecto.Changeset{} = changeset} ->
        {:error, changeset}

      {:error, other} ->
        {:error, other}
    end
  end

  @doc """
  Returns an `%Ecto.Changeset{}` for tracking user changes.

  ## Examples

      iex> change_user(user)
      %Ecto.Changeset{data: %User{}}

  """
  def change_user(%User{} = user, attrs \\ %{}) do
    User.changeset(user, attrs)
  end

  defp normalize_role_value(nil, default), do: default

  defp normalize_role_value(role, _default) when is_atom(role), do: role

  defp normalize_role_value(role, default) do
    case normalize_role_input(role) do
      value when is_atom(value) -> value
      value when is_binary(value) -> string_to_role_atom(value, default)
      _ -> default
    end
  end

  defp generate_invitation_token do
    :crypto.strong_rand_bytes(16)
    |> Base.url_encode64(padding: false)
  end

  defp string_to_role_atom(value, default) do
    try do
      String.to_existing_atom(value)
    rescue
      ArgumentError ->
        try do
          String.to_atom(value)
        rescue
          ArgumentError -> default
        end
    end
  end

  defp maybe_override_invitation_expiration(invitation, %DateTime{} = expires_at) do
    truncated = DateTime.truncate(expires_at, :second)

    case invitation
         |> Ecto.Changeset.change(%{expires_at: truncated})
         |> Repo.update() do
      {:ok, updated_invitation} -> updated_invitation
      {:error, _changeset} -> invitation
    end
  end

  defp maybe_override_invitation_expiration(invitation, _), do: invitation

  @doc """
    Subscribe to an organization.
  """
  def subscribe(organization_id) do
    Phoenix.PubSub.subscribe(Castmill.PubSub, "organization:#{organization_id}")
  end

  @doc """
    Broadcast to an organization.
  """
  def broadcast({:ok, payload}, organization_id, event) do
    Phoenix.PubSub.broadcast(Castmill.PubSub, "organization:#{organization_id}", {event, payload})

    {:ok, payload}
  end

  def broadcast({:error, _changeset} = error, _organization_id, _event), do: error

  @doc """
    Unsubscribe from an organization.
  """
  def unsubscribe(organization_id) do
    Phoenix.PubSub.unsubscribe(Castmill.PubSub, "organization:#{organization_id}")
  end

  # ============================================================================
  # Resource Sharing Functions (Castmill 2.0)
  # ============================================================================

  @doc """
  Check if a user can access a specific resource, considering:
  1. Organization-level permissions (role-based)
  2. Visibility mode (parent/child org access)
  3. Resource sharing (parent shared resources)
  4. Team membership (team-scoped resources)

  ## Parameters
  - `user_id` - The user attempting access
  - `organization_id` - The user's current organization context
  - `resource_type` - Type: "media", "playlist", "channel", "device", "widget"
  - `resource_id` - Specific resource ID
  - `action` - Action to perform: :read, :update, :delete, etc.

  ## Returns
  `{:ok, true}` if access is granted, `{:ok, false}` otherwise
  """
  def can_access_resource?(user_id, organization_id, resource_type, resource_id, action) do
    # First check if user has base permission for this resource type and action
    unless has_access(organization_id, user_id, resource_type, action) do
      {:ok, false}
    else
      # Get the actual resource to check its organization_id
      resource_module =
        case resource_type do
          "media" -> Castmill.Resources.Media
          "playlist" -> Castmill.Resources.Playlist
          "channel" -> Castmill.Resources.Channel
          "device" -> Castmill.Devices.Device
          "widget" -> Castmill.Resources.Widget
          _ -> nil
        end

      cond do
        resource_module == nil ->
          {:ok, false}

        true ->
          resource = Repo.get(resource_module, resource_id)

          cond do
            resource == nil ->
              {:ok, false}

            # Check if resource belongs to user's org
            resource.organization_id == organization_id ->
              {:ok, true}

            # Resource belongs to different org - check visibility mode and sharing
            true ->
              check_cross_org_access(user_id, organization_id, resource, resource_type, action)
          end
      end
    end
  end

  # Private helper for cross-organization access checking
  defp check_cross_org_access(user_id, user_org_id, resource, resource_type, action) do
    user_org = get_organization!(user_org_id)
    resource_org = get_organization!(resource.organization_id)
    user_role = get_user_role(user_org_id, user_id)

    cond do
      # Case 1: Resource is from parent org, check if shared with us
      resource_org.id == user_org.organization_id ->
        atom_resource_type = String.to_existing_atom(resource_type)

        can_access =
          Castmill.Authorization.VisibilityMode.can_access_parent_resource?(
            user_org_id,
            resource.id,
            atom_resource_type,
            action
          )

        {:ok, can_access}

      # Case 2: Resource is from child org, check if we're admin with visibility rights
      user_org.id == resource_org.organization_id and user_role == :admin ->
        can_access =
          Castmill.Authorization.VisibilityMode.can_access_child_resources?(
            user_org_id,
            resource.organization_id,
            action
          )

        {:ok, can_access}

      # Case 3: No relationship or insufficient permissions
      true ->
        {:ok, false}
    end
  end

  @doc """
  Share a resource with child organizations.

  ## Parameters
  - `resource_type` - Type of resource: "media", "playlist", "channel", "device", "widget"
  - `resource_id` - ID of the specific resource
  - `organization_id` - ID of the organization sharing the resource
  - `opts` - Options:
    - `:sharing_mode` - :children (default), :descendants, :network
    - `:access_level` - :read (default), :read_write, :full

  ## Examples

      iex> share_resource("playlist", 123, org_id, sharing_mode: :children, access_level: :read)
      {:ok, %ResourceSharing{}}
  """
  def share_resource(resource_type, resource_id, organization_id, opts \\ []) do
    sharing_mode = Keyword.get(opts, :sharing_mode, :children)
    access_level = Keyword.get(opts, :access_level, :read)

    %ResourceSharing{}
    |> ResourceSharing.changeset(%{
      resource_type: resource_type,
      resource_id: resource_id,
      organization_id: organization_id,
      sharing_mode: sharing_mode,
      access_level: access_level
    })
    |> Repo.insert()
  end

  @doc """
  Unshare a resource (remove from resource sharing).
  """
  def unshare_resource(resource_type, resource_id) do
    case ResourceSharing.get_sharing(resource_type, resource_id) do
      nil -> {:error, :not_shared}
      sharing -> Repo.delete(sharing)
    end
  end

  @doc """
  Check if a resource is shared with child organizations.
  """
  def resource_shared?(resource_type, resource_id) do
    ResourceSharing.is_shared?(resource_type, resource_id)
  end

  @doc """
  Get all shared resources of a type for an organization.
  Returns resource IDs that are shared by this org to its children.
  """
  def list_shared_resources(resource_type, organization_id) do
    ResourceSharing.shared_resource_ids(resource_type, organization_id)
  end

  @doc """
  Get resources accessible to a child organization from parent(s).
  Returns map with resource_id, access_level, and parent_org_id.
  """
  def accessible_parent_resources(resource_type, child_org_id) do
    ResourceSharing.accessible_from_parents(resource_type, child_org_id)
  end

  @doc """
  Update sharing configuration for a resource.
  """
  def update_resource_sharing(resource_type, resource_id, attrs) do
    case ResourceSharing.get_sharing(resource_type, resource_id) do
      nil ->
        {:error, :not_found}

      sharing ->
        sharing
        |> ResourceSharing.changeset(attrs)
        |> Repo.update()
    end
  end

  defp ensure_additional_org_admins(_organization_id, %OrganizationsUsers{role: role})
       when role != :admin,
       do: :ok

  defp ensure_additional_org_admins(
         organization_id,
         %OrganizationsUsers{role: :admin} = membership
       ) do
    # AI agents are not counted among the admins, so one leaving the role
    # takes no admin away.
    agent? =
      Repo.exists?(from(u in User, where: u.id == ^membership.user_id and u.is_agent == true))

    count =
      if is_nil(membership.expires_at) do
        count_org_admins(organization_id, true)
      else
        count_org_admins(organization_id, false)
      end

    active? =
      is_nil(membership.expires_at) or
        DateTime.compare(membership.expires_at, DateTime.utc_now()) == :gt

    if not agent? and active? and count <= 1 do
      {:error, :last_admin}
    else
      :ok
    end
  end

  defp ensure_user_has_other_organizations(user_id, current_organization_id) do
    # The membership being removed may itself have expired, so the others
    # are counted, not all of them.
    others? =
      OrganizationsUsers.base_query()
      |> OrganizationsUsers.active()
      |> where(
        [organizations_users: ou],
        ou.user_id == ^user_id and ou.organization_id != ^current_organization_id
      )
      |> Repo.exists?()

    if others?, do: :ok, else: {:error, :last_organization}
  end

  defp count_org_admins(organization_id, permanent_only?) do
    query =
      OrganizationsUsers.base_query()
      |> OrganizationsUsers.where_organization_id(organization_id)
      |> OrganizationsUsers.active()
      |> where([organizations_users: ou], ou.role == :admin)
      |> join(:inner, [ou], u in assoc(ou, :user), as: :user)
      |> exclude_agent_users()

    query =
      if permanent_only?,
        do: where(query, [organizations_users: ou], is_nil(ou.expires_at)),
        else: query

    Repo.aggregate(query, :count, :user_id)
  end
end

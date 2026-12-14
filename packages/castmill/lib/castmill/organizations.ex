defmodule Castmill.Organizations do
  @moduledoc """
  The Organizations context.
  """

  import Ecto.Query, warn: false

  require Castmill.Organizations.OrganizationsUsers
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

  Onboarding is pending (`onboarding_completed: false`) only for members who
  may complete it (admins, as `complete_onboarding`): the dashboard blocks
  on it, so others (e.g. network support staff: a grant is never admin)
  see the organization as onboarded.
  """
  def list_user_organizations(user_id, network_id \\ nil) do
    query =
      from(ou in OrganizationsUsers,
        join: o in Organization,
        on: ou.organization_id == o.id,
        where: ou.user_id == ^user_id,
        where: OrganizationsUsers.active_membership?(ou),
        select: %{o | onboarding_completed: o.onboarding_completed or ou.role != :admin}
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
  def update_organization(%Organization{} = organization, attrs),
    do: update_organization(organization, attrs, 3)

  defp update_organization(organization, attrs, attempts) do
    case Repo.transaction(fn -> do_update_organization(organization, attrs) end) do
      {:ok, {updated, ended}} ->
        Castmill.SupportAccess.after_grants_ended(ended)
        {:ok, updated}

      {:error, :contents_changed} when attempts > 1 ->
        update_organization(organization, attrs, attempts - 1)

      # Callers expect a changeset: grants kept being created meanwhile.
      {:error, :contents_changed} ->
        {:error,
         organization
         |> Organization.changeset(attrs)
         |> Ecto.Changeset.add_error(:network_id, "changed concurrently, try again")}

      error ->
        error
    end
  end

  # Moving the organization to another network ends the support grants of
  # its former network's staff, in the same transaction (they stop being
  # staff of the organization's network, and only the new network's admins
  # may end grants from then on). Grant writers hold the grant while their
  # audit event references the organization, so its grants are locked before
  # its row, as `remove_organization/1` does; a grant created before the row
  # was locked makes it start again (`:contents_changed`). Grant creation
  # reads the organization's network under its row lock (`FOR KEY SHARE`,
  # which this `FOR UPDATE` waits for), so it never grants the former
  # network's staff access once the move commits.
  defp do_update_organization(organization, attrs) do
    organizations = from(o in Organization, where: o.id == ^organization.id, select: o.id)

    moving? = Map.has_key?(attrs, :network_id) or Map.has_key?(attrs, "network_id")

    grants =
      if moving?,
        do: Castmill.SupportAccess.lock_organization_grants(organizations),
        else: []

    # Lock the organization and read its current network and parent:
    # `organization` may be stale (e.g. it moved to another network since it
    # was loaded).
    {network_id, parent_id} =
      lock_organization_network(organization.id, attrs["name"] || attrs[:name])

    if moving? and
         Castmill.SupportAccess.other_active_grants?(organizations, Enum.map(grants, & &1.id)),
       do: Repo.rollback(:contents_changed)

    # Now update - if there was a conflict, the lock ensures we see it
    case %{organization | network_id: network_id, organization_id: parent_id}
         |> Organization.changeset(attrs)
         |> validate_hierarchy_network(organization.id, network_id)
         |> Repo.update() do
      {:ok, updated_organization} ->
        # The network as just written (the updated struct keeps a stale
        # network when the update did not set it).
        new_network_id =
          Repo.one(from(o in Organization, where: o.id == ^organization.id, select: o.network_id))

        ended =
          if network_id && new_network_id != network_id do
            move_stored_assets(organization.id, new_network_id)
            Castmill.SupportAccess.end_organization_grants(grants, :network_changed)
          else
            []
          end

        {updated_organization, ended}

      {:error, changeset} ->
        Repo.rollback(changeset)
    end
  end

  # An organization and its parent stay in one network: access held in a
  # parent reaches its sub-organizations (`has_access/4`), so a move (or a
  # new parent) must not leave a sub-organization reachable by staff of
  # another network (e.g. support access to its former parent). The parent
  # is read under its row lock (`FOR KEY SHARE`, after the organization's
  # own row, as the foreign key check of a new parent takes it), which the
  # parent's own move waits for. A move of an organization with
  # sub-organizations is refused: detach and move them on their own first.
  defp validate_hierarchy_network(changeset, id, current_network_id) do
    parent_id = Ecto.Changeset.get_field(changeset, :organization_id)
    network_id = Ecto.Changeset.get_field(changeset, :network_id)
    moving? = network_id != current_network_id

    cond do
      not moving? and not Ecto.Changeset.changed?(changeset, :organization_id) ->
        changeset

      parent_id && locked_network_id(parent_id) != network_id ->
        Ecto.Changeset.add_error(changeset, :organization_id, "must be in the same network")

      moving? and
          Repo.exists?(from(o in Organization, where: o.organization_id == ^id)) ->
        Ecto.Changeset.add_error(
          changeset,
          :network_id,
          "cannot change while it has sub-organizations"
        )

      true ->
        changeset
    end
  end

  @doc false
  # The organization's current network, read under its row lock
  # (`lock_organization_key/1`, which a move to another network waits for),
  # or nil once it is deleted. Checks made against a struct loaded earlier
  # compare it, as the struct may predate a move.
  def locked_network_id(id) do
    case lock_organization_key(id) do
      %Organization{network_id: network_id} -> network_id
      nil -> nil
    end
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
        select: {o.id, o.network_id, o.organization_id}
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

    Enum.find_value(Repo.all(query), {nil, nil}, fn {row_id, network_id, parent_id} ->
      row_id == id && {network_id, parent_id}
    end)
  end

  # Widget designer uploads record their organization's network (they outlive
  # the organization, counting there), so they follow it to another network.
  defp move_stored_assets(id, network_id) do
    Repo.update_all(
      from(a in Castmill.Widgets.WidgetStoredAsset, where: a.organization_id == ^id),
      set: [network_id: network_id]
    )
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

      {:error, :contents_changed} when attempts > 1 ->
        delete_organization(organization, opts, attempts - 1)

      error ->
        error
    end
  end

  @doc false
  # The database part of `delete_organization/2`, inside the caller's
  # transaction (account deletion uses it too). Rolls back with
  # `:not_found`, `:contents_changed` (retry) or `:has_child_organizations`.
  # Once committed, pass the result to `after_organization_removed/3`.
  def remove_organization(%Organization{id: id} = organization) do
    # Feed media downloads store their object and record its key under the
    # feed's lock (`Feeds.Media`): lock the feeds so no download records a
    # key after the stored objects are collected. A download finishing
    # afterwards finds its media gone and deletes its own object.
    organizations = from(o in Organization, where: o.id == ^id, select: o.id)
    feed_ids = lock_feeds(organizations)

    # Support grant writers lock the grant and then reference the
    # organization (their audit event), so its grants are locked first too.
    grants = Castmill.SupportAccess.lock_organization_grants(organizations)

    # Lock the organization so no child organization, file, device or feed
    # can be added while it is checked and its contents are collected.
    Repo.one(from(o in Organization, where: o.id == ^id, lock: "FOR UPDATE")) ||
      Repo.rollback(:not_found)

    # A feed or grant created before the organization was locked is not
    # locked yet, and waiting for it now could deadlock: start again
    # instead, locking it first.
    if feeds_changed?(organizations, feed_ids) or
         Castmill.SupportAccess.other_active_grants?(organizations, Enum.map(grants, & &1.id)),
       do: Repo.rollback(:contents_changed)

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

    # Support grants are kept as the audit record; they end with it.
    Castmill.SupportAccess.end_organization_grants(grants)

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

    Enum.each(removed.members, &broadcast_membership_ended(&1, organization.id))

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
      where: OrganizationsUsers.active_membership?(ou),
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
    Sets the role of a user in an organization. Takes the options of
    `update_role/4`.
  """
  def set_user_role(organization_id, user_id, role, opts \\ []) do
    update_role(organization_id, user_id, role, opts)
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

  @doc """
  Whether the user is a permanent admin of the organization: not a
  temporary member and not network support staff. Only they may manage
  support access (see `Castmill.SupportAccess`).
  """
  def permanent_admin?(organization_id, user_id) do
    case get_organizations_user(organization_id, user_id) do
      %OrganizationsUsers{role: :admin} = membership -> OrganizationsUsers.permanent?(membership)
      _ -> false
    end
  end

  @doc """
  How long the user's access to the organization lasts, judged together
  with `authorized?` (the access check, e.g. `&has_access/4` or
  `&is_admin?/2` wrapped in a function) against the same membership rows.
  For writes of credentials that authenticate without the user and would
  outlive time-limited access (feed tokens, agent credentials): see
  agents/systems/SUPPORT-ACCESS.md.

  It locks the user's membership rows of the organization and of the
  organizations above it (`FOR SHARE`, expired or not, so neither a removal
  nor the expiry sweeper takes them away meanwhile), then runs
  `authorized?` and reads the membership the access comes from: the
  organization's or, without one, the closest one above it. Returns

    * `:none` when `authorized?` is false or that membership has expired by
      the database clock (a missing or expired membership never counts as
      permanent),
    * `:temporary` when it has an expiry (support access or a time-limited
      invitation),
    * `:permanent` when it has none, or when the user has no membership in
      the hierarchy (access from explicit grants, which do not expire).

  Inside a transaction its locks last until it commits: call it after the
  write it authorizes (`create_credential/4`), as the lock order requires.
  """
  def access_duration(organization_id, user_id, authorized?) do
    {:ok, duration} =
      Repo.transaction(fn ->
        chain = organization_chain(organization_id)

        # membership-scope: all (expired rows are locked too and fail closed)
        query =
          from(ou in OrganizationsUsers,
            where: ou.user_id == ^user_id and ou.organization_id in ^chain
          )

        locked = query |> lock("FOR SHARE") |> select([ou], ou.organization_id) |> Repo.all()

        with true <- authorized?.(),
             source when not is_nil(source) <- Enum.find(chain, &(&1 in locked)) do
          # Read after the check, by the database clock: an expired or
          # missing membership the access came from is not permanent.
          query
          |> where([ou], ou.organization_id == ^source)
          |> Repo.one()
          |> membership_duration()
        else
          false -> :none
          # No membership in the hierarchy: the access comes from explicit
          # grants, which do not expire.
          nil -> :permanent
        end
      end)

    duration
  end

  @doc """
  Runs `create` (returning `{:ok, ...}` or an error) for `actor` (the
  dashboard's current actor) in a transaction and keeps what it wrote only
  when `access_duration/3` is `:permanent` once it is written, rolling back
  with `{:error, :forbidden}` otherwise, so access that ends between the
  controller's check and the write creates no credential. Root actors,
  whom the dashboard does not authorize (`Castmill.Plug.AuthorizeDash`),
  are not checked.
  """
  def create_credential(organization_id, actor, authorized?, create)

  def create_credential(_organization_id, %{is_root: true}, _authorized?, create), do: create.()

  def create_credential(organization_id, %{id: user_id}, authorized?, create) do
    Repo.transaction(fn ->
      case create.() do
        result when is_tuple(result) and elem(result, 0) == :ok ->
          if access_duration(organization_id, user_id, authorized?) == :permanent,
            do: result,
            else: Repo.rollback({:error, :forbidden})

        error ->
          Repo.rollback(error)
      end
    end)
    |> case do
      {:ok, result} -> result
      {:error, error} -> error
    end
  end

  defp membership_duration(nil), do: :none

  defp membership_duration(%OrganizationsUsers{expires_at: expires_at} = membership) do
    cond do
      Repo.expired?(expires_at) -> :none
      OrganizationsUsers.permanent?(membership) -> :permanent
      true -> :temporary
    end
  end

  # The organization and the organizations above it, closest first.
  defp organization_chain(organization_id, seen \\ []) do
    parent_id =
      Repo.one(
        from(o in Organization, where: o.id == ^organization_id, select: o.organization_id)
      )

    if is_nil(parent_id) or parent_id in seen,
      do: Enum.reverse([organization_id | seen]),
      else: organization_chain(parent_id, [organization_id | seen])
  end

  @doc "Whether the organization has a permanent (human) admin."
  def has_permanent_admin?(organization_id), do: count_org_admins(organization_id, true) > 0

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

  @doc """
  Like `has_any_role?/3`, but first locks the user's membership row of the
  organization (`FOR SHARE`) until the caller's transaction commits. Removing
  the membership (`delete_membership/3`) or changing its role then waits, so
  what the role authorized is written before the access ends and is revoked
  with it, never after (e.g. `Teams.add_invitation_to_team/5`). Call it
  inside a transaction, before locking invitation rows: the membership row
  is locked first.
  """
  def lock_role_in?(organization_id, user_id, roles) do
    lock_membership(organization_id, user_id)
    has_any_role?(organization_id, user_id, roles)
  end

  @doc """
  Like `has_access/4` (the check `AuthorizeDash` makes, so parent-organization
  admins and explicit grants count), but first locks the user's membership
  row of the organization, as `lock_role_in?/3` does. Call it after the
  write it authorizes, so the row is locked last and its expiry is read by
  the database clock.
  """
  def lock_access?(organization_id, user_id, resource_type, action) do
    lock_membership(organization_id, user_id)
    has_access(organization_id, user_id, resource_type, action)
  end

  @doc false
  # Locks the organization row `FOR KEY SHARE` (what a foreign key to it
  # takes) and returns it, or nil once it is deleted. A writer about to
  # lock or delete the organization's invitation or membership rows takes
  # it first: organization deletion locks the organization (`FOR UPDATE`)
  # before its cascade reaches those rows, so taking it later deadlocks.
  def lock_organization_key(organization_id) do
    Repo.one(from(o in Organization, where: o.id == ^organization_id, lock: "FOR KEY SHARE"))
  end

  @doc """
  Locks the user's membership row of the organization (`FOR SHARE`, or
  `FOR UPDATE` with `:update` for a caller that writes it; expired or not)
  until the caller's transaction commits, so a role change or removal waits
  for it; checks made afterwards, in later statements, read what is
  committed. Lock order as in `lock_role_in?/3`.
  """
  def lock_membership(organization_id, user_id, strength \\ :share) do
    # membership-scope: all (only the row lock; callers check the role)
    query =
      from(ou in OrganizationsUsers,
        where: ou.organization_id == ^organization_id and ou.user_id == ^user_id,
        select: ou.user_id
      )

    case strength do
      :share -> lock(query, "FOR SHARE")
      :update -> lock(query, "FOR UPDATE")
    end
    |> Repo.all()

    :ok
  end

  @doc """
  Locks the user's membership row of the organization (`lock_membership/3`,
  `strength` as there) until the caller's transaction commits and returns
  it when it gives access now, by the database clock, and (with `at`) still
  gave it at `at` (when something it authorized was written); nil
  otherwise. The check is a statement of its own, made once the lock is
  held, so it reads the clock after any wait for the lock. A check made
  earlier in the transaction does not stop the membership from expiring
  before the write: call it last, after (or, for a write that waits for
  this row, instead of before) the write, and roll back on nil. Lock order
  as in `lock_role_in?/3`.
  """
  def lock_membership_active_at(organization_id, user_id, at \\ nil, strength \\ :share) do
    lock_membership(organization_id, user_id, strength)

    case get_organizations_user(organization_id, user_id) do
      %OrganizationsUsers{expires_at: %DateTime{} = expires_at} = membership
      when not is_nil(at) ->
        if DateTime.compare(expires_at, at) == :lt, do: nil, else: membership

      membership ->
        membership
    end
  end

  @doc false
  # The recheck of an actor whose role was checked under their membership
  # row lock (`lock_membership/3`) before the transaction waited for other
  # locks: the row lock keeps their role, but not their expiry, so a
  # temporary membership can expire while the write waits. Call it after the
  # write (or once every lock the write waits for is held) and it rolls back
  # with `:forbidden` unless their membership is still active by the
  # database clock. It checks only the expiry, not the role, so a write to
  # the actor's own membership (a self-demotion) does not fail it.
  def recheck_actor_active!(organization_id, actor_id) do
    lock_membership_active_at(organization_id, actor_id) || Repo.rollback(:forbidden)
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
      where: not OrganizationsUsers.active_membership?(ou)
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
                  (is_nil(ou.user_id) or OrganizationsUsers.active_membership?(ou)),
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
        support: not is_nil(ou.support_grant_id),
        support_grant_id: ou.support_grant_id,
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
  #
  # `authorize: fun` checks the inviter again inside the transaction, after
  # the invitation is written (`fun.(invitation)`, locking what it reads):
  # `false` rolls back with `{:error, :unauthorized}`. `before_lock: fun`
  # runs first in the transaction, before the members lock, to take locks
  # that come earlier in the lock order (e.g. the inviter's networks_users
  # row) and that `authorize` then reads. `invited_by: user_id` records the
  # sender, who may then not accept the invitation (`accept_invitation/2`).
  def invite_user(organization_id, email, role, membership_duration_seconds \\ nil, opts \\ [])

  def invite_user(organization_id, email, role, membership_duration_seconds, opts)
      when is_binary(email) do
    with_invitation_lock(organization_id, email, fn ->
      do_invite_user(organization_id, email, role, membership_duration_seconds, opts)
    end)
  end

  def invite_user(organization_id, email, role, membership_duration_seconds, opts),
    do: do_invite_user(organization_id, email, role, membership_duration_seconds, opts)

  @doc false
  # Whether one more person fits in the organization's `users` quota, with
  # its pending invitations; call it under `lock_members/1`.
  def room_for_member?(organization_id),
    do: members_room?(organization_id, count_pending_invitations(organization_id) + 1)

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

  defp do_invite_user(organization_id, email, role, membership_duration_seconds, opts) do
    token = generate_invitation_token()
    normalized_role = normalize_role_value(role, :member)

    Ecto.Multi.new()
    # 0) The organization's `users` quota counts members and pending invitations
    |> Ecto.Multi.run(:check_quota, fn _repo, _changes ->
      if before_lock = opts[:before_lock], do: before_lock.()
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
      |> Ecto.Changeset.put_change(:invited_by_id, opts[:invited_by])
      |> Ecto.Changeset.put_change(:excludes_staff, Keyword.get(opts, :excludes_staff, false))
    end)
    # 3b) The inviter may still invite, now that it is written
    |> Ecto.Multi.run(:authorize, fn _repo, %{invitation: invitation} ->
      authorize = Keyword.get(opts, :authorize)

      if is_nil(authorize) or authorize.(invitation),
        do: {:ok, :authorized},
        else: {:error, :unauthorized}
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

      {:error, :authorize, :unauthorized, _changes} ->
        {:error, :unauthorized}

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
      where: OrganizationsUsers.active_membership?(ou)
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
  Used by the network admin dashboard. Takes the `before_lock:` and
  `authorize:` options of `invite_user/5` (`authorize` is given the deleted
  invitation, under its row lock; `{:error, :forbidden}` when it returns
  false), so the deleter's right is checked again inside the transaction.
  """
  def delete_invitation_for_network(invitation_id, network_id, opts \\ []) do
    with {:ok, id} <- parse_invitation_id(invitation_id),
         %OrganizationsInvitation{organization_id: organization_id} <-
           Repo.one(
             from(i in OrganizationsInvitation,
               join: o in Organization,
               on: o.id == i.organization_id,
               where: i.id == ^id and o.network_id == ^network_id
             )
           ) || {:error, :not_found} do
      Repo.transaction(fn ->
        # The lock order of invitation writes (`do_invite_user/5`).
        if before_lock = opts[:before_lock], do: before_lock.()
        lock_members(organization_id)
        lock_organization_key(organization_id) || Repo.rollback(:not_found)

        invitation =
          Repo.one(from(i in OrganizationsInvitation, where: i.id == ^id, lock: "FOR UPDATE")) ||
            Repo.rollback(:not_found)

        {:ok, deleted} = Repo.delete(invitation)
        authorize = opts[:authorize]

        if is_nil(authorize) or authorize.(deleted),
          do: deleted,
          else: Repo.rollback(:forbidden)
      end)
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
      # Locked first, so the email cannot change until this commits.
      email = Castmill.Accounts.lock_user_email(user_id)

      # The organization's members lock comes first (as for invites and
      # resends), then the invitation's row lock.
      {organization_id, network_role} =
        case Repo.one(
               from(i in OrganizationsInvitation,
                 join: o in assoc(i, :organization),
                 where: i.token == ^token,
                 select: {i.organization_id, i.excludes_staff, o.network_id}
               )
             ) do
          nil ->
            {nil, nil}

          # The user's network role, locked before the members lock (the
          # global lock order) so it cannot change until this commits.
          {organization_id, true, network_id} ->
            {organization_id, Castmill.Networks.lock_network_role(user_id, network_id)}

          {organization_id, false, _network_id} ->
            {organization_id, nil}
        end

      if organization_id, do: lock_members(organization_id)

      # The organization row comes before the invitation and membership
      # rows (`lock_organization_key/1`); an organization deleted meanwhile
      # took its invitations with it.
      organization = organization_id && lock_organization_key(organization_id)

      invitation =
        organization &&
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
            # By the database clock, now that the invitation is locked, so
            # waiting for the locks counts.
            Repo.expired?(invitation.expires_at) ->
              Repo.rollback(:expired)

            invitation.status == "accepted" ->
              case get_organizations_user(invitation.organization_id, user_id) do
                nil -> Repo.rollback(:invitation_accepted_by_different_user)
                _org_user -> {invitation, false}
              end

            invitation.status != "invited" ->
              Repo.rollback(:invalid_status)

            # Only the account with the email it was sent to may accept it.
            not Castmill.Accounts.invitation_email?(invitation.email, email) ->
              Repo.rollback(:email_mismatch)

            # An invitation gives access to someone else: its sender may not
            # accept it, whatever their account's email is now.
            not is_nil(invitation.invited_by_id) and invitation.invited_by_id == user_id ->
              Repo.rollback(:own_invitation)

            # Staff join with support access, never through an invitation
            # that excludes them, whatever their account's email is now.
            invitation.excludes_staff and network_role in [:admin, :manager] ->
              Repo.rollback(:staff_invitee)

            # The role's addon may have been removed since the invitation.
            Castmill.Organizations.Role.cast(invitation.role) == :error ->
              Repo.rollback(:invalid_role)

            not members_room?(invitation.organization_id, 1) ->
              Repo.rollback(:quota_exceeded)

            true ->
              # The user may already have an account in another network (for
              # example from before their company got its own network). Joining
              # an organization also makes them a member of its network.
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
        # Notify members only once the membership is committed. The user's
        # open dashboards and relays learn of the membership (and its expiry).
        if newly_accepted? do
          notify_invitation_accepted(invitation, user_id)
          broadcast_membership_started(user_id, invitation.organization_id)
        end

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

    Broadcasts `{:membership_changed, organization_id}` once its transaction
    commits. A caller that runs it inside its own transaction passes
    `broadcast: false` and calls `broadcast_membership_changed/2` after that
    transaction commits.

    Without options it adds the user when they have no active membership.
    With `actor_id: id` (a member changing another member's role) it only
    changes an active membership (`{:error, :not_found}` otherwise, so a
    member removed or expired meanwhile is not added back) and, under the
    members lock and the actor's membership row lock, requires the actor to
    still be an admin (`{:error, :forbidden}`). The target's membership row
    is locked `FOR UPDATE` (after the actor's) before it is checked, so the
    expiry sweeper cannot delete it meanwhile; a role change never clears
    `expires_at` or `support_grant_id`. After the write the actor's
    membership must still be active by the database clock
    (`recheck_actor_active!/2`, `{:error, :forbidden}`), as a temporary
    admin's can expire while the change waits for the target's row.
  """
  def update_role(organization_id, user_id, role, opts \\ [])

  def update_role(organization_id, user_id, role, opts) when is_binary(role) do
    # Convert string role to atom (e.g., "editor" -> :editor)
    role_atom = String.to_existing_atom(role)
    update_role(organization_id, user_id, role_atom, opts)
  end

  def update_role(organization_id, user_id, role, opts) when is_atom(role) do
    actor_id = Keyword.get(opts, :actor_id)

    Repo.transaction(fn ->
      lock_members(organization_id)

      if actor_id do
        lock_membership(organization_id, actor_id)
        unless is_admin?(organization_id, actor_id), do: Repo.rollback(:forbidden)
      end

      # The target's row is locked `FOR UPDATE` and checked by the database
      # clock afterwards, so the expiry sweeper (which skips locked rows)
      # cannot delete it before the write below, which would then insert a
      # new membership without its expiry.
      existing = lock_membership_active_at(organization_id, user_id, nil, :update)
      if actor_id && is_nil(existing), do: Repo.rollback(:not_found)

      # A support member keeps the role of their grant; making them a
      # permanent member is how they get another role (SupportAccess.convert/4).
      if existing && existing.support_grant_id, do: Repo.rollback(:support_member)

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
        {:ok, membership} ->
          # The actor was checked before the wait for the target's row.
          if actor_id, do: recheck_actor_active!(organization_id, actor_id)
          membership

        {:error, reason} ->
          Repo.rollback(reason)
      end
    end)
    |> tap(fn
      {:ok, _} ->
        if Keyword.get(opts, :broadcast, true),
          do: broadcast_membership_changed(user_id, organization_id)

      _ ->
        :ok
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

  Returns `{:ok, membership}`, `{:error, :already_member}`,
  `{:error, :not_found}` (the organization was deleted meanwhile) or
  `{:error, %Ecto.Changeset{}}`.
  """
  def join(organization_id, user_id, role) do
    Repo.transaction(fn ->
      lock_members(organization_id)
      # Before the expired membership it may replace (`lock_organization_key/1`).
      lock_organization_key(organization_id) || Repo.rollback(:not_found)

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
    # membership-scope: all (an expired membership is replaced)
    existing = Repo.get_by(OrganizationsUsers, organization_id: organization_id, user_id: user_id)

    if existing do
      if get_organizations_user(organization_id, user_id), do: Repo.rollback(:already_member)

      # The expired membership's access is taken away, not carried over.
      delete_membership(organization_id, user_id, revoke_team_invitations_sent: :membership)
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

  @doc """
  Deletes a user's membership of an organization together with what it
  gave them there: their team memberships in the organization's teams and
  their explicit access grants. Runs no checks; callers decide whether the
  membership may go (see `remove_user/3` and `Castmill.SupportAccess`) and,
  once committed, call `broadcast_membership_ended/2`.

  With `revoke_team_invitations_sent: {from, until}` (access taken away),
  the pending invitations to the organization's teams addressed to the user
  and sent in that window (`from` may be `nil`) are deleted first, so none
  can give access back; `:membership` is the window the membership gave
  access in (from when it started until it expired, or now). They go before
  the team memberships: a team invitation being accepted meanwhile either is
  deleted before it is accepted or its team membership is deleted after.
  The membership row is locked before the invitations, the order the
  sweeper uses, so concurrent removals of one membership cannot deadlock.
  Organization invitations are left alone (the user cannot be invited to an
  organization they are a member of).

  Without a membership (expired or not) nothing is deleted: team
  memberships and access grants the user holds independently stay.

  Returns the number of memberships deleted (0 or 1).
  """
  def delete_membership(organization_id, user_id, opts \\ []) do
    # membership-scope: all (expired memberships are deleted too)
    membership =
      from(ou in OrganizationsUsers,
        where: ou.organization_id == ^organization_id and ou.user_id == ^user_id
      )

    if window = opts[:revoke_team_invitations_sent] do
      locked = membership |> lock("FOR UPDATE") |> Repo.one()

      case membership_window(window, locked) do
        nil -> :ok
        window -> delete_pending_team_invitations(organization_id, user_id, window)
      end
    end

    {count, _} = Repo.delete_all(membership)

    if count > 0, do: delete_member_grants(organization_id, user_id)
    count
  end

  @doc """
  Tells the user's open dashboards that they no longer belong to the
  organization: their notifications channel stops receiving its broadcasts
  and the dashboard drops it (see `CastmillWeb.NotificationsChannel`).
  """
  def broadcast_membership_ended(user_id, organization_id) do
    Phoenix.PubSub.broadcast(
      Castmill.PubSub,
      "users:#{user_id}",
      {:membership_ended, organization_id}
    )
  end

  @doc "Like `broadcast_membership_ended/2`, for a membership that started."
  def broadcast_membership_started(user_id, organization_id) do
    Phoenix.PubSub.broadcast(
      Castmill.PubSub,
      "users:#{user_id}",
      {:membership_started, organization_id}
    )
  end

  @doc """
  Like `broadcast_membership_ended/2`, for a membership that stays but whose
  role or expiry changed: what checks the user's access (e.g. an open
  Andromote relay) checks it again.
  """
  def broadcast_membership_changed(user_id, organization_id) do
    Phoenix.PubSub.broadcast(
      Castmill.PubSub,
      "users:#{user_id}",
      {:membership_changed, organization_id}
    )
  end

  defp membership_window(:membership, nil), do: nil

  defp membership_window(:membership, %OrganizationsUsers{} = membership) do
    # The database clock, as team invitations are stamped with it
    now = Repo.db_now()
    expires_at = membership.expires_at

    {membership.inserted_at,
     if(expires_at && DateTime.compare(expires_at, now) == :lt, do: expires_at, else: now)}
  end

  defp membership_window({_from, _until} = window, _membership), do: window

  defp delete_pending_team_invitations(organization_id, user_id, {since, until}) do
    email = Repo.one(from(u in User, where: u.id == ^user_id, select: u.email))

    if email do
      query =
        from(i in Castmill.Teams.Invitation,
          join: t in assoc(i, :team),
          where:
            t.organization_id == ^organization_id and i.status == "invited" and
              i.inserted_at <= ^until and
              fragment("lower(?)", i.email) == ^String.downcase(email)
        )

      query = if since, do: where(query, [i], i.inserted_at >= ^since), else: query
      Repo.delete_all(query)
    end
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
    Removing a support member as an actor checks their right again under the
    write's locks (`SupportAccess.end_grant/4`'s `authorize: true`).
  """
  def remove_user(organization_id, user_id, opts \\ []) do
    # Under the members lock, so an invitation accepted or a grant given
    # meanwhile cannot replace the membership between choosing how to remove
    # it (from the current membership) and removing it. An actor's network
    # membership is locked before it (the lock order), for the recheck.
    Repo.transaction(fn ->
      case Keyword.fetch(opts, :actor_id) do
        {:ok, actor_id} when is_binary(actor_id) ->
          case Repo.one(
                 from(o in Organization, where: o.id == ^organization_id, select: o.network_id)
               ) do
            nil -> Repo.rollback(:not_found)
            network_id -> Castmill.SupportAccess.lock_actor(network_id, organization_id, actor_id)
          end

        _ ->
          lock_members(organization_id)
      end

      {kind, removal} =
        case Castmill.SupportAccess.membership_grant(organization_id, user_id) do
          nil -> {:member, do_remove_user(organization_id, user_id)}
          grant -> {:support, remove_support_member(grant, Keyword.fetch(opts, :actor_id))}
        end

      case removal do
        {:ok, result} -> {kind, result}
        {:error, reason} -> Repo.rollback(reason)
      end
    end)
    |> case do
      {:ok, {:support, grant}} ->
        Castmill.SupportAccess.after_grants_ended([grant])
        {:ok, "User successfully removed."}

      {:ok, {:member, result}} ->
        broadcast_membership_ended(user_id, organization_id)

        # Notify members only once the removal is committed.
        if user = Castmill.Accounts.get_user(user_id) do
          Castmill.Notifications.Events.notify_member_removed(
            user.name,
            organization_id,
            Keyword.get(opts, :actor_id)
          )
        end

        {:ok, result}

      # Its grant ended meanwhile (the sweeper), with the membership.
      {:error, :not_active} ->
        {:error, :not_found}

      {:error, reason} ->
        {:error, reason}
    end
  end

  # A support member is removed by ending their grant: no last-organization
  # or last-admin rule applies, and the grant records why it ended. An actor
  # needs `SupportAccess.authorize/3`'s `:end` right; trusted callers pass
  # no `:actor_id`. Runs in `remove_user/3`'s transaction.
  defp remove_support_member(grant, actor) do
    with {:ok, actor_id, reason} <- support_removal(grant, actor) do
      {:ok,
       Castmill.SupportAccess.end_grant_in_transaction(grant, reason, actor_id,
         authorize: not is_nil(actor_id)
       )}
    end
  end

  defp support_removal(_grant, :error), do: {:ok, nil, :revoked}
  defp support_removal(_grant, {:ok, nil}), do: {:error, :forbidden}

  defp support_removal(grant, {:ok, actor_id}) do
    with {:ok, reason} <- Castmill.SupportAccess.authorize(grant, actor_id, :end),
         do: {:ok, actor_id, reason}
  end

  defp do_remove_user(organization_id, user_id) do
    # membership-scope: all (an expired membership can be removed too)
    with %OrganizationsUsers{} = org_user <-
           Repo.get_by(OrganizationsUsers,
             organization_id: organization_id,
             user_id: user_id
           ),
         :ok <- ensure_additional_org_admins(organization_id, org_user),
         :ok <- ensure_user_has_other_organizations(user_id, organization_id) do
      delete_membership(organization_id, user_id, revoke_team_invitations_sent: :membership)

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
      |> where([organizations_users: ou], ou.role == :admin and is_nil(ou.support_grant_id))
      |> join(:inner, [ou], u in assoc(ou, :user), as: :user)
      |> exclude_agent_users()

    query =
      if permanent_only?,
        do: where(query, [organizations_users: ou], is_nil(ou.expires_at)),
        else: query

    Repo.aggregate(query, :count, :user_id)
  end
end

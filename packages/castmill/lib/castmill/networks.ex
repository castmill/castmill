defmodule Castmill.Networks do
  @moduledoc """
  The Networks context.
  """
  import Ecto.Query, warn: false
  require Logger
  alias Castmill.Repo
  alias Castmill.Networks.DomainProvider
  alias Castmill.Networks.Network
  alias Castmill.Accounts.User

  alias Castmill.Protocol.Access
  alias Castmill.QueryHelpers

  alias Castmill.Networks.NetworksUsers

  defimpl Access, for: Network do
    def canAccess(network, user, _action) do
      if is_nil(user) do
        {:error, "No user provided"}
      else
        # Check if user belongs to this network and is an admin via networks_users
        query =
          from(nu in Castmill.Networks.NetworksUsers,
            where: nu.user_id == ^user.id and nu.network_id == ^network.id and nu.role == :admin
          )

        if Castmill.Repo.exists?(query) do
          {:ok, true}
        else
          {:ok, false}
        end
      end
    end
  end

  @doc """
  Returns the list of networks.

  ## Examples

      iex> list_networks(params)
      [%Network{}, ...]

  """
  def list_networks() do
    Network.base_query()
    |> Repo.all()
  end

  def list_networks(%{name: name}) do
    Network.base_query()
    |> Network.where_name(name)
    |> Repo.all()
  end

  def list_networks(%{search: search, page: page, page_size: page_size}) do
    offset = if is_nil(page_size), do: 0, else: max((page - 1) * page_size, 0)

    Network.base_query()
    |> QueryHelpers.where_name_like(search)
    |> Ecto.Query.order_by([d], asc: d.name)
    |> Ecto.Query.limit(^page_size)
    |> Ecto.Query.offset(^offset)
    |> Repo.all()
  end

  @doc "The server's network when it has exactly one, else `nil`."
  @spec only_network() :: Network.t() | nil
  def only_network do
    case Network.base_query() |> limit(2) |> Repo.all() do
      [network] -> network
      _ -> nil
    end
  end

  def count_networks(%{search: search}) do
    Network.base_query()
    |> QueryHelpers.where_name_like(search)
    |> Repo.aggregate(:count, :id)
  end

  @doc """
  Returns the list of all network domains.

  Includes the primary domain from each network's `domain` field, plus any
  additional domains provided by `:additional_domain_sources` configuration.
  This allows external addons (e.g., custom domains) to register extra domains
  without modifying the Network schema.

  ## Configuration

      config :castmill, :additional_domain_sources, {MyModule, :list_domains, []}

  The configured MFA must return a list of domain strings (without protocol).
  """
  def list_network_domains() do
    primary_domains =
      from(network in Network, select: network.domain)
      |> Repo.all()

    additional_domains =
      case Application.get_env(:castmill, :additional_domain_sources) do
        {mod, fun, args} ->
          try do
            case apply(mod, fun, args) do
              domains when is_list(domains) ->
                Enum.filter(domains, &(is_binary(&1) and String.trim(&1) != ""))

              _ ->
                []
            end
          rescue
            e ->
              require Logger
              Logger.warning("[Networks] additional_domain_sources failed: #{inspect(e)}")
              []
          end

        _ ->
          []
      end

    Enum.uniq(primary_domains ++ additional_domains)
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
  def get_network(id), do: Repo.get(Network, id)

  @doc """
  Creates a network.

  ## Examples

      iex> create_network(%{field: value})
      {:ok, %Network{}}

      iex> create_network(%{field: bad_value})
      {:error, %Ecto.Changeset{}}

  """
  def create_network(attrs \\ %{}) do
    {attrs, generated_domain?} = put_default_domain(attrs, :create)

    result =
      %Network{}
      |> Network.changeset(attrs)
      |> Repo.insert()

    case result do
      {:ok, network} ->
        # Create a default plan for the new network
        create_default_plan_for_network(network)
        if generated_domain?, do: register_domain(network)
        {:ok, network}

      error ->
        error
    end
  end

  # Creates a default plan with sensible defaults for a network
  defp create_default_plan_for_network(network) do
    default_quotas = [
      %{resource: :teams, max: 10},
      %{resource: :medias, max: 1000},
      %{resource: :playlists, max: 50},
      %{resource: :devices, max: 20},
      %{resource: :channels, max: 20},
      %{resource: :users, max: 50},
      %{resource: :layouts, max: 100},
      %{resource: :feeds, max: 20},
      %{resource: :automations, max: 50},
      %{resource: :automation_rules, max: 500},
      %{resource: :tags, max: 500},
      %{resource: :tag_groups, max: 50},
      %{resource: :agents, max: 5},
      # 1 GB storage (in MB)
      %{resource: :storage, max: 1024},
      # 2 GB max upload size per file (in MB)
      %{resource: :max_upload_size, max: 2048}
    ]

    # Create the default plan
    plan = Castmill.Quotas.create_plan("Default Plan", network.id, default_quotas)

    # Set it as the network's default
    Castmill.Quotas.set_network_default_plan(network.id, plan.id)
  end

  @doc """
  Updates a network.

  ## Examples

      iex> update_network(network, %{field: new_value})
      {:ok, %Network{}}

      iex> update_network(network, %{field: bad_value})
      {:error, %Ecto.Changeset{}}

  """
  def update_network(%Network{} = network, attrs) do
    {attrs, generated_domain?} = put_default_domain(attrs, :update)

    with {:ok, network} <- network |> Network.changeset(attrs) |> Repo.update() do
      if generated_domain?, do: register_domain(network)
      {:ok, network}
    end
  end

  @doc """
  The network's other domains besides `network.domain`, e.g. customers' own
  custom domains, oldest first. They come from the
  `:additional_domains_for_network` hook, a `{module, function}` called with
  the network id that returns hostnames:

      config :castmill, :additional_domains_for_network, {MyApp.Domains, :for_network}
  """
  @spec additional_domains(String.t() | nil) :: [String.t()]
  def additional_domains(nil), do: []

  def additional_domains(network_id) do
    case Application.get_env(:castmill, :additional_domains_for_network) do
      {mod, fun} -> safe_domains(fn -> apply(mod, fun, [network_id]) end)
      {mod, fun, args} -> safe_domains(fn -> apply(mod, fun, [network_id | args]) end)
      _ -> []
    end
  end

  defp safe_domains(fun) do
    case fun.() do
      domains when is_list(domains) -> Enum.filter(domains, &is_binary/1)
      _ -> []
    end
  rescue
    e ->
      Logger.warning("[Networks] additional_domains_for_network failed: #{inspect(e)}")
      []
  end

  @doc """
  The domain people know the network's dashboard by: its first additional
  (custom) domain when it has one, else `network.domain`. Links in emails use
  it. Passkey setup links keep `dashboard_url/1`, the primary domain that
  passkeys belong to.
  """
  @spec public_domain(Network.t()) :: String.t() | nil
  def public_domain(%Network{} = network) do
    List.first(additional_domains(network.id)) || network.domain
  end

  @doc """
  The URL of the network's dashboard, e.g. `https://net-a7f3b2c1.example.com`
  (`http` for local `localhost` domains).
  """
  def dashboard_url(%Network{domain: domain}) do
    host = URI.parse("//" <> domain).host

    scheme =
      if String.downcase(host || "") in ["localhost", "127.0.0.1"], do: "http", else: "https"

    "#{scheme}://#{domain}"
  end

  @doc """
  Whether networks saved with an empty domain get a generated one (see
  `Castmill.Networks.DomainProvider`).
  """
  def default_domains?, do: not is_nil(DomainProvider.configured())

  @doc """
  Asks the configured `Castmill.Networks.DomainProvider` to make the network's
  domain serve the dashboard. Networks whose domain was generated are
  registered automatically; call this to retry after a failure.
  """
  def register_domain(%Network{domain: domain}) do
    case DomainProvider.configured() do
      nil ->
        {:error, :no_domain_provider}

      provider ->
        case provider.register_domain(domain) do
          {:ok, _result} = ok ->
            Logger.info("[Networks] Registered the network domain #{domain}")
            ok

          {:error, reason} = error ->
            Logger.error(
              "[Networks] Could not register the network domain #{domain}: #{inspect(reason)}"
            )

            error
        end
    end
  end

  # With a domain provider, an empty domain is replaced by a generated one. On
  # update only a domain that is explicitly emptied is replaced.
  defp put_default_domain(attrs, mode) do
    key = if Enum.any?(Map.keys(attrs), &is_binary/1), do: "domain", else: :domain
    provider = DomainProvider.configured()

    cond do
      is_nil(provider) -> {attrs, false}
      not blank?(Map.get(attrs, key)) -> {attrs, false}
      mode == :update and not Map.has_key?(attrs, key) -> {attrs, false}
      true -> {Map.put(attrs, key, provider.generate_domain()), true}
    end
  end

  defp blank?(nil), do: true
  defp blank?(value) when is_binary(value), do: String.trim(value) == ""
  defp blank?(_value), do: false

  @doc """
  Deletes a network with everything in it (database cascade). The stored
  objects of its organizations (`Organizations.stored_objects/3`: media
  files, feed media, staged uploads) and the widget assets its widgets and
  designer uploads stored are recorded for cleanup
  (`Castmill.StorageCleanups`) in the same transaction and released by
  reference once it commits: assets still used elsewhere are kept. Returns
  `{:error, :organizations_changed}` if organizations or feeds keep being
  added to the network while it is locked.

  ## Examples

      iex> delete_network(network)
      {:ok, %Network{}}

      iex> delete_network(network)
      {:error, %Ecto.Changeset{}}

  """
  def delete_network(%Network{} = network), do: delete_network(network, 3)

  defp delete_network(network, attempts) do
    case Repo.transaction(fn -> remove_network(network) end) do
      {:ok, {deleted, cleanup_ids}} ->
        Castmill.StorageCleanups.run_soon(cleanup_ids)
        {:ok, deleted}

      {:error, :organizations_changed} when attempts > 1 ->
        delete_network(network, attempts - 1)

      error ->
        error
    end
  end

  @doc """
  Locks the set of organizations of the given networks (id order) until the
  current transaction ends: `:exclusive` while deleting a network, `:shared`
  by writers that lock a network's organizations to reference them
  (`Castmill.Widgets.NetworkAccess.lock_owners/2`). Take it before any row
  lock.

  Organizations can be created in a network while a writer holds their locks,
  and the writer may then reference one it did not lock. A deletion would
  lock that organization before reaching those the writer holds, and the two
  would wait on each other; this lock makes the deletion wait for the writer
  (or the writer for the deletion) before either takes a row lock.
  """
  def lock_organization_set(network_ids, mode) when mode in [:shared, :exclusive] do
    function =
      if mode == :shared, do: "pg_advisory_xact_lock_shared", else: "pg_advisory_xact_lock"

    network_ids
    |> Enum.reject(&is_nil/1)
    |> Enum.uniq()
    |> Enum.sort()
    |> Enum.each(
      &Repo.query!("SELECT #{function}(hashtext($1))", ["network-organizations:#{&1}"])
    )

    :ok
  end

  # Takes the locks in the global order (agents/systems/QUOTAS.md and
  # SUPPORT-ACCESS.md): the network's organization set
  # (`lock_organization_set/2`) first, the network row (`NO KEY UPDATE`) and
  # its networks_users rows, then, like `Organizations.remove_organization/1`:
  # the organizations' feeds, their active support grants, then the
  # organizations (id order), and the network `FOR UPDATE` last. Writers lock
  # their feed or organization before referencing the network (e.g. a
  # designer upload's record; widget access changes and package installs
  # key-share lock the organizations and then the network first,
  # `NetworkAccess.lock_network/1`), so taking the network `FOR UPDATE` first
  # could deadlock with them (`NO KEY UPDATE` does not conflict with their
  # `KEY SHARE`). Rows referencing a locked organization or the network wait,
  # so none is added after the stored objects are collected.
  defp remove_network(network) do
    lock_organization_set([network.id], :exclusive)

    # Role changes, removals and user deletion hold the network row (role
    # changes, `FOR NO KEY UPDATE`) and networks_users rows while they end
    # support grants (agents/systems/SUPPORT-ACCESS.md): take them in that
    # order before the grants. `NO KEY UPDATE` lets writers referencing the
    # network (`KEY SHARE`, which hold their organizations first) go on.
    Repo.one(
      from(n in Network, where: n.id == ^network.id, lock: "FOR NO KEY UPDATE", select: n.id)
    )

    from(nu in NetworksUsers,
      where: nu.network_id == ^network.id,
      order_by: nu.id,
      lock: "FOR UPDATE",
      select: nu.id
    )
    |> Repo.all()

    organizations =
      from(o in Castmill.Organizations.Organization,
        where: o.network_id == ^network.id,
        select: o.id
      )

    feed_ids = Castmill.Organizations.lock_feeds(organizations)

    # Support grant writers hold the grant while their audit event references
    # the organization: lock the grants (deleted with the network) before the
    # organizations, as organization deletion does.
    grant_ids =
      organizations |> Castmill.SupportAccess.lock_organization_grants() |> Enum.map(& &1.id)

    organization_ids =
      organizations |> order_by([o], o.id) |> lock("FOR UPDATE") |> Repo.all()

    Repo.one(from(n in Network, where: n.id == ^network.id, lock: "FOR UPDATE", select: n.id))

    # An organization that moved into the network, or a feed or grant
    # created, before the network was locked is not locked yet: start again,
    # locking it first.
    if Repo.all(order_by(organizations, [o], o.id)) != organization_ids or
         Castmill.Organizations.feeds_changed?(organizations, feed_ids) or
         Castmill.SupportAccess.other_active_grants?(organizations, grant_ids),
       do: Repo.rollback(:organizations_changed)

    widgets =
      from(w in Castmill.Widgets.Widget,
        where: w.network_id == ^network.id or w.organization_id in ^organization_ids
      )

    # Widget writers (package installs, access changes) hold the widget's row
    # lock while they commit its assets: wait for them, after the network as
    # `Widgets.NetworkAccess` does, so their keys are collected below.
    widgets |> order_by([w], w.id) |> lock("FOR UPDATE") |> select([w], w.id) |> Repo.all()

    cleanups =
      Castmill.Organizations.stored_objects(
        organization_ids,
        widgets,
        from(a in Castmill.Widgets.WidgetStoredAsset, where: a.network_id == ^network.id)
      )

    Castmill.Organizations.delete_feed_media(organization_ids)

    case Repo.delete(network) do
      {:ok, deleted} -> {deleted, Castmill.StorageCleanups.record(cleanups)}
      {:error, changeset} -> Repo.rollback(changeset)
    end
  end

  @doc """
  Returns an `%Ecto.Changeset{}` for tracking network changes.

  ## Examples

      iex> change_network(network)
      %Ecto.Changeset{data: %Network{}}

  """
  def change_network(%Network{} = network, attrs \\ %{}) do
    Network.changeset(network, attrs, require_domain: not default_domains?())
  end

  # ============================================================================
  # Network Admin Management
  # ============================================================================

  @doc """
  Checks if a user is a network admin.

  ## Examples

      iex> is_network_admin?(user_id, network_id)
      true

      iex> is_network_admin?(user_id, other_network_id)
      false
  """
  def is_network_admin?(user_id, network_id) do
    query =
      from(nu in NetworksUsers,
        where: nu.user_id == ^user_id and nu.network_id == ^network_id and nu.role == :admin
      )

    Repo.exists?(query)
  end

  @doc """
  Gets a user's network membership (networks_users) for a given network.

  Returns the NetworksUsers record or nil.
  """
  def get_network_membership(user_id, network_id) do
    Repo.get_by(NetworksUsers, user_id: user_id, network_id: network_id)
  end

  @doc """
  Checks if a user belongs to a network (any role).

  Returns true if the user has a networks_users entry for the given network.
  """
  def is_network_member?(user_id, network_id) do
    query =
      from(nu in NetworksUsers,
        where: nu.user_id == ^user_id and nu.network_id == ^network_id
      )

    Repo.exists?(query)
  end

  @doc """
  Gets an admin network_id for a given user.

  Returns {:ok, network_id} if the user is admin of exactly one network,
  or {:ok, network_id} for the first admin network if they have multiple.
  Returns {:error, :not_admin} if the user is not an admin of any network.
  """
  def get_admin_network_id(user_id) do
    query =
      from(nu in NetworksUsers,
        where: nu.user_id == ^user_id and nu.role == :admin,
        select: nu.network_id,
        limit: 1
      )

    case Repo.one(query) do
      nil -> {:error, :not_admin}
      network_id -> {:ok, network_id}
    end
  end

  @doc """
  Gets a user if they are a network admin.

  Returns the user if they are an admin of any network, nil otherwise.
  """
  def get_network_admin(user_id) do
    query =
      from(nu in NetworksUsers,
        where: nu.user_id == ^user_id and nu.role == :admin,
        join: u in User,
        on: u.id == nu.user_id,
        select: u,
        limit: 1
      )

    Repo.one(query)
  end

  @doc """
  Promotes a user to network admin.

  The user must already be a member of the network (must have a networks_users entry).

  ## Examples

      iex> promote_to_network_admin(user_id, network_id)
      {:ok, %NetworksUsers{}}

      iex> promote_to_network_admin(invalid_user_id, network_id)
      {:error, :user_not_found}
  """
  def promote_to_network_admin(user_id, network_id) do
    promote_to_network_admin(user_id, network_id, nil)
  end

  def promote_to_network_admin(user_id, network_id, actor_id) do
    set_network_role(user_id, network_id, :admin, actor_id)
  end

  @doc """
  Demotes a user from network admin to regular member.

  ## Examples

      iex> demote_from_network_admin(user_id, network_id)
      {:ok, %NetworksUsers{}}

      iex> demote_from_network_admin(non_admin_user_id, network_id)
      {:error, :not_admin}
  """
  def demote_from_network_admin(user_id, network_id, actor_id \\ nil) do
    if actor_id && actor_id == user_id do
      {:error, if(is_network_admin?(actor_id, network_id), do: :self, else: :actor_not_admin)}
    else
      set_network_role(user_id, network_id, :member, actor_id, only_from: :admin)
    end
  end

  @doc """
  The user's role in the network: `:admin`, `:manager`, `:member` or nil.
  """
  def network_role(nil, _network_id), do: nil
  def network_role(_user_id, nil), do: nil

  def network_role(user_id, network_id) do
    from(nu in NetworksUsers,
      where: nu.user_id == ^user_id and nu.network_id == ^network_id,
      select: nu.role
    )
    |> Repo.one()
  end

  @doc "Whether the user is network staff (admin or manager) of the network."
  def is_network_staff?(user_id, network_id),
    do: network_role(user_id, network_id) in [:admin, :manager]

  @doc """
  Like `network_role/2`, inside the caller's transaction, but locks the
  user's networks_users row (`FOR SHARE`) until it commits, so a role
  change or removal (`set_network_role/5`, `remove_user_from_network/2`)
  waits for it, and it reads the role they committed.
  """
  def lock_network_role(user_id, network_id) do
    from(nu in NetworksUsers,
      where: nu.user_id == ^user_id and nu.network_id == ^network_id,
      lock: "FOR SHARE",
      select: nu.role
    )
    |> Repo.one()
  end

  @doc """
  Locks all of the user's networks_users rows (`FOR UPDATE`, in network
  order) inside the caller's transaction, before it touches their support
  grants (`Castmill.Accounts.delete_user/1`): a role change or removal
  (`set_network_role/5`, `remove_user_from_network/2`) holds that row while
  it ends the grants, so taking it first keeps the lock order.
  """
  def lock_user_networks(user_id) do
    from(nu in NetworksUsers,
      where: nu.user_id == ^user_id,
      order_by: nu.network_id,
      lock: "FOR UPDATE",
      select: nu.network_id
    )
    |> Repo.all()
  end

  @doc "Whether the email (any case) belongs to network staff of the network."
  def staff_email?(email, network_id) when is_binary(email) do
    email = email |> String.trim() |> String.downcase()

    Repo.exists?(
      from(u in User,
        join: nu in NetworksUsers,
        on: nu.user_id == u.id,
        where:
          nu.network_id == ^network_id and nu.role in [:admin, :manager] and
            fragment("lower(?)", u.email) == ^email
      )
    )
  end

  def staff_email?(_email, _network_id), do: false

  @doc "The network's staff (admins and managers) with their role, as `{user, role}`."
  def list_network_staff(network_id) do
    from(u in User,
      join: nu in NetworksUsers,
      on: nu.user_id == u.id,
      where: nu.network_id == ^network_id and nu.role in [:admin, :manager],
      order_by: [asc: u.email],
      select: {u, nu.role}
    )
    |> Repo.all()
  end

  @doc """
  Sets a network member's role (`:admin`, `:manager` or `:member`).

  `actor_id` (nil for trusted callers) must be a network admin. A network
  keeps at least one admin, and admins cannot remove their own admin role.
  A user who stops being network staff loses their support access to the
  network's organizations in the same transaction.
  `only_from: role` refuses (`{:error, :not_admin}`) unless the user has
  that role now.

  Returns `{:ok, %NetworksUsers{}}` or `{:error, reason}`: `:invalid_role`,
  `:network_not_found`, `:actor_not_admin`, `:user_not_found`,
  `:user_not_in_network`, `:self`, `:last_admin`, `:not_admin` or
  `:blocked` (a blocked user cannot become staff).
  """
  def set_network_role(user_id, network_id, role, actor_id \\ nil, opts \\ [])

  def set_network_role(user_id, network_id, role, actor_id, opts)
      when role in [:admin, :manager, :member] do
    Repo.transaction(fn ->
      # Serializes role changes. NO KEY UPDATE, so rows referencing the
      # network (a grant inserted while its creator holds this membership
      # FOR SHARE) do not wait for it: that would deadlock.
      Repo.one(from(n in Network, where: n.id == ^network_id, lock: "FOR NO KEY UPDATE")) ||
        Repo.rollback(:network_not_found)

      membership =
        lock_role_change(user_id, network_id, actor_id) ||
          Repo.rollback(
            if(Repo.get(User, user_id), do: :user_not_in_network, else: :user_not_found)
          )

      only_from = Keyword.get(opts, :only_from)
      if only_from && membership.role != only_from, do: Repo.rollback(:not_admin)

      # Read under the lock `block_user/4` takes, so a block and a promotion
      # never both commit.
      if role != :member and user_blocked?(user_id), do: Repo.rollback(:blocked)

      updated =
        cond do
          membership.role == role ->
            membership

          membership.role == :admin and actor_id == user_id ->
            Repo.rollback(:self)

          membership.role == :admin and count_network_admins(network_id) <= 1 ->
            Repo.rollback(:last_admin)

          true ->
            membership
            |> NetworksUsers.changeset(%{role: role})
            |> Repo.update()
            |> case do
              {:ok, updated} -> updated
              {:error, changeset} -> Repo.rollback(changeset)
            end
        end

      ended_grants =
        if updated.role in [:admin, :manager],
          do: [],
          else: close_staff_grants(user_id, network_id, actor_id)

      {updated, ended_grants}
    end)
    |> after_staff_change()
  end

  def set_network_role(_user_id, _network_id, _role, _actor_id, _opts),
    do: {:error, :invalid_role}

  @doc """
  Blocks a user of the network. Network staff (admins and managers) cannot
  be blocked: change their role to `:member` first, which ends their support
  access. The user's networks_users row is locked (`FOR UPDATE`, as role
  changes lock it) and the actor's role checked under that lock, so a
  concurrent promotion either waits and is refused (`:blocked`) or commits
  first and the block is refused (`:staff`). The user row is locked before
  it (`Accounts.lock_user/1`), as invitation acceptance locks them.

  Returns `{:ok, %User{}}` or `{:error, reason}`: `:actor_not_admin`,
  `:user_not_in_network`, `:staff` or a changeset.
  """
  def block_user(user_id, network_id, actor_id, reason) do
    Repo.transaction(fn ->
      # The user row before the networks_users rows (the global lock order),
      # as invitation acceptance takes them.
      user = Castmill.Accounts.lock_user(user_id)

      membership =
        lock_role_change(user_id, network_id, actor_id) || Repo.rollback(:user_not_in_network)

      if membership.role != :member, do: Repo.rollback(:staff)

      user
      |> User.block_changeset(%{blocked_at: DateTime.utc_now(), blocked_reason: reason})
      |> Repo.update()
      |> case do
        {:ok, user} -> user
        {:error, changeset} -> Repo.rollback(changeset)
      end
    end)
  end

  defp user_blocked?(user_id),
    do: Repo.exists?(from(u in User, where: u.id == ^user_id and not is_nil(u.blocked_at)))

  # Locks the user's membership (`FOR UPDATE`) and the actor's
  # (`FOR SHARE`, `lock_network_role/2`) in row id order, so it forms no
  # cycle with another transaction locking both, and rolls back with
  # `:actor_not_admin` unless the actor is an admin by the role it reads
  # under that lock: a removal or demotion of the actor waits until this
  # change commits, or refuses it. Returns the user's membership or nil.
  defp lock_role_change(user_id, network_id, actor_id) do
    locked =
      from(nu in NetworksUsers,
        where:
          nu.network_id == ^network_id and
            nu.user_id in ^Enum.reject([user_id, actor_id], &is_nil/1),
        order_by: nu.id,
        select: nu.user_id
      )
      |> Repo.all()
      |> Map.new(fn
        ^user_id ->
          {user_id,
           Repo.one(
             from(nu in NetworksUsers,
               where: nu.user_id == ^user_id and nu.network_id == ^network_id,
               lock: "FOR UPDATE"
             )
           )}

        actor ->
          {actor, lock_network_role(actor, network_id)}
      end)

    membership = locked[user_id]
    actor_role = if actor_id == user_id, do: membership && membership.role, else: locked[actor_id]
    if actor_id && actor_role != :admin, do: Repo.rollback(:actor_not_admin)
    membership
  end

  # A user who is no longer network staff loses their support grants in the
  # same transaction, while their network membership row is locked: a grant
  # being created waits for it (`Networks.lock_network_role/2`), and no
  # regular member keeps organization access after the commit.
  defp close_staff_grants(user_id, network_id, actor_id) do
    Castmill.SupportAccess.close_user_grants(user_id, :staff_removed,
      network_id: network_id,
      actor_id: actor_id
    )
  end

  # Notifies about the grants `close_staff_grants/3` ended, and tells the
  # user's open dashboards that their network role may have changed, once
  # committed.
  defp after_staff_change({:ok, {membership, ended_grants}}) do
    Castmill.SupportAccess.after_grants_ended(ended_grants)
    broadcast_network_role_changed(membership.user_id, membership.network_id)
    {:ok, membership}
  end

  defp after_staff_change(error), do: error

  @doc """
  Tells the user's open dashboards that their role in the network changed
  (or that they left it): they load it again (see
  `CastmillWeb.NotificationsChannel`).
  """
  def broadcast_network_role_changed(user_id, network_id) do
    Phoenix.PubSub.broadcast(
      Castmill.PubSub,
      "users:#{user_id}",
      {:network_role_changed, network_id}
    )
  end

  defp count_network_admins(network_id) do
    Repo.aggregate(
      from(nu in NetworksUsers, where: nu.network_id == ^network_id and nu.role == :admin),
      :count,
      :id
    )
  end

  @doc """
  Lists all network admins for a given network.
  """
  def list_network_admins(network_id) do
    from(u in User,
      join: nu in NetworksUsers,
      on: nu.user_id == u.id,
      where: nu.network_id == ^network_id and nu.role == :admin,
      select: u
    )
    |> Repo.all()
  end

  @doc """
    Returns the list of users of the given network

    ## Examples

    iex> list_users()
    [%User{}, ...]
  """
  def list_users(network_id) do
    {users, _total_count} = list_users(network_id, [])
    users
  end

  @doc """
  Lists users in a network with optional pagination and search.

  Options:
    - `:page` - Page number (default: 1)
    - `:page_size` - Items per page (default: 50)
    - `:search` - Search term for name or email (optional)

  ## Examples

      iex> list_users(network_id, page: 1, page_size: 20, search: "john")
      {[%User{}, ...], total_count}
  """
  def list_users(network_id, opts) when is_list(opts) do
    page = Keyword.get(opts, :page, 1)
    page_size = Keyword.get(opts, :page_size, 50)
    search = Keyword.get(opts, :search)

    offset = max((page - 1) * page_size, 0)

    base_query =
      from(u in User,
        join: nu in NetworksUsers,
        on: nu.user_id == u.id,
        where: nu.network_id == ^network_id
      )

    # Apply search filter if provided
    base_query =
      if search && String.trim(search) != "" do
        search_term = "%#{String.downcase(search)}%"

        search_filter =
          dynamic([u], ilike(u.email, ^search_term) or ilike(u.name, ^search_term))

        search_filter =
          case Ecto.UUID.cast(String.trim(search)) do
            {:ok, id} -> dynamic([u], ^search_filter or u.id == ^id)
            :error -> search_filter
          end

        from(u in base_query, where: ^search_filter)
      else
        base_query
      end

    # Get total count
    total_count = Repo.aggregate(base_query, :count, :id)

    # Get paginated results
    users =
      base_query
      |> order_by([u], asc: u.email)
      |> limit(^page_size)
      |> offset(^offset)
      |> Repo.all()

    {users, total_count}
  end

  @doc """
  Adds a user to a network with the given role.
  """
  def add_user_to_network(user_id, network_id, role \\ :member) do
    %NetworksUsers{}
    |> NetworksUsers.changeset(%{user_id: user_id, network_id: network_id, role: role})
    |> Repo.insert()
  end

  @doc """
  Sets the most devices the network's organizations may have together, or
  removes the limit with `nil`. For trusted callers such as a licence
  subscription; devices beyond a lowered limit are kept, but no new ones can
  be registered until the network is back under it.
  """
  def set_device_limit(%Network{} = network, max_devices) do
    network
    |> Network.device_limit_changeset(max_devices)
    |> Repo.update()
  end

  @doc """
  Sets the most storage (in MB) the network's organizations may use
  together, or removes the limit with `nil`. For trusted callers such as a
  licence subscription. Existing files are kept above a lowered limit, but
  no new files can be stored until the network is back under it.
  """
  def set_storage_limit(%Network{} = network, max_storage_mb) do
    network
    |> Network.storage_limit_changeset(max_storage_mb)
    |> Repo.update()
  end

  @doc """
  Adds the user to the network as a member unless they already belong to it,
  keeping any role they have there. A user may belong to several networks.
  """
  def ensure_member(network_id, user_id) do
    %NetworksUsers{}
    |> NetworksUsers.changeset(%{network_id: network_id, user_id: user_id, role: :member})
    |> Repo.insert(on_conflict: :nothing, conflict_target: [:network_id, :user_id])
  end

  @doc """
  Returns true if the user also belongs to a network other than `network_id`.

  Blocking and deleting act on the whole account, so a network's admins may
  only do that to users who belong to their network alone.
  """
  def belongs_to_other_network?(user_id, network_id) do
    Repo.exists?(
      from(nu in NetworksUsers,
        where: nu.user_id == ^user_id and nu.network_id != ^network_id
      )
    )
  end

  @doc """
  Removes a user from a network.
  """
  def remove_user_from_network(user_id, network_id) do
    Repo.transaction(fn ->
      membership =
        Repo.one(
          from(nu in NetworksUsers,
            where: nu.user_id == ^user_id and nu.network_id == ^network_id,
            lock: "FOR UPDATE"
          )
        ) || Repo.rollback(:not_found)

      case Repo.delete(membership) do
        {:ok, deleted} -> {deleted, close_staff_grants(user_id, network_id, nil)}
        {:error, changeset} -> Repo.rollback(changeset)
      end
    end)
    |> after_staff_change()
  end

  @doc """
  Returns the list of organization of the given network

  ## Examples

  iex> list_organizations()
  [%Organization{}, ...]
  """
  def list_organizations(network_id) do
    query =
      from(organization in Castmill.Organizations.Organization,
        where: organization.network_id == ^network_id,
        select: organization
      )

    Repo.all(query)
  end

  @doc """
  Returns the list of organizations of the given network with pagination and search.

  ## Options
  - `:page` - Page number (default: 1)
  - `:page_size` - Items per page (default: 10)
  - `:search` - Search term for organization name (optional)

  ## Examples

  iex> list_organizations_paginated(network_id, page: 1, page_size: 10)
  {[%Organization{}, ...], total_count}
  """
  def list_organizations_paginated(network_id, opts \\ []) do
    page = Keyword.get(opts, :page, 1)
    page_size = Keyword.get(opts, :page_size, 10)
    search = Keyword.get(opts, :search)

    offset = max((page - 1) * page_size, 0)

    base_query =
      from(organization in Castmill.Organizations.Organization,
        where: organization.network_id == ^network_id
      )

    # Apply search filter if provided
    base_query =
      if search && String.trim(search) != "" do
        search_term = "%#{String.downcase(search)}%"
        from(o in base_query, where: ilike(o.name, ^search_term))
      else
        base_query
      end

    # Get total count
    total_count = Repo.aggregate(base_query, :count, :id)

    # Get paginated results
    organizations =
      base_query
      |> order_by([o], asc: o.name)
      |> limit(^page_size)
      |> offset(^offset)
      |> Repo.all()

    {organizations, total_count}
  end

  @doc """
  Returns the list of teams of the given network

  ## Examples

  iex> list_teams()
  [%Team{}, ...]
  """
  def list_teams(network_id) do
    query =
      from(team in Castmill.Teams.Team,
        join: organization in Castmill.Organizations.Organization,
        on: team.organization_id == organization.id,
        where: organization.network_id == ^network_id,
        select: team
      )

    Repo.all(query)
  end

  @doc """
  Returns the list of devices of the given network

  ## Examples

  iex> list_devices()
  [%Device{}, ...]
  """
  def list_devices(network_id) do
    query =
      from(device in Castmill.Devices.Device,
        join: organization in Castmill.Organizations.Organization,
        on: device.organization_id == organization.id,
        where: organization.network_id == ^network_id,
        select: device
      )

    Repo.all(query)
  end

  # Network Invitations for creating new organizations
  alias Castmill.Networks.NetworkInvitation
  alias Castmill.Organizations
  alias Castmill.Accounts.UserNotifier

  @doc """
  Invites a user to create a new organization in the network as an admin.
  Returns {:ok, invitation} or {:error, reason}
  """
  def invite_user_to_new_organization(network_id, email, organization_name) do
    token = generate_invitation_token()

    Ecto.Multi.new()
    # 1) Check if user already exists in this network
    |> Ecto.Multi.run(:check_existing_user, fn _repo, _changes ->
      case get_user_by_email_and_network(email, network_id) do
        nil -> {:ok, :no_conflict}
        _user -> {:error, :user_already_exists}
      end
    end)
    # 2) Check if there's already an active invitation
    |> Ecto.Multi.run(:check_existing_invite, fn _repo, _changes ->
      existing =
        Repo.get_by(NetworkInvitation,
          network_id: network_id,
          email: email,
          status: "invited"
        )

      if existing do
        {:error, :already_invited}
      else
        {:ok, :no_conflict}
      end
    end)
    # 3) Insert the new invitation
    |> Ecto.Multi.insert(:invitation, fn _changes ->
      %NetworkInvitation{}
      |> NetworkInvitation.changeset(%{
        network_id: network_id,
        email: email,
        organization_name: organization_name,
        token: token,
        status: "invited"
      })
    end)
    |> Repo.transaction()
    |> case do
      {:ok, %{invitation: invitation}} ->
        case send_network_invitation_email(invitation) do
          {:ok, _} ->
            {:ok, invitation}

          {:error, _reason} ->
            {:ok, invitation}
        end

      {:error, :check_existing_user, :user_already_exists, _} ->
        {:error, "User with this email already exists in the network"}

      {:error, :check_existing_invite, :already_invited, _} ->
        {:error, "An invitation for this email already exists"}

      {:error, _step, changeset, _} ->
        {:error, changeset}
    end
  end

  @doc """
  Gets a network invitation by token
  """
  def get_network_invitation_by_token(token) do
    Repo.get_by(NetworkInvitation, token: token, status: "invited")
  end

  @doc """
  Lists all active (invited) invitations for a network
  """
  def list_network_invitations(network_id) do
    from(ni in NetworkInvitation,
      where: ni.network_id == ^network_id and ni.status == "invited",
      order_by: [desc: ni.inserted_at]
    )
    |> Repo.all()
  end

  @doc """
  Accepts a network invitation, creating a new organization and adding user as admin
  This function assumes it's being called within a transaction context.
  For standalone usage, use accept_network_invitation_transactional/2
  """
  def accept_network_invitation(token, user_id) do
    with {:ok, invitation} <- validate_network_invitation(token),
         {:ok, user} <- validate_invitation_user(invitation, user_id),
         {:ok, organization} <- create_invitation_organization(invitation),
         {:ok, _} <- ensure_member(invitation.network_id, user.id),
         {:ok, _} <- add_user_to_organization(organization, user) do
      # Mark invitation as accepted
      case Repo.update(NetworkInvitation.changeset(invitation, %{status: "accepted"})) do
        {:ok, _} -> {:ok, organization}
        {:error, changeset} -> {:error, changeset}
      end
    end
  end

  @doc """
  Accepts a network invitation within its own transaction
  """
  def accept_network_invitation_transactional(token, user_id) do
    Repo.transaction(fn ->
      case accept_network_invitation(token, user_id) do
        {:ok, organization} -> organization
        {:error, reason} -> Repo.rollback(reason)
      end
    end)
  end

  defp validate_network_invitation(token) do
    case get_network_invitation_by_token(token) do
      nil ->
        {:error, :invitation_not_found}

      invitation ->
        if NetworkInvitation.expired?(invitation) do
          {:error, :invitation_expired}
        else
          {:ok, invitation}
        end
    end
  end

  defp validate_invitation_user(invitation, user_id) do
    case Repo.get(Castmill.Accounts.User, user_id) do
      nil ->
        {:error, :user_not_found}

      user ->
        if user.email == invitation.email do
          {:ok, user}
        else
          {:error, :email_mismatch}
        end
    end
  end

  defp create_invitation_organization(invitation) do
    Organizations.create_organization(%{
      name: invitation.organization_name,
      network_id: invitation.network_id
    })
  end

  defp add_user_to_organization(organization, user) do
    Organizations.add_user(organization.id, user.id, :admin)
  end

  @doc """
  Returns the total storage used by all organizations in the network (in bytes).

  ## Examples

      iex> get_total_storage(network_id)
      123456789
  """
  def get_total_storage(network_id) do
    from(f in Castmill.Files.File,
      join: o in Castmill.Organizations.Organization,
      on: f.organization_id == o.id,
      where: o.network_id == ^network_id,
      select: sum(f.size)
    )
    |> Repo.one()
    |> case do
      nil -> 0
      size -> size
    end
  end

  @doc """
  Cancels/deletes a network invitation
  """
  def delete_network_invitation(invitation_id) do
    case Repo.get(NetworkInvitation, invitation_id) do
      nil -> {:error, :not_found}
      invitation -> Repo.delete(invitation)
    end
  end

  defp generate_invitation_token do
    :crypto.strong_rand_bytes(32) |> Base.url_encode64(padding: false)
  end

  defp send_network_invitation_email(invitation) do
    # Derive the dashboard URL from the network's domain
    network = Repo.get(Castmill.Networks.Network, invitation.network_id)

    dashboard_url =
      if network && network.domain && network.domain != "" do
        "https://#{network.domain}"
      else
        "http://localhost:3000"
      end

    UserNotifier.deliver_network_invitation_instructions(
      invitation,
      dashboard_url,
      context: "networks.invitation",
      metadata: %{
        invitation_id: invitation.id,
        email: invitation.email,
        network_id: invitation.network_id
      }
    )
  end

  # Helper function to get user by email and network ID (via networks_users join)
  defp get_user_by_email_and_network(email, network_id) do
    from(u in Castmill.Accounts.User,
      join: nu in NetworksUsers,
      on: nu.user_id == u.id,
      where: u.email == ^email and nu.network_id == ^network_id
    )
    |> Repo.one()
  end
end
